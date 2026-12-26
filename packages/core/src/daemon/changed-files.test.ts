import { execFile } from "node:child_process";
import {
  appendFile,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRemote, MemoryTransport } from "../sync/memory.js";
import { agentPath } from "../sync/transport.js";
import { type ChangeReader, MAX_CHANGED_PATHS, type RepoChanges } from "./changes.js";
import { gitCheckouts } from "./checkout.js";
import { Daemon } from "./daemon.js";
import type { Checkout } from "./session.js";

// docs/ARCHITECTURE.md §2.2, "Files changed through Bash". The git tests use a
// real repo and a made-up clock: file mtimes and commit dates are set to it.

const T0 = Date.parse("2026-12-20T10:00:00Z");
const SIDS = {
  a: "aaaaaaaa-1111-4111-8111-111111111111",
  b: "bbbbbbbb-2222-4222-8222-222222222222",
};
type Who = keyof typeof SIDS;

let root: string;
let repo: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "als-files-"));
  repo = join(root, "repo");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const run = promisify(execFile);
const env = (sec: number) => ({
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_COMMITTER_DATE: `${T0 / 1000 + sec} +0000`,
});
/** git as the user or agent would run it at second `sec`. */
const git = async (sec: number, args: string[], cwd = repo) =>
  (await run("git", args, { cwd, env: env(sec) })).stdout.trim();
/** As the daemon's runner does it: trimmed stdout, undefined on failure. */
const reader = gitCheckouts(
  (args, cwd) =>
    git(0, args, cwd).then(
      (s) => s,
      () => undefined,
    ),
  "/unused",
).changes;

const stamp = async (path: string, sec: number) => {
  const when = new Date(T0 + sec * 1000);
  await utimes(path, when, when);
};
const write = async (path: string, sec: number, text = `${sec}\n`) => {
  await mkdir(join(repo, path, ".."), { recursive: true });
  await writeFile(join(repo, path), text);
  await stamp(join(repo, path), sec);
};
const remove = async (path: string, sec: number) => {
  await rm(join(repo, path));
  await stamp(join(repo, path, ".."), sec);
};
const commit = async (sec: number, message = "work", extra: string[] = []) => {
  await git(sec, ["add", "-A"]);
  await git(sec, ["commit", "-q", "-m", message, ...extra]);
};
async function initRepo(files: Record<string, string> = { "base.ts": "base\n" }) {
  await mkdir(repo);
  await git(-1000, ["init", "-q", "-b", "main"]);
  for (const [path, text] of Object.entries(files)) await write(path, -1000, text);
  await commit(-1000, "base");
}

const line = (who: Who, sec: number, extra: Record<string, unknown>) =>
  `${JSON.stringify({
    sessionId: SIDS[who],
    cwd: repo,
    gitBranch: "main",
    timestamp: new Date(T0 + sec * 1000).toISOString(),
    ...extra,
  })}\n`;
const prompt = (who: Who, sec: number) =>
  line(who, sec, { type: "user", message: { role: "user", content: "Rework the totals code" } });
const toolUse = (who: Who, sec: number, id: string, name: string, input: object) =>
  line(who, sec, {
    type: "assistant",
    message: {
      role: "assistant",
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id, name, input }],
    },
  });
const result = (who: Who, sec: number, id: string) =>
  line(who, sec, {
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id }] },
  });
const turnEnd = (who: Who, sec: number) =>
  line(who, sec, {
    type: "assistant",
    message: {
      role: "assistant",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Done." }],
    },
  });

interface Options {
  who?: Who[];
  changes?: ChangeReader;
  initial?: Partial<Record<Who, string>>;
  checkout?: (cwd: string) => Promise<Checkout | undefined>;
}

