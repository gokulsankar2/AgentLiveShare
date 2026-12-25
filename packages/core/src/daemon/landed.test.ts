import { execFile } from "node:child_process";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryRemote, MemoryTransport } from "../sync/memory.js";
import { agentPath } from "../sync/transport.js";
import { ClaudeCodeAdapter } from "../transcript/claude-code.js";
import { gitCheckouts, type RemotePush } from "./checkout.js";
import { Daemon } from "./daemon.js";

// docs/ARCHITECTURE.md §2.4, "landed": what git recorded, published at once.

const T0 = Date.parse("2026-12-20T10:00:00Z");
const SID = "aaaaaaaa-1111-4111-8111-111111111111";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "als-push-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const entry = (sec: number, extra: Record<string, unknown>, cwd = "/work/widgets") => ({
  sessionId: SID,
  cwd,
  gitBranch: "main",
  timestamp: at(sec),
  ...extra,
});
const bash = (sec: number, id: string, command: string, extra = {}) =>
  entry(sec, {
    type: "assistant",
    message: {
      role: "assistant",
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id, name: "Bash", input: { command } }],
    },
    ...extra,
  });
const result = (sec: number, id: string, extra = {}) =>
  entry(sec, {
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id }] },
    ...extra,
  });
const jsonl = (...entries: unknown[]) => entries.map((e) => `${JSON.stringify(e)}\n`).join("");

describe("adapter: a completed git push", () => {
  const pushes = (...entries: unknown[]) => {
    const a = new ClaudeCodeAdapter();
    return entries.flatMap((e) => a.parseLine(e)).filter((e) => e.kind === "git_push");
  };

  it("emits only the fact and its times, once the result arrived", () => {
    const call = bash(1, "t1", "git push origin main --secret-flag");
    expect(pushes(call)).toEqual([]);
    expect(pushes(call, result(9, "t1"))).toEqual([
      { kind: "git_push", startedAt: at(1), ts: at(9) },
    ]);
  });

  it("ignores a sidechain's push and other commands", () => {
    const side = { isSidechain: true };
    expect(pushes(bash(1, "t1", "git push", side), result(2, "t1", side))).toEqual([]);
    expect(pushes(bash(1, "t2", "git status"), result(2, "t2"))).toEqual([]);
  });
});

