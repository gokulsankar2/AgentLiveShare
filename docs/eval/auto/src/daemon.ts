import { spawn } from "node:child_process";
import { cleanSessionEnv } from "./session.ts";

export interface DaemonHandle {
  stop(): Promise<void>;
  log(): string;
}

export const LOG_CAP = 5_000_000;

/** Env for the ALS daemon: the cleaned environment plus the token, and nothing else added. */
export function daemonEnv(base: NodeJS.ProcessEnv, token: string): NodeJS.ProcessEnv {
  return { ...cleanSessionEnv(base), ALS_GITHUB_TOKEN: token };
}

export const isReadyLine = (text: string) => /syncing /.test(text);

export async function startDaemon(o: {
  args: string[];
  token: string;
  readyTimeoutMs?: number;
  stopTimeoutMs?: number;
}): Promise<DaemonHandle> {
  let buf = "";
  const child = spawn(process.execPath, o.args, {
    stdio: ["ignore", "pipe", "pipe"],
    env: daemonEnv(process.env, o.token),
  });
  let exited = false;
  const exit = new Promise<void>((r) =>
    child.on("close", () => {
      exited = true;
      r();
    }),
  );
  let onReady: () => void = () => {};
  const ready = new Promise<void>((r) => {
    onReady = r;
  });
  const feed = (c: string) => {
    buf = (buf + c).slice(-LOG_CAP);
    if (isReadyLine(buf)) onReady();
  };
  child.stdout.setEncoding("utf8").on("data", feed);
  child.stderr.setEncoding("utf8").on("data", feed);

  const stop = async () => {
    if (exited) return;
    child.kill("SIGTERM");
    const t = setTimeout(() => child.kill("SIGKILL"), o.stopTimeoutMs ?? 15_000);
    await exit;
    clearTimeout(t);
  };
  const handle: DaemonHandle = { stop, log: () => buf };

  let timer: NodeJS.Timeout | undefined;
  const outcome = await Promise.race([
    ready.then(() => "ready" as const),
    exit.then(() => "exited" as const),
    new Promise<"timeout">((r) => {
      timer = setTimeout(() => r("timeout"), o.readyTimeoutMs ?? 30_000);
    }),
  ]);
  clearTimeout(timer);
  if (outcome !== "ready") {
    const tailLines = buf.trim().split("\n").slice(-5).join("\n");
    await stop();
    throw new Error(
      `ALS daemon ${outcome === "exited" ? "exited early" : "did not report syncing in time"}:\n${tailLines}`,
    );
  }
  return handle;
}