async function harness({ who = ["a"], changes = reader, initial = {}, checkout }: Options = {}) {
  let now = T0;
  const remote = new MemoryRemote(() => now);
  const file = (w: Who) => join(root, `${SIDS[w]}.jsonl`);
  for (const w of who) await writeFile(file(w), initial[w] ?? prompt(w, 0));
  const daemon = new Daemon({
    repoId: "github.com/acme/widgets",
    repoRoot: repo,
    login: "alice",
    transport: new MemoryTransport(remote),
    stateDir: join(root, "state"),
    projectsDir: join(root, "projects"),
    sessionFiles: who.map(file),
    head: () => "abc1234",
    changes,
    ...(checkout ? { checkout } : {}),
    clock: () => now,
    random: () => 0.5,
    sleep: async () => {},
  });
  await daemon.start();
  const tick = async (sec: number) => {
    now = T0 + sec * 1000;
    await daemon.tick();
    for (const s of daemon.trackedSessions) await s.changesSettled();
  };
  const add = (w: Who, ...lines: string[]) => appendFile(file(w), lines.join(""));
  /** One Bash call: it starts, `work` happens, it returns. */
  const bash = async (
    start: number,
    end: number,
    work: () => Promise<unknown> = async () => {},
    w: Who = "a",
  ) => {
    await add(w, toolUse(w, start, `t${start}`, "Bash", { command: "./script.sh" }));
    await tick(start);
    await work();
    await add(w, result(w, end, `t${start}`));
    await tick(end);
    await tick(end + 1);
  };
  /** The card as it would be pushed at `sec`. */
  const card = (sec: number, w: Who = "a") => {
    const s = daemon.trackedSessions.find((t) => t.file === file(w));
    const out = s?.render(1, new Date(T0 + sec * 1000));
    if (!out?.ok) throw new Error(out?.reason ?? "not tracked");
    return out.card;
  };
  // Everything the card names, being edited or changed earlier.
  const files = (sec: number, w: Who = "a") => {
    const f = card(sec, w).files;
    return [...f.inProgress, ...f.modified];
  };
  const pushed = () => JSON.parse(remote.read(agentPath("alice--aaaaaaaa")) ?? "{}");
  await tick(0);
  return { daemon, tick, add, bash, card, files, pushed };
}

