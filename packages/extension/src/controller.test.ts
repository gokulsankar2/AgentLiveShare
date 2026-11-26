import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentPath,
  claudeProjectSlug,
  Daemon,
  LockLostError,
  MemoryRemote,
  MemoryTransport,
  type ViewFile,
} from "@als/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Controller,
  ELECTION_MS,
  ENABLED_KEY,
  type GitHubAccount,
  HEAD_REFRESH_MS,
  type Host,
  METRICS_LOG_MS,
  PAUSED_KEY,
  TICK_MS,
} from "./controller.js";

// docs/ARCHITECTURE.md §3 (Week 3) and §4 #7/#11: opt-in with a preview,
// global pause, and one daemon per repo with the other windows following.

const T0 = Date.parse("2026-11-21T10:00:00Z");
const REPO = "/work/widgets";
const SID = "aaaaaaaa-1111-4111-8111-111111111111";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "als-ext-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

interface Timer {
  ms: number;
  fn: () => void;
  disposed: boolean;
}

function fakeHost(opts: {
  remote: MemoryRemote;
  account?: GitHubAccount | undefined;
  origin?: string | undefined;
  workspace?: string | undefined;
  global?: Map<string, unknown>;
  focused?: boolean;
  now: () => number;
}) {
  const workspaceState = new Map<string, unknown>();
  const globalState = opts.global ?? new Map<string, unknown>();
  const timers: Timer[] = [];
  const authCalls: boolean[] = [];
  const transports: string[] = [];
  const logs: string[] = [];
  const host: Host = {
    workspaceRoot: "workspace" in opts ? opts.workspace : REPO,
    git: async (args) => {
      if (args.includes("--show-toplevel")) return REPO;
      if (args.includes("get-url"))
        return "origin" in opts ? opts.origin : "git@github.com:acme/widgets.git";
      if (args.includes("--short")) return "abc1234";
      return undefined;
    },
    githubAccount: async (interactive) => {
      authCalls.push(interactive);
      return opts.account;
    },
    getState: (key, scope) =>
      (scope === "workspace" ? workspaceState : globalState).get(key) as never,
    setState: async (key, value, scope) => {
      (scope === "workspace" ? workspaceState : globalState).set(key, value);
    },
    makeTransport: (repo, token) => {
      transports.push(`${repo.owner}/${repo.repo}:${token}`);
      return new MemoryTransport(opts.remote);
    },
    stateDir: () => join(root, "state"),
    projectsDir: join(root, "projects"),
    readView: async (path) => {
      try {
        return JSON.parse(await readFile(path, "utf8")) as ViewFile;
      } catch {
        return undefined;
      }
    },
    every: (ms, fn) => {
      const t: Timer = { ms, fn, disposed: false };
      timers.push(t);
      return { dispose: () => (t.disposed = true) };
    },
    focused: () => opts.focused ?? false,
    tier2: () => undefined,
    clock: opts.now,
    log: (m) => logs.push(m),
  };
  /** Run every live timer with this interval, and let async work settle. */
  const fire = async (ms: number) => {
    for (const t of timers.filter((x) => x.ms === ms && !x.disposed)) t.fn();
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  return { host, workspaceState, globalState, timers, authCalls, transports, logs, fire };
}

async function transcript(text = "Add refresh-token rotation to the auth middleware") {
  const dir = join(root, "projects", claudeProjectSlug(REPO));
  await mkdir(dir, { recursive: true });
  const line = {
    type: "user",
    sessionId: SID,
    cwd: REPO,
    gitBranch: "feat/x",
    timestamp: new Date(T0).toISOString(),
    message: { role: "user", content: text },
  };
  await writeFile(join(dir, `${SID}.jsonl`), `${JSON.stringify(line)}\n`);
}

const ALICE: GitHubAccount = { token: "gho_FAKEFAKEFAKE", login: "alice" };

describe("extension: repository and opt-in", () => {
  it("does nothing without a folder, a git repo, or a GitHub origin", async () => {
    const remote = new MemoryRemote(() => T0);
    const none = new Controller(fakeHost({ remote, workspace: undefined, now: () => T0 }).host);
    await none.init();
    expect(none.mode).toEqual({ kind: "no-repo", why: "no folder open" });
    const gitlab = new Controller(
      fakeHost({ remote, origin: "git@gitlab.com:a/b.git", now: () => T0 }).host,
    );
    await gitlab.init();
    expect(gitlab.mode).toEqual({ kind: "no-repo", why: "origin is not a GitHub repository" });
  });

  it("starts off: no sign-in prompt, no network, until the workspace opts in", async () => {
    const remote = new MemoryRemote(() => T0);
    const f = fakeHost({ remote, account: ALICE, now: () => T0 });
    const c = new Controller(f.host);
    await c.init();
    expect(c.mode).toEqual({ kind: "off" });
    expect(c.repo?.repoId).toBe("github.com/acme/widgets");
    expect(f.authCalls).toEqual([]);
    expect(f.transports).toEqual([]);
  });

  it("previews the exact card offline, before sync is enabled", async () => {
    await transcript();
    const remote = new MemoryRemote(() => T0);
    const f = fakeHost({ remote, account: ALICE, now: () => T0 });
    const c = new Controller(f.host);
    await c.init();
    const cards = await c.preview();
    expect(cards).toHaveLength(1);
    expect(cards[0]?.agentId).toBe("alice--aaaaaaaa");
    expect(JSON.parse(cards[0]?.json ?? "{}").intent).toBe(
      "Add refresh-token rotation to the auth middleware",
    );
    expect(f.authCalls).toEqual([false]); // silent: preview never prompts
    expect(f.transports).toEqual([]); // and never touches GitHub
    expect(remote.writes).toEqual([]);
  });

  it("previews with a placeholder login when not signed in", async () => {
    await transcript();
    const c = new Controller(fakeHost({ remote: new MemoryRemote(() => T0), now: () => T0 }).host);
    await c.init();
    expect((await c.preview())[0]?.agentId).toBe("you--aaaaaaaa");
  });

  it("enabling signs in, remembers the choice for this workspace, and pushes the card", async () => {
    await transcript();
    const remote = new MemoryRemote(() => T0);
    const f = fakeHost({ remote, account: ALICE, now: () => T0 });
    const c = new Controller(f.host);
    let changes = 0;
    c.onChange(() => changes++);
    await c.init();
    await c.enable();
    expect(f.authCalls).toEqual([true]);
    expect(f.workspaceState.get(ENABLED_KEY)).toBe(true);
    expect(c.mode).toEqual({ kind: "running" });
    expect(f.transports).toEqual(["acme/widgets:gho_FAKEFAKEFAKE"]);
    expect(remote.read(agentPath("alice--aaaaaaaa"))).toContain("refresh-token rotation");
    expect(c.view?.ownAgentIds).toEqual(["alice--aaaaaaaa"]);
    expect(changes).toBeGreaterThan(0);
    expect(f.logs.join("\n")).not.toContain(ALICE.token);
    await c.stop();
  });

  it("stays off if the user declines to sign in", async () => {
    const f = fakeHost({ remote: new MemoryRemote(() => T0), account: undefined, now: () => T0 });
    const c = new Controller(f.host);
    await c.init();
    await c.enable();
    expect(c.mode).toEqual({ kind: "needs-sign-in" });
    expect(f.workspaceState.get(ENABLED_KEY)).toBeUndefined();
  });

  it("resumes an opted-in workspace on startup without prompting", async () => {
    const remote = new MemoryRemote(() => T0);
    const f = fakeHost({ remote, account: ALICE, now: () => T0 });
    f.workspaceState.set(ENABLED_KEY, true);
    const c = new Controller(f.host);
    await c.init();
    expect(c.mode).toEqual({ kind: "running" });
    expect(f.authCalls).toEqual([false]);
    await c.stop();

    const signedOut = fakeHost({ remote, account: undefined, now: () => T0 });
    signedOut.workspaceState.set(ENABLED_KEY, true);
    const d = new Controller(signedOut.host);
    await d.init();
    expect(d.mode).toEqual({ kind: "needs-sign-in" });
  });

  it("polls every 10s while the window is focused, 30s otherwise (no local session)", async () => {
    for (const [focused, lo, hi] of [
      [true, 8_000, 12_000],
      [false, 24_000, 36_000],
    ] as const) {
      const f = fakeHost({
        remote: new MemoryRemote(() => T0),
        account: ALICE,
        focused,
        now: () => T0,
      });
      f.workspaceState.set(ENABLED_KEY, true);
      const c = new Controller(f.host);
      await c.init();
      expect(c.view?.pollIntervalMs).toBeGreaterThanOrEqual(lo);
      expect(c.view?.pollIntervalMs).toBeLessThanOrEqual(hi);
      await c.stop();
      await rm(join(root, "state"), { recursive: true, force: true });
    }
  });

  it("disabling stops syncing and forgets the opt-in", async () => {
    const f = fakeHost({ remote: new MemoryRemote(() => T0), account: ALICE, now: () => T0 });
    f.workspaceState.set(ENABLED_KEY, true);
    const c = new Controller(f.host);
    await c.init();
    await c.disable();
    expect(c.mode).toEqual({ kind: "off" });
    expect(f.workspaceState.get(ENABLED_KEY)).toBe(false);
    expect(f.timers.every((t) => t.disposed)).toBe(true);
  });
});

describe("extension: pause and lock election", () => {
  it("pause is global, stops ticking and releases the lock; resume picks up again", async () => {
    await transcript();
    const remote = new MemoryRemote(() => T0);
    const global = new Map<string, unknown>();
    const f = fakeHost({ remote, account: ALICE, global, now: () => T0 });
    f.workspaceState.set(ENABLED_KEY, true);
    const c = new Controller(f.host);
    await c.init();
    await c.pause();
    expect(c.mode).toEqual({ kind: "paused" });
    expect(global.get(PAUSED_KEY)).toBe(true);
    expect(f.timers.every((t) => t.disposed)).toBe(true);

    // Another window of the same repo honours the global pause on startup...
    const other = fakeHost({ remote, account: ALICE, global, now: () => T0 });
    other.workspaceState.set(ENABLED_KEY, true);
    const c2 = new Controller(other.host);
    await c2.init();
    expect(c2.mode).toEqual({ kind: "paused" });

    // ...and the lock was released, so resuming here becomes the daemon again.
    await c.resume();
    expect(c.mode).toEqual({ kind: "running" });
    await c.stop();
  });

  it("a second window follows the first one's view, and takes over when it goes away", async () => {
    await transcript();
    let now = T0;
    const remote = new MemoryRemote(() => now);
    const first = fakeHost({ remote, account: ALICE, now: () => now });
    first.workspaceState.set(ENABLED_KEY, true);
    const a = new Controller(first.host);
    await a.init();
    expect(a.mode).toEqual({ kind: "running" });

    const second = fakeHost({ remote, account: ALICE, now: () => now });
    second.workspaceState.set(ENABLED_KEY, true);
    const b = new Controller(second.host);
    await b.init();
    expect(b.mode).toMatchObject({ kind: "follower", holderPid: process.pid });
    expect(b.view?.ownAgentIds).toEqual(["alice--aaaaaaaa"]); // read from the leader's view.json

    // The first window closes; the next election makes the second one the daemon.
    await a.stop();
    now += ELECTION_MS;
    await second.fire(ELECTION_MS);
    // The takeover runs from a timer callback; wait for it rather than for a
    // fixed number of event-loop turns (CI's slower runner exposed that race).
    await vi.waitFor(() => expect(b.mode).toEqual({ kind: "running" }), { timeout: 5_000 });
    await second.fire(TICK_MS);
    await vi.waitFor(() => expect(b.view?.ownAgentIds).toEqual(["alice--aaaaaaaa"]), {
      timeout: 5_000,
    });
    await b.stop();
  });
});

describe("extension: calls/hr in the Output channel", () => {
  it("logs the daemon's metrics every 10 minutes while syncing, and once more on stop", async () => {
    let now = T0;
    const remote = new MemoryRemote(() => now);
    const f = fakeHost({ remote, account: ALICE, now: () => now });
    f.workspaceState.set(ENABLED_KEY, true);
    const c = new Controller(f.host);
    await c.init();
    expect(f.logs.some((l) => l.startsWith("calls in the last hour:"))).toBe(false);
    now += METRICS_LOG_MS;
    await f.fire(METRICS_LOG_MS);
    const line = f.logs.find((l) => l.startsWith("calls in the last hour:"));
    expect(line).toMatch(
      /^calls in the last hour: \d+ polls \(\d+ free 304s\), \d+ blobs, \d+ writes \(\d+ conflicts\), \d+ deletes \(\d+ left alone\), \d+ errors; ~\d+ rate-limited requests by this daemon/,
    );
    const before = f.logs.filter((l) => l.startsWith("calls in the last hour:")).length;
    await c.stop();
    expect(f.logs.filter((l) => l.startsWith("calls in the last hour:")).length).toBe(before + 1);
    expect(f.logs.join("\n")).not.toContain(ALICE.token);
  });

  it("a follower window logs nothing (the leader does)", async () => {
    const remote = new MemoryRemote(() => T0);
    const leader = fakeHost({ remote, account: ALICE, now: () => T0 });
    leader.workspaceState.set(ENABLED_KEY, true);
    const a = new Controller(leader.host);
    await a.init();
    const follower = fakeHost({ remote, account: ALICE, now: () => T0 });
    follower.workspaceState.set(ENABLED_KEY, true);
    const b = new Controller(follower.host);
    await b.init();
    await follower.fire(METRICS_LOG_MS);
    await b.stop();
    expect(follower.logs.some((l) => l.startsWith("calls in the last hour:"))).toBe(false);
    await a.stop();
  });
});

describe("extension: Nov 2026 review fixes (second pass)", () => {
  it("a Pause while sign-in is still pending wins: nothing starts syncing", async () => {
    await transcript();
    const remote = new MemoryRemote(() => T0);
    const f = fakeHost({ remote, account: ALICE, now: () => T0 });
    f.workspaceState.set(ENABLED_KEY, true);
    let signIn: (a: GitHubAccount) => void = () => {};
    f.host.githubAccount = () => new Promise((r) => (signIn = r));
    const c = new Controller(f.host);
    const starting = c.init();
    await new Promise((r) => setImmediate(r));
    await c.pause();
    signIn(ALICE);
    await starting;
    expect(c.mode).toEqual({ kind: "paused" });
    expect(f.transports).toEqual([]);
    expect(f.timers.filter((t) => !t.disposed)).toEqual([]);
    expect(remote.read(agentPath("alice--aaaaaaaa"))).toBeUndefined();
  });

  it("a Disable while the lock is being taken gives the lock back", async () => {
    await transcript();
    const remote = new MemoryRemote(() => T0);
    const f = fakeHost({ remote, account: ALICE, now: () => T0 });
    f.workspaceState.set(ENABLED_KEY, true);
    const c = new Controller(f.host);
    const realStart = Daemon.prototype.start;
    let disabling: Promise<void> | undefined;
    const spy = vi.spyOn(Daemon.prototype, "start").mockImplementation(async function (
      this: Daemon,
    ) {
      disabling = c.disable(); // the user clicks Disable mid-election
      return realStart.call(this);
    });
    await c.init();
    await disabling;
    spy.mockRestore();
    expect(c.mode).toEqual({ kind: "off" });
    expect(f.timers.filter((t) => !t.disposed)).toEqual([]);
    // The lock is free: another window can become the daemon.
    const other = fakeHost({ remote, account: ALICE, now: () => T0 });
    other.workspaceState.set(ENABLED_KEY, true);
    const c2 = new Controller(other.host);
    await c2.init();
    expect(c2.mode).toEqual({ kind: "running" });
    await c2.stop();
  });

  it("only a lost lock re-elects; other tick errors are retried, and the HEAD timer survives a re-election", async () => {
    await transcript();
    const remote = new MemoryRemote(() => T0);
    const f = fakeHost({ remote, account: ALICE, now: () => T0 });
    f.workspaceState.set(ENABLED_KEY, true);
    const c = new Controller(f.host);
    await c.init();
    expect(c.mode).toEqual({ kind: "running" });
    const auth = f.authCalls.length;
    const tick = vi.spyOn(Daemon.prototype, "tick");
    tick.mockRejectedValueOnce(Object.assign(new Error("EACCES"), { name: "Error" }));
    await f.fire(TICK_MS);
    expect(f.logs).toContain("tick failed (Error); retrying");
    expect(f.authCalls.length).toBe(auth); // no re-election
    expect(c.mode).toEqual({ kind: "running" });

    tick.mockRejectedValueOnce(new LockLostError());
    await f.fire(TICK_MS);
    await vi.waitFor(() => expect(f.authCalls.length).toBe(auth + 1));
    await vi.waitFor(() => expect(c.mode).toEqual({ kind: "running" }));
    tick.mockRestore();
    const head = f.timers.filter((t) => t.ms === HEAD_REFRESH_MS && !t.disposed);
    expect(head).toHaveLength(1);
    await c.stop();
  });

  it("builds Tier 2 once per start, and stays on Tier 1 when its credential check fails", async () => {
    await transcript();
    const remote = new MemoryRemote(() => T0);
    const f = fakeHost({ remote, account: ALICE, now: () => T0 });
    f.workspaceState.set(ENABLED_KEY, true);
    let built = 0;
    let summarized = 0;
    const warnings: string[] = [];
    f.host.tier2 = () => {
      built++;
      return {
        summarize: async () => {
          summarized++;
          throw new Error("should not be called");
        },
        check: async () => "no_credentials",
      };
    };
    f.host.warn = (m) => warnings.push(m);
    const c = new Controller(f.host);
    await c.init();
    expect(c.mode).toEqual({ kind: "running" });
    expect(built).toBe(1);
    expect(warnings).toHaveLength(1);
    expect(f.logs).toContain("tier-2: no usable Anthropic credentials; cards stay Tier 1");
    // A re-election (lock lost) reuses the start's decision.
    const tick = vi.spyOn(Daemon.prototype, "tick").mockRejectedValueOnce(new LockLostError());
    await f.fire(TICK_MS);
    await vi.waitFor(() => expect(c.mode).toEqual({ kind: "running" }));
    tick.mockRestore();
    expect(built).toBe(1);
    expect(summarized).toBe(0);
    await c.stop();
  });
});
