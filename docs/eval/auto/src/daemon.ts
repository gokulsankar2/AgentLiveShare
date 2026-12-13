import { type ChildProcess, spawn } from "node:child_process";
import { cleanSessionEnv } from "./session.ts";

export interface DaemonHandle {
  stop(): Promise<void>;
  log(): string;
  /** Unexpected exits that were followed by a restart attempt. */
  restarts(): number;
  /** Time the daemon was down: from each unexpected exit to the next ready line (or to stop()). */
  downtimeMs(): number;
  /** The watchdog ran out of restarts. */
  gaveUp(): boolean;
}

export const LOG_CAP = 5_000_000;

/** Env for the ALS daemon: the cleaned environment plus the token, and nothing else added. */
export function daemonEnv(base: NodeJS.ProcessEnv, token: string): NodeJS.ProcessEnv {
  return { ...cleanSessionEnv(base), ALS_GITHUB_TOKEN: token };
}

export const isReadyLine = (text: string) => /syncing /.test(text);

export type WatchdogAction = "restart" | "give_up" | "none";

/** What to do after a child exited (or a restart attempt failed). */
export function nextAction(s: {
  stopping: boolean;
  restarts: number;
  maxRestarts: number;
}): WatchdogAction {
  if (s.stopping) return "none";
  return s.restarts >= s.maxRestarts ? "give_up" : "restart";
}

export type SpawnFn = (command: string, args: string[], options: object) => ChildProcess;

interface Spawned {
  child: ChildProcess;
  text: string;
  closed: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  onClose: ((code: number | null, signal: NodeJS.Signals | null) => void) | null;
  ready: Promise<void>;
  exited: Promise<void>;
}

export async function startDaemon(o: {
  args: string[];
  token: string;
  readyTimeoutMs?: number;
  stopTimeoutMs?: number;
  restartDelayMs?: number;
  maxRestarts?: number;
  spawnFn?: SpawnFn;
  now?: () => number;
}): Promise<DaemonHandle> {
  const spawnFn: SpawnFn = o.spawnFn ?? ((c, a, opts) => spawn(c, a, opts));
  const now = o.now ?? Date.now;
  const readyTimeoutMs = o.readyTimeoutMs ?? 30_000;
  const maxRestarts = o.maxRestarts ?? 5;
  const env = daemonEnv(process.env, o.token);

  let buf = "";
  let stopping = false;
  let restarts = 0;
  let gaveUp = false;
  let downtime = 0;
  let downSince: number | null = null;
  let current: Spawned | null = null;
  let supervising: Promise<void> | null = null;
  const note = (m: string) => {
    buf = `${buf}${m}\n`.slice(-LOG_CAP);
  };

  const spawnOne = (): Spawned => {
    const child = spawnFn(process.execPath, o.args, { stdio: ["ignore", "pipe", "pipe"], env });
    const s = {
      child,
      text: "",
      closed: false,
      code: null,
      signal: null,
      onClose: null,
    } as unknown as Spawned;
    let onReady: () => void = () => {};
    s.ready = new Promise<void>((r) => {
      onReady = r;
    });
    let onExited: () => void = () => {};
    s.exited = new Promise<void>((r) => {
      onExited = r;
    });
    const feed = (c: string) => {
      buf = (buf + c).slice(-LOG_CAP);
      s.text = (s.text + c).slice(-LOG_CAP);
      if (isReadyLine(s.text)) onReady();
    };
    child.stdout?.setEncoding("utf8").on("data", feed);
    child.stderr?.setEncoding("utf8").on("data", feed);
    child.on("close", (code, signal) => {
      s.closed = true;
      s.code = code;
      s.signal = signal;
      onExited();
      s.onClose?.(code, signal);
    });
    child.on("error", (e) => {
      note(`[runner] daemon spawn error: ${e.message}`);
      if (!s.closed) {
        s.closed = true;
        onExited();
      }
    });
    current = s;
    return s;
  };

  const waitReady = async (s: Spawned): Promise<"ready" | "exited" | "timeout"> => {
    let timer: NodeJS.Timeout | undefined;
    const r = await Promise.race([
      s.ready.then(() => "ready" as const),
      s.exited.then(() => "exited" as const),
      new Promise<"timeout">((res) => {
        timer = setTimeout(() => res("timeout"), readyTimeoutMs);
      }),
    ]);
    clearTimeout(timer);
    return r;
  };

  const killChild = async (s: Spawned) => {
    if (s.closed) return;
    s.child.kill("SIGTERM");
    const t = setTimeout(() => s.child.kill("SIGKILL"), o.stopTimeoutMs ?? 15_000);
    await s.exited;
    clearTimeout(t);
  };

  const watch = (s: Spawned) => {
    const handler = (code: number | null, signal: NodeJS.Signals | null) => {
      if (stopping) return;
      note(`[runner] daemon exited unexpectedly (code ${code}, signal ${signal}); restarting`);
      downSince ??= now();
      supervising ??= supervise().finally(() => {
        supervising = null;
      });
    };
    if (s.closed) handler(s.code, s.signal);
    else s.onClose = handler;
  };

  const supervise = async () => {
    for (;;) {
      const action = nextAction({ stopping, restarts, maxRestarts });
      if (action === "none") return;
      if (action === "give_up") {
        gaveUp = true;
        note(`[runner] daemon could not be restarted after ${restarts} attempt(s); giving up`);
        return;
      }
      restarts++;
      await new Promise((r) => setTimeout(r, o.restartDelayMs ?? 1000));
      if (stopping) return;
      const s = spawnOne();
      const outcome = await waitReady(s);
      if (outcome === "ready" && !stopping) {
        if (downSince !== null) downtime += now() - downSince;
        downSince = null;
        note("[runner] daemon restarted");
        watch(s);
        return;
      }
      if (stopping) return;
      note(`[runner] restart attempt failed (${outcome})`);
      await killChild(s);
    }
  };

  const stop = async () => {
    stopping = true;
    if (current) await killChild(current);
    await supervising;
    if (current) await killChild(current);
    if (downSince !== null) {
      downtime += now() - downSince;
      downSince = null;
    }
  };

  const first = spawnOne();
  const outcome = await waitReady(first);
  if (outcome !== "ready") {
    const tailLines = buf.trim().split("\n").slice(-5).join("\n");
    await stop();
    throw new Error(
      `ALS daemon ${outcome === "exited" ? "exited early" : "did not report syncing in time"}:\n${tailLines}`,
    );
  }
  watch(first);

  return {
    stop,
    log: () => buf,
    restarts: () => restarts,
    downtimeMs: () => downtime + (downSince !== null ? now() - downSince : 0),
    gaveUp: () => gaveUp,
  };
}