describe("daemon: files changed through Bash, real git", () => {
  it("lists a heredoc write while working, and keeps it after the commit", async () => {
    await initRepo();
    const h = await harness();
    await h.bash(10, 12, () => write("src/totals.ts", 11));
    expect(h.card(14).files).toEqual({
      modified: [],
      inProgress: ["src/totals.ts"],
    });
    await h.bash(20, 21, () => commit(20));
    expect(h.files(23)).toEqual(["src/totals.ts"]);
  });

  it("lists files written and committed in one call, then an amend's", async () => {
    await initRepo();
    const h = await harness();
    await h.bash(10, 14, async () => {
      await write("a.ts", 11);
      await commit(12);
    });
    expect(h.files(16)).toEqual(["a.ts"]);
    await h.bash(20, 24, async () => {
      await write("b.ts", 21);
      await commit(22, "work", ["--amend"]);
    });
    expect(h.files(26).sort()).toEqual(["a.ts", "b.ts"]);
  });

  it("lists the first commit of a repo", async () => {
    await mkdir(repo);
    await git(0, ["init", "-q", "-b", "main"]);
    const h = await harness();
    await h.bash(10, 14, async () => {
      await write("first.ts", 11);
      await commit(12);
    });
    expect(h.files(16)).toEqual(["first.ts"]);
  });

  it("lists a deletion made by the agent, not one that was already there", async () => {
    await initRepo({ "gone/x.ts": "x\n", "doomed.ts": "d\n" });
    await remove("gone/x.ts", -500);
    const h = await harness();
    await h.bash(10, 11);
    await h.bash(20, 22, () => remove("doomed.ts", 21));
    expect(h.files(24)).toEqual(["doomed.ts"]);
  });

  it("does not list what the user deleted between the agent's calls", async () => {
    await initRepo({ "mine.ts": "m\n" });
    const h = await harness();
    await h.bash(10, 11);
    await remove("mine.ts", 40);
    await h.bash(60, 61);
    expect(h.files(63)).toEqual([]);
  });

  it("lists an already dirty file only once the agent changes it", async () => {
    await initRepo();
    await write("base.ts", -300, "the user's edit\n");
    const h = await harness();
    await h.bash(10, 11);
    expect(h.files(13)).toEqual([]);
    await h.bash(20, 22, () => write("base.ts", 21, "the agent's edit\n"));
    expect(h.files(24)).toEqual(["base.ts"]);
  });

  it.each([
    ["fast-forward", false, false],
    ["merge commit", true, false],
    ["conflicting merge", true, true],
  ])("leaves a teammate's files out: %s", async (_name, diverge, conflict) => {
    await initRepo();
    await git(-900, ["checkout", "-q", "-b", "theirs"]);
    await write("theirs.ts", -800);
    if (conflict) await write("base.ts", -800, "their base\n");
    await commit(-800, "theirs");
    await git(-700, ["checkout", "-q", "main"]);
    if (diverge) {
      await write(conflict ? "base.ts" : "ours.ts", -600, "ours\n");
      await commit(-600, "ours");
    }
    const h = await harness();
    await h.bash(10, 14, async () => {
      await git(11, ["merge", "-q", "--no-edit", "theirs"]).catch((e) => {
        if (!conflict) throw e;
      });
      // git wrote these at real time: give them the call's time.
      await stamp(join(repo, "theirs.ts"), 11);
      await stamp(join(repo, "base.ts"), 11);
    });
    expect(h.files(16)).toEqual([]);
    if (!conflict) return;
    await h.bash(20, 24, async () => {
      await write("base.ts", 21, "both\n");
      await commit(22, "resolved");
    });
    expect(h.files(26)).toEqual([]);
  });

  it("leaves out a rebase's replayed commits", async () => {
    await initRepo();
    await git(-900, ["checkout", "-q", "-b", "theirs"]);
    await write("theirs.ts", -800);
    await commit(-800, "theirs");
    await git(-700, ["checkout", "-q", "main"]);
    await write("ours.ts", -600);
    await commit(-600, "ours");
    const h = await harness();
    await h.bash(10, 14, () => git(11, ["rebase", "-q", "theirs"]));
    expect(h.files(16)).toEqual([]);
  });

  it("filters never-sync and secret-looking names like a tool edit", async () => {
    await initRepo();
    const secret = "notes-AKIAIOSFODNN7EXAMPLE.txt";
    const h = await harness();
    await h.bash(10, 12, async () => {
      await write(".env", 11);
      await write(secret, 11);
    });
    const listed = h.files(14);
    await h.add("a", toolUse("a", 20, "e1", "Write", { file_path: join(repo, ".env") }));
    await h.add("a", toolUse("a", 20, "e2", "Write", { file_path: join(repo, secret) }));
    await h.tick(20);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toContain("[REDACTED:");
    expect(h.files(22)).toEqual(listed);
  });

  it("handles odd names, and rejects control characters", async () => {
    await initRepo();
    const names = ["with space.ts", " leading.ts", "ünïcode-ž.ts", "-rf", "--help.ts"];
    const h = await harness();
    await h.bash(10, 12, async () => {
      for (const n of [...names, "new\nline.ts", "back\\slash.ts"]) await write(n, 11);
    });
    expect(h.files(14).sort()).toEqual([...names].sort());
    await h.bash(20, 24, () => commit(22));
    expect(h.files(26).sort()).toEqual([...names].sort());
  });

  it("keeps a modified tracked file's name whole when it is listed first", async () => {
    await initRepo({ "a.ts": "a\n" });
    const h = await harness();
    await h.bash(10, 12, () => write("a.ts", 11));
    expect(h.files(14)).toEqual(["a.ts"]);
  });

  it("credits none when more paths changed than the limit", async () => {
    await initRepo();
    const h = await harness();
    await h.bash(10, 14, async () => {
      for (let i = 0; i <= MAX_CHANGED_PATHS; i++) await write(`gen/${i}.ts`, 11);
    });
    expect(h.files(16)).toEqual([]);
    await h.bash(20, 24, () => commit(22));
    expect(h.files(26)).toEqual([]);
  });

  it("leaves gitignored files out", async () => {
    await initRepo({ ".gitignore": "dist/\n" });
    const h = await harness();
    await h.bash(10, 12, () => write("dist/out.js", 11));
    expect(h.files(14)).toEqual([]);
  });

  it("gets the files back after a restart, not what was written since", async () => {
    await initRepo();
    await write("agent.ts", -99);
    await write("user.ts", -20);
    const h = await harness({
      initial: {
        a:
          prompt("a", -101) +
          toolUse("a", -100, "t1", "Bash", { command: "cat > agent.ts" }) +
          result("a", -98, "t1"),
      },
    });
    await h.tick(1);
    expect(h.files(2)).toEqual(["agent.ts"]);
  });
});

