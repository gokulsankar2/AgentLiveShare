import { existsSync } from "node:fs";
import { mkdir, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { WATCH_FLAG } from "@als/core";
import { describe, expect, it, vi } from "vitest";
import { ASK, ask, git, land, pair, root, S1, S2, useOrigin, work } from "./headstart.fixture.js";

// docs/ARCHITECTURE.md §2.6: the background look while an agent works.

useOrigin();
// Every step is a few dozen git processes, and other test files run at the same time.
vi.setConfig({ testTimeout: 20_000 });

describe("als headstart: while the agent works", () => {
  let minutes = 0;
  /** The background hook after an edit, each time a few minutes later. */
  const edited = (dir: string, over: object = {}, later = 5) => {
    minutes += later;
    const at = Date.now() + minutes * 60_000;
    const input = { hook_event_name: "PostToolUse", tool_name: "Write", tool_input: {}, ...over };
    return ask(dir, "", S1, input, {}, [WATCH_FLAG], () => at);
  };
  /** Both asked for something, and `gokul` pushed a change to a.txt. */
  async function started() {
    const p = await pair();
    await ask(p.gokul, ASK);
    await ask(p.joe, "Tidy up the board page");
    git(p.joe, ["checkout", "-q", "-b", "feature/b"]);
    return p;
  }

  it("tells the agent once, before it has committed anything", async () => {
    vi.stubEnv("GIT_COMMITTER_DATE", git(join(root, "seed"), ["log", "-1", "--format=%cI"]));
    const { gokul, joe } = await started();
    await writeFile(join(joe, "a.txt"), "joe\n");
    expect((await edited(joe)).raw).toEqual({});
    await work(gokul, "feature/a", { "a.txt": "gokul\n" });
    const { told = "", said } = await edited(joe);
    expect(told).toMatch(/^While you were working, a teammate pushed changes/);
    expect(told).toMatch(/"conflictsIn": \[\s*"a\.txt"\s*\]/);
    expect(told).toContain(
      "run `git fetch && git -c merge.conflictStyle=diff3 merge origin/feature/a`",
    );
    expect(said).toBeUndefined();
    expect((await edited(joe)).raw).toEqual({});
    // Landing as it is doesn't make it news, also when every commit is from the same second.
    land("feature/a");
    expect((await edited(joe)).raw).toEqual({});
    await work(gokul, "feature/a", { "a.txt": "gokul again\n" });
    expect((await edited(joe)).told).toContain("origin/feature/a");
  });

  it("sees new files, staged ones and commits, and leaves the clone exactly as it was", async () => {
    const { gokul, joe } = await started();
    await work(gokul, "feature/a", { "new.txt": "gokul\n" });
    await mkdir(join(joe, "sub"));
    await writeFile(join(joe, "sub", "c.txt"), "staged\n");
    git(joe, ["add", "-A"]);
    await writeFile(join(joe, "new.txt"), "joe\n");
    await writeFile(join(joe, "a.txt"), "changed\n");
    const state = () => [
      git(joe, ["status", "--porcelain=v2", "--branch"]),
      git(joe, ["for-each-ref"]),
      git(joe, ["diff", "--cached"]),
    ];
    const before = state();
    // From a subfolder, where agents often are.
    const { told } = await edited(joe, { cwd: join(joe, "sub") });
    expect(told).toMatch(/"conflictsIn": \[\s*"new\.txt"\s*\]/);
    expect(state()).toEqual(before);
    const blob = git(joe, ["hash-object", "new.txt"]);
    expect(() => git(joe, ["cat-file", "-e", blob])).toThrow();
    expect((await readdir(join(joe, ".git/head-start"))).filter((f) => /scratch/.test(f))).toEqual(
      [],
    );
  });

  it("ignores the user's own branches, but not newer work on the shared one they're on", async () => {
    const { gokul, joe } = await started();
    await work(joe, "feature/b", { "a.txt": "first try\n" });
    git(joe, ["reset", "-q", "--soft", "HEAD~1"]);
    await writeFile(join(joe, "a.txt"), "second try\n");
    git(joe, ["commit", "-qam", "again"]);
    expect((await edited(joe)).raw).toEqual({});

    git(joe, ["checkout", "-q", "-f", "main"]);
    await writeFile(join(joe, "a.txt"), "joe\n");
    await work(gokul, "feature/a", { "a.txt": "gokul\n" });
    land("feature/a");
    expect((await edited(joe)).told).toContain("merge origin/main`");
  });

  it("waits between looks: seconds while teammates are active, else a minute", async () => {
    const { gokul, joe } = await started();
    await writeFile(join(joe, "a.txt"), "joe\n");
    await edited(joe);
    await work(gokul, "feature/a", { "a.txt": "gokul\n" });
    expect((await edited(joe, {}, 0.02)).raw).toEqual({});
    // Ten times as long as the look took, on a machine that's busy with other tests.
    expect((await edited(joe, {}, 0.95)).told).toContain("origin/feature/a");
  });

  it.each([
    ["what the agent has merged", (joe: string) => git(joe, ["merge", "-q", "origin/feature/a"])],
    [
      "a merge the agent is in the middle of",
      (joe: string) => expect(() => git(joe, ["merge", "-q", "origin/feature/a"])).toThrow(),
      "joe\n",
    ],
  ])("says nothing about %s", async (_what, merge, text = "") => {
    const { gokul, joe } = await started();
    await work(gokul, "feature/a", { "a.txt": "gokul\n" });
    if (text) await writeFile(join(joe, "a.txt"), text);
    if (text) git(joe, ["commit", "-qam", "mine"]);
    git(joe, ["fetch", "-q"]);
    merge(joe);
    expect((await edited(joe)).raw).toEqual({});
  });

  it.each([
    ["a push, which has a hook of its own", { tool_input: { command: "git push" } }],
    ["a subagent", { agent_id: "a1" }],
    ["a session that hasn't asked for anything", { session_id: S2 }],
    ["another repository", { cwd: "gokul" }],
  ])("doesn't look after %s", async (_what, over) => {
    const { gokul, joe } = await started();
    await writeFile(join(joe, "a.txt"), "joe\n");
    await work(gokul, "feature/a", { "a.txt": "gokul\n" });
    const elsewhere = "cwd" in over ? { cwd: join(root, "gokul") } : {};
    expect((await edited(joe, { ...over, ...elsewhere })).raw).toEqual({});
  });

  it("leaves out files over 1 MB and what git ignores", async () => {
    const { gokul, joe } = await started();
    await work(gokul, "feature/a", { "big.txt": "gokul\n", "secret.env": "gokul\n" });
    await writeFile(join(joe, "big.txt"), "x".repeat((1 << 20) + 1));
    await writeFile(join(joe, ".git/info/exclude"), "secret.env\n");
    await writeFile(join(joe, "secret.env"), "joe\n");
    expect((await edited(joe)).raw).toEqual({});
  });

  it("runs one look at a time, and clears up after one that was killed", async () => {
    const { gokul, joe } = await started();
    await writeFile(join(joe, "a.txt"), "joe\n");
    await work(gokul, "feature/a", { "a.txt": "gokul\n" });
    const scratch = join(joe, ".git/head-start/0badc0de-watch.scratch");
    await mkdir(scratch);
    expect((await edited(joe)).raw).toEqual({});
    await rm(scratch, { recursive: true });

    git(joe, ["update-ref", "refs/headstart/0badc0de-watch/heads/x", "HEAD"]);
    await ask(joe, "Another task for the board page", "0badc0d1-0000-4000-8000-000000000001");
    expect(git(joe, ["for-each-ref", "refs/headstart"])).toBe("");
    expect(existsSync(scratch)).toBe(false);
  });

  it("speaks up again after the push if the agent went on without it", async () => {
    const { gokul, joe } = await started();
    await work(gokul, "feature/a", { "a.txt": "gokul\n" });
    await writeFile(join(joe, "a.txt"), "joe\n");
    expect((await edited(joe)).told).toContain("origin/feature/a");
    await work(joe, "feature/b", {});
    const input = { hook_event_name: "PostToolUse", tool_input: { command: "git push" } };
    // Right away would be the same message twice.
    expect((await ask(joe, "", S1, input)).raw).toEqual({});
    const own = join(joe, ".git/head-start");
    const [told = ""] = (await readdir(own)).filter((f) => f.includes(".told-"));
    const aMinuteAgo = new Date(Date.now() - 60_000);
    await utimes(join(own, told), aMinuteAgo, aMinuteAgo);
    expect((await ask(joe, "", S1, input)).told).toMatch(/^Your push went through, but/);
    // And what the push check said, the watch doesn't repeat.
    await rm(join(own, told));
    expect((await edited(joe)).raw).toEqual({});
  });
});