describe("daemon: git.landed", () => {
  async function harness(read: (cwd: string) => Promise<RemotePush[]>) {
    let now = T0;
    const remote = new MemoryRemote(() => now);
    const file = join(root, `${SID}.jsonl`);
    await writeFile(
      file,
      jsonl(entry(0, { type: "user", message: { role: "user", content: "Ship the totals" } })),
    );
    const daemon = new Daemon({
      repoId: "github.com/acme/widgets",
      repoRoot: "/work/widgets",
      login: "alice",
      transport: new MemoryTransport(remote),
      stateDir: join(root, "state"),
      projectsDir: join(root, "projects"),
      sessionFiles: [file],
      head: () => "abc1234",
      pushes: read,
      clock: () => now,
      random: () => 0.5,
      sleep: async () => {},
    });
    await daemon.start();
    const tick = async (sec: number) => {
      now = T0 + sec * 1000;
      await daemon.tick();
      await daemon.trackedSessions[0]?.pushesSettled();
    };
    const card = () => JSON.parse(remote.read(agentPath("alice--aaaaaaaa")) ?? "{}");
    const push = async (start: number, end: number, id: string) =>
      appendFile(file, jsonl(bash(start, id, "git push"), result(end, id)));
    return { daemon, tick, card, push };
  }
  const entryAt = (sec: number, head: string, branch = "main"): RemotePush => ({
    branch,
    head: head.repeat(40),
    at: T0 + sec * 1000,
  });

  it("publishes a push at once, and records nothing for a rejected one", async () => {
    const reflog: RemotePush[] = [];
    const h = await harness(async () => reflog);
    await h.tick(0);
    await h.push(1, 2, "t1"); // rejected: git wrote no entry
    await h.tick(2);
    await h.tick(3);
    expect(h.card().git.landed).toBeUndefined();

    reflog.push(entryAt(4, "b"));
    await h.push(4, 4, "t2");
    await h.tick(4); // detected
    await h.tick(5); // pushed: no 10 s debounce, no 15 s interval
    expect(h.card().git.landed).toEqual({ branch: "main", head: "b".repeat(12), at: at(4) });
    await h.daemon.stop();
  });

  it("takes only a push made during the call, give or take the slack", async () => {
    // Before the call (another session's) and well after it (the user's own).
    const h = await harness(async () => [entryAt(96, "a"), entryAt(200, "c")]);
    await h.tick(0);
    await h.push(100, 110, "t1");
    await h.tick(110);
    await h.tick(111);
    expect(h.daemon.trackedSessions[0]?.render(1, new Date(T0 + 111_000))).toMatchObject({
      ok: true,
    });
    expect(h.card().git.landed).toBeUndefined();
    await h.daemon.stop();
  });

  const push = (branch: string, head: string, sec: number) => ({
    branch,
    head: head.repeat(12),
    at: at(sec),
  });

  it("keeps the last push of each of three branches, from one call or several", async () => {
    const reflog = [entryAt(2, "a", "staging"), entryAt(3, "b", "feat/x")];
    const h = await harness(async () => reflog);
    await h.tick(0);
    await h.push(1, 3, "t1");
    await h.tick(3);
    await h.tick(4);
    expect(h.card().git.landed).toEqual(push("feat/x", "b", 3));
    expect(h.card().git.landedBefore).toEqual([push("staging", "a", 2)]);

    reflog.push(entryAt(20, "c", "main"), entryAt(21, "d", "feat/x"), entryAt(22, "e", "other"));
    await h.push(19, 23, "t2");
    await h.tick(23);
    await h.tick(24);
    expect(h.card().git.landed).toEqual(push("other", "e", 22));
    expect(h.card().git.landedBefore).toEqual([push("feat/x", "d", 21), push("main", "c", 20)]);
    await h.daemon.stop();
  });

  it("sends a second push inside 5 s as soon as the 5 s are over", async () => {
    const reflog = [entryAt(2, "a", "staging")];
    const h = await harness(async () => reflog);
    await h.tick(0);
    await h.push(2, 2, "t1");
    await h.tick(2);
    await h.tick(3);
    expect(h.card().git.landed.branch).toBe("staging");
    reflog.push(entryAt(5, "b", "feat/x"));
    await h.push(5, 5, "t2");
    await h.tick(5);
    await h.tick(7);
    expect(h.card().git.landed.branch).toBe("staging");
    await h.tick(8);
    expect(h.card().git.landed.branch).toBe("feat/x");
    await h.daemon.stop();
  });

  it("publishes the same commit pushed on to another branch at once", async () => {
    const reflog = [entryAt(2, "a", "feat/x")];
    const h = await harness(async () => reflog);
    await h.tick(0);
    await h.push(2, 2, "t1");
    await h.tick(2);
    await h.tick(3);
    reflog.push(entryAt(20, "a", "staging"));
    await h.push(20, 20, "t2");
    await h.tick(20);
    await h.tick(21);
    expect(h.card().git.landed.branch).toBe("staging");
    await h.daemon.stop();
  });

  it("records nothing when git fails", async () => {
    const h = await harness(async () => {
      throw new Error("git");
    });
    await h.tick(0);
    await h.push(1, 2, "t1");
    await h.tick(2);
    await h.tick(20);
    expect(h.card().git.landed).toBeUndefined();
    await h.daemon.stop();
  });
});

describe("gitCheckouts().pushes with real git", () => {
  const run = promisify(execFile);
  const env = (extra: Record<string, string> = {}) => ({
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
    ...extra,
  });
  const git = async (cwd: string, args: string[], extra?: Record<string, string>) =>
    (await run("git", args, { cwd, env: env(extra) })).stdout.trim();
  const reader = (cwd: string) =>
    gitCheckouts(
      (args, dir) =>
        git(dir, args).then(
          (s) => s,
          () => undefined,
        ),
      cwd,
    ).pushes(cwd);

  it("sees an accepted push, not a rejected one, and leaves agent-sync out", async () => {
    await git(root, ["init", "-q", "--bare", "-b", "main", "remote.git"]);
    await git(root, ["clone", "-q", "remote.git", "one"]);
    const one = join(root, "one");
    await git(one, ["commit", "-q", "--allow-empty", "-m", "base"]);
    // git stamps reflog entries with the committer date: no real clock needed.
    const when = { GIT_COMMITTER_DATE: `${T0 / 1000} +0000` };
    await git(one, ["push", "-q", "origin", "HEAD:main"], when);
    await git(one, ["push", "-q", "origin", "HEAD:agent-sync"], when);
    await git(root, ["clone", "-q", "remote.git", "two"]);
    const two = join(root, "two");
    const head = await git(one, ["rev-parse", "HEAD"]);
    expect(await reader(one)).toEqual([{ branch: "main", head, at: T0 }]);

    await git(two, ["commit", "-q", "--allow-empty", "-m", "theirs"]);
    await git(two, ["push", "-q", "origin", "HEAD:main"], when);
    await git(one, ["commit", "-q", "--allow-empty", "-m", "mine"]);
    await expect(git(one, ["push", "-q", "origin", "HEAD:main"])).rejects.toThrow();
    expect(await reader(one)).toEqual([{ branch: "main", head, at: T0 }]);
    // Fetching writes a reflog entry too, but not a push.
    await git(one, ["fetch", "-q", "origin"]);
    expect(await reader(one)).toEqual([{ branch: "main", head, at: T0 }]);
    expect(await readFile(join(one, ".git", "HEAD"), "utf8")).toContain("main");
  });
});