describe("daemon: a read that overlaps git moving files", () => {
  it("credits nothing while a fast-forward is still writing", async () => {
    await initRepo();
    await git(-900, ["checkout", "-q", "-b", "theirs"]);
    await write("a-theirs.ts", -800);
    await write("z-slow.ts", -800);
    await commit(-800, "theirs");
    await git(-700, ["checkout", "-q", "main"]);
    // The merge stops while checking out the second file, index.lock held.
    const [waiting, go] = [join(root, "waiting"), join(root, "go")];
    await writeFile(join(repo, ".git", "info", "attributes"), "z-slow.ts filter=slow\n");
    await git(0, [
      "config",
      "filter.slow.smudge",
      `touch '${waiting}'; while [ ! -e '${go}' ]; do sleep 0.02; done; cat`,
    ]);
    const h = await harness();
    await h.add("a", toolUse("a", 10, "t1", "Bash", { command: "make; git pull" }));
    await h.tick(10);
    const merge = git(11, ["merge", "-q", "--ff-only", "theirs"]);
    try {
      await vi.waitFor(() => stat(waiting), { timeout: 4000 });
      await stamp(join(repo, "a-theirs.ts"), 11);
      await h.add("a", result("a", 12, "t1"));
      await h.tick(12);
      await h.tick(13);
      expect(h.files(14)).toEqual([]);
    } finally {
      await writeFile(go, "");
      await merge;
    }
  });
});

describe("daemon: a commit takes credit only for what was written in a call", () => {
  it("leaves out the user's earlier hand edit and deletion", async () => {
    await initRepo({ "base.ts": "b\n", "old/gone.ts": "g\n" });
    await write("base.ts", -600, "by hand\n");
    await write("hand.ts", -600);
    await remove("old/gone.ts", -600);
    const h = await harness();
    await h.bash(10, 14, () => commit(12));
    expect(h.files(16)).toEqual([]);
  });

  it("leaves another session's earlier Edit off the committer's card", async () => {
    await initRepo();
    const h = await harness({ who: ["a", "b"] });
    await h.add("b", toolUse("b", 5, "e1", "Edit", { file_path: join(repo, "theirs.ts") }));
    await write("theirs.ts", 5);
    await h.tick(5);
    await h.bash(100, 104, () => commit(102), "a");
    expect(h.files(106, "a")).toEqual([]);
    expect(h.files(106, "b")).toEqual(["theirs.ts"]);
  });

  it("lists a file written in an earlier call and committed later, read once", async () => {
    await initRepo();
    await write("early.ts", -99);
    await commit(-49);
    const call = (from: number, id: string) =>
      toolUse("a", from, id, "Bash", { command: "x" }) + result("a", from + 2, id);
    const h = await harness({
      initial: { a: prompt("a", -101) + call(-100, "t1") + call(-50, "t2") },
    });
    await h.tick(1);
    expect(h.files(2)).toEqual(["early.ts"]);
  });

  it("leaves a shallow clone's untouched files out of an amend", async () => {
    await initRepo({ "base.ts": "b\n", "other.ts": "o\n" });
    await write("second.ts", -900);
    await commit(-900, "second");
    const full = repo;
    repo = join(root, "shallow");
    await git(0, ["clone", "-q", "--depth", "1", `file://${full}`, repo], root);
    for (const f of ["base.ts", "other.ts", "second.ts"]) await stamp(join(repo, f), -500);
    const h = await harness();
    await h.bash(10, 14, async () => {
      await write("new.ts", 11);
      await commit(12, "amended", ["--amend"]);
    });
    expect(h.files(16)).toEqual(["new.ts"]);
  });
});

describe("git status and the repo's filters", () => {
  /** As the extension's runner does it: empty output is undefined too. */
  const extensionLike = gitCheckouts(
    (args, cwd) =>
      git(0, args, cwd).then(
        (s) => s || undefined,
        () => undefined,
      ),
    "/unused",
  ).changes;

  it.each([
    ["a runner that returns empty output", reader],
    ["a runner that drops it", extensionLike],
  ])("reads a repo with no filters: %s", async (_name, changes) => {
    await initRepo();
    await write("new.ts", 11);
    const read = await changes(
      repo,
      () => false,
      () => true,
    );
    expect(read.files?.map((f) => f.path)).toEqual(["new.ts"]);
  });

  it("runs neither a clean nor a process filter", async () => {
    await initRepo({ "a.clean": "a\n", "b.proc": "b\n" });
    const [clean, proc] = [join(root, "ran-clean"), join(root, "ran-process")];
    await writeFile(
      join(repo, ".git", "info", "attributes"),
      "*.clean filter=c\n*.proc filter=my.p\n",
    );
    await git(0, ["config", "filter.c.clean", `touch '${clean}'; cat`]);
    await git(0, ["config", "filter.c.required", "true"]);
    await git(0, ["config", "filter.my.p.process", `touch '${proc}'; false`]);
    await write("a.clean", 11, "x\n");
    await write("b.proc", 11, "y\n");
    const read = await reader(
      repo,
      () => false,
      () => true,
    );
    expect(read.files?.map((f) => f.path).sort()).toEqual(["a.clean", "b.proc"]);
    await expect(stat(clean)).rejects.toThrow();
    await expect(stat(proc)).rejects.toThrow();
  });

  it.each([
    ["a name with =", ["a=b"]],
    ["a name with a control character", ["a\tb"]],
    ["more than 20", Array.from({ length: 21 }, (_, i) => `f${i}`)],
  ])("skips the uncommitted read: %s", async (_name, names) => {
    await initRepo();
    for (const n of names) await git(0, ["config", `filter.${n}.clean`, "cat"]);
    await write("new.ts", 11);
    const read = await reader(
      repo,
      () => false,
      () => true,
    );
    expect(read.files).toBeUndefined();
  });
});

describe("daemon: how much one read credits", () => {
  it("takes the 500 newest paths", async () => {
    const files = Array.from({ length: MAX_CHANGED_PATHS }, (_, i) => ({
      path: `f${i}.ts`,
      at: T0 + 12_000,
      deleted: false,
    }));
    const older = { path: "older.ts", at: T0 + 11_000, deleted: false };
    const h = await harness({
      changes: async () => ({
        files,
        commits: [{ sha: "a".repeat(40), at: T0 + 12_000, files: [older] }],
      }),
    });
    await h.bash(10, 14);
    const edits = h.daemon.trackedSessions[0]?.currentFacts.edits ?? [];
    expect(edits).toHaveLength(MAX_CHANGED_PATHS);
    expect(edits.some((e) => e.path.endsWith("older.ts"))).toBe(false);
  });

  it("stops reading commits once the cap is reached", async () => {
    await initRepo();
    for (const [sec, dir] of [
      [11, "one"],
      [12, "two"],
      [13, "three"],
    ] as const) {
      for (let i = 0; i < 300; i++) await write(`${dir}/${i}.ts`, sec);
      await commit(sec, dir);
    }
    const read = await reader(
      repo,
      () => true,
      (at) => at >= T0,
    );
    expect(read.commits).toHaveLength(2);
  });
});

describe("daemon: two sessions in one checkout", () => {
  it("credits neither for a change made while both ran", async () => {
    await initRepo();
    const h = await harness({ who: ["a", "b"] });
    await h.add("b", toolUse("b", 9, "other", "Bash", { command: "npm test" }));
    await h.bash(10, 14, () => write("shared.ts", 12));
    expect(h.files(16, "a")).toEqual([]);
    await h.add("b", result("b", 20, "other"));
    await h.tick(20);
    await h.tick(21);
    expect(h.files(22, "b")).toEqual([]);
  });

  it("credits the one whose call it was", async () => {
    await initRepo();
    const h = await harness({ who: ["a", "b"] });
    await h.bash(10, 14, () => write("from-a.ts", 12), "a");
    await h.bash(30, 34, () => write("from-b.ts", 32), "b");
    expect(h.files(36, "a")).toEqual(["from-a.ts"]);
    expect(h.files(36, "b")).toEqual(["from-b.ts"]);
  });

  const link = async () => {
    const alias = join(root, "alias");
    await symlink(repo, alias);
    return alias;
  };
  /** As gitCheckouts does: the root as the cwd spells it, plus the real one. */
  const resolve = async (cwd: string): Promise<Checkout> => ({
    root: cwd,
    head: "abc1234",
    real: await realpath(cwd),
  });
  const inDir = (dir: string, text: string) =>
    text.replaceAll(JSON.stringify(repo), JSON.stringify(dir));

  it("sees a session that came in through a symlink", async () => {
    await initRepo();
    const alias = await link();
    const h = await harness({
      who: ["a", "b"],
      checkout: resolve,
      initial: { b: inDir(alias, prompt("b", 0)) },
    });
    await h.add("b", inDir(alias, toolUse("b", 9, "other", "Bash", { command: "npm test" })));
    await h.bash(10, 14, () => write("shared.ts", 12));
    expect(h.files(16, "a")).toEqual([]);
  });

  it.each([
    ["another checkout", true],
    ["out of the repo", false],
  ])("still counts a session's earlier calls after it moved to %s", async (_name, inside) => {
    await initRepo();
    const elsewhere = join(root, "elsewhere");
    await mkdir(elsewhere);
    const h = await harness({
      who: ["a", "b"],
      checkout: async (cwd) => (!inside && cwd === elsewhere ? undefined : resolve(cwd)),
    });
    await h.add("a", toolUse("a", 10, "t1", "Bash", { command: "x" }));
    await h.add("b", toolUse("b", 11, "o1", "Bash", { command: "x" }), result("b", 13, "o1"));
    await h.tick(13);
    await write("shared.ts", 12);
    await h.add("b", inDir(elsewhere, prompt("b", 60)));
    await h.tick(60);
    await h.tick(61);
    const b = h.daemon.trackedSessions[1];
    expect([b?.inRepo, b?.root]).toEqual(inside ? [true, elsewhere] : [false, repo]);
    await h.add("a", result("a", 14, "t1"));
    await h.tick(62);
    await h.tick(63);
    expect(h.files(64, "a")).toEqual([]);
  });

  it("resolves the real path of a checkout", async () => {
    await initRepo();
    const alias = await link();
    const checkouts = gitCheckouts(
      (args, cwd) =>
        git(0, args, cwd).then(
          (s) => s,
          () => undefined,
        ),
      repo,
    );
    expect((await checkouts.checkout(alias))?.real).toBe(await realpath(repo));
  });

  it("does not credit a Bash call with the other session's Edit", async () => {
    await initRepo();
    const h = await harness({ who: ["a", "b"] });
    await h.bash(10, 40, async () => {
      await h.add("b", toolUse("b", 20, "e1", "Edit", { file_path: join(repo, "base.ts") }));
      await write("base.ts", 21);
    });
    expect(h.files(42, "a")).toEqual([]);
    expect(h.files(42, "b")).toEqual(["base.ts"]);
  });
});

describe("daemon: reading changes in the background", () => {
  const nothing: RepoChanges = { files: [], commits: [] };
  const changed = (path: string, sec: number): RepoChanges => ({
    files: [{ path, at: T0 + sec * 1000, deleted: false }],
    commits: [],
  });

  function held() {
    const state = { calls: 0, answer: nothing, release: [] as (() => void)[] };
    const changes: ChangeReader = () => {
      state.calls++;
      const answer = state.answer;
      return new Promise((r) => state.release.push(() => r(answer)));
    };
    const release = () => {
      for (const r of state.release.splice(0)) r();
    };
    return { state, changes, release };
  }

  /** A tick that doesn't wait for the read. */
  async function manual(changes: ChangeReader) {
    const h = await harness({ changes });
    let at = 0;
    const tick = async (sec: number) => {
      at = sec;
      for (const s of h.daemon.trackedSessions) s.changesSettled = async () => {};
      await h.tick(at);
    };
    await tick(0);
    return { ...h, tick };
  }
  const call = (sec: number) =>
    toolUse("a", sec, `t${sec}`, "Bash", { command: "make" }) + result("a", sec, `t${sec}`);

  it("keeps ticking on a hung git, one read at a time, then one more", async () => {
    const g = held();
    const h = await manual(g.changes);
    await h.add("a", call(5));
    await h.tick(5);
    await h.add("a", call(6));
    await h.tick(6);
    await h.add("a", call(7));
    for (let s = 7; s < 40; s++) await h.tick(s);
    expect(g.state.calls).toBe(1);
    expect(h.pushed().status).toBe("active");
    g.release();
    await h.tick(40);
    await h.tick(41);
    expect(g.state.calls).toBe(2);
  });

  it("puts the last call's file on the finished card", async () => {
    const g = held();
    const h = await manual(g.changes);
    g.state.answer = changed("last.ts", 20);
    await h.add("a", call(20), turnEnd("a", 20));
    await h.tick(20);
    const session = h.daemon.trackedSessions[0];
    expect(session?.awaitingFinalFiles).toBe(true);
    g.release();
    await new Promise((r) => setImmediate(r));
    await h.tick(21);
    expect(session?.awaitingFinalFiles).toBe(false);
    for (let s = 22; s <= 40; s++) await h.tick(s);
    expect(h.pushed()).toMatchObject({
      status: "waiting_on_user",
      files: { modified: ["last.ts"] },
    });
  });

  it("holds the finished card at most 2 s, and a late answer still has its own time", async () => {
    const g = held();
    const h = await manual(g.changes);
    g.state.answer = changed("users-own.ts", 60);
    await h.add("a", call(20), turnEnd("a", 20));
    await h.tick(20);
    const session = h.daemon.trackedSessions[0];
    await h.tick(21);
    expect(session?.awaitingFinalFiles).toBe(true);
    await h.tick(22);
    expect(session?.awaitingFinalFiles).toBe(false);
    g.release();
    await new Promise((r) => setImmediate(r));
    await h.tick(61);
    expect(h.files(61)).toEqual([]);
  });

  it("leaves a change made in a later call for the next read", async () => {
    const g = held();
    const h = await manual(g.changes);
    g.state.answer = {
      files: [{ path: "gone.ts", at: T0 + 51_000, deleted: true }],
      commits: [
        {
          sha: "b".repeat(40),
          at: T0 + 7_000,
          files: [{ path: "late.ts", at: T0 + 51_000, deleted: false }],
        },
      ],
    };
    // A first answer with nothing, so that there is a previous status read.
    const later = g.state.answer;
    g.state.answer = nothing;
    await h.add("a", call(5));
    await h.tick(5);
    g.release();
    await new Promise((r) => setImmediate(r));
    g.state.answer = later;
    await h.add("a", call(6));
    await h.tick(6);
    await h.add("a", call(50));
    await h.tick(50);
    g.release();
    await new Promise((r) => setImmediate(r));
    await h.tick(52);
    expect(h.files(53)).toEqual([]);
    g.release();
    await new Promise((r) => setImmediate(r));
    await h.tick(54);
    expect(h.files(55).sort()).toEqual(["gone.ts", "late.ts"]);
  });

  it("includes Bash files in the preview", async () => {
    await initRepo();
    await write("seen.ts", -99);
    const h = await harness({
      initial: {
        a:
          prompt("a", -101) +
          toolUse("a", -100, "t1", "Bash", { command: "cat > seen.ts" }) +
          result("a", -98, "t1"),
      },
    });
    const [preview] = await h.daemon.previewCards();
    expect(preview?.json).toContain("seen.ts");
  });
});
