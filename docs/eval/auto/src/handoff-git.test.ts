import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitFixture, openGuard } from "./git-fixture.ts";
import {
  addClaudeLine,
  fetchRemote,
  gradingTarget,
  handoffRef,
  newestBranchBy,
  type RunnerClone,
  readBaseline,
  readCard,
  restoreState,
  saveState,
  thrownAwayShare,
  updateStaging,
  withConvention,
} from "./handoff-git.ts";
import { resetRemote } from "./reset.ts";

const BRANCH = "feature/comments";
const CARD = "als-sim-first--12345678";
const card = { status: "waiting_on_user", updatedAt: "2026-12-26T04:00:00.000Z", git: {} };

const CLAUDE_MD = "# App\n\n## Conventions\n\n- One\n- Two\n  goes on\n\n## Branching\n\n- Three\n";

let fx: ReturnType<typeof gitFixture>;
let runner: RunnerClone;
let baseline: string;
let first: string;

beforeEach(() => {
  fx = gitFixture({
    "app.js": "keep\n",
    "package-lock.json": "{}\n",
    "CLAUDE.md": CLAUDE_MD,
  });
  baseline = fx.stagingSha();
  fx.git(fx.bare, "tag", "v0-baseline", baseline);
  first = fx.clone("als-sim-first");
  runner = {
    clone: fx.clone("runner"),
    workDir: fx.dir,
    testRepo: "o/r",
    guard: openGuard,
  };
});
afterEach(() => fx.remove());

/** The first developer's branch and a card on an orphan agent-sync. */
function firstHalf() {
  const branchSha = fx.push(first, BRANCH, {
    "comments.js": "one\ntwo\nthree\nfour\n",
    "package-lock.json": '{\n  "a": 1\n}\n',
  });
  const sync = fx.clone("sync");
  fx.git(sync, "checkout", "-q", "--orphan", "agent-sync");
  fx.git(sync, "rm", "-rqf", ".");
  mkdirSync(join(sync, ".agents/sessions"), { recursive: true });
  writeFileSync(join(sync, `.agents/sessions/${CARD}.json`), JSON.stringify(card));
  fx.git(sync, "add", "-A");
  fx.git(sync, "commit", "-q", "-m", "card");
  fx.git(sync, "push", "-q", "origin", "agent-sync");
  return { branchSha, agentSyncSha: fx.git(sync, "rev-parse", "HEAD") };
}

const heads = () =>
  fx.git(fx.bare, "for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads").split("\n");
const reset = (runId: string) => resetRemote({ ...runner, runId, dryRun: false, log: () => {} });

describe("saving and restoring the first half", () => {
  it("reads the card with its size", async () => {
    const { agentSyncSha } = firstHalf();
    expect(await readCard(runner.clone, CARD)).toEqual({
      card,
      bytes: JSON.stringify(card).length,
      agentSyncSha,
    });
    expect(await readCard(runner.clone, "nobody--00000000")).toBeNull();
  });

  it("survives a reset, and comes back with agent-sync in the als arm only", async () => {
    const half = firstHalf();
    expect(await readBaseline(runner.clone)).toBe(baseline);
    await saveState(runner, { runId: "h1", ...half });
    await reset("r1");
    expect(heads()).toEqual(["main", "staging"]);
    expect(fx.git(fx.bare, "rev-parse", handoffRef("h1", "branch"))).toBe(half.branchSha);
    expect(fx.git(fx.bare, "rev-parse", handoffRef("h1", "agent-sync"))).toBe(half.agentSyncSha);

    const saved = { runId: "h1", branch: BRANCH, ...half };
    await restoreState(runner, { ...saved, arm: "als" });
    expect(heads()).toEqual(["agent-sync", BRANCH, "main", "staging"]);
    expect(fx.git(fx.bare, "rev-parse", "refs/heads/agent-sync")).toBe(half.agentSyncSha);

    await reset("r2");
    await restoreState(runner, { ...saved, arm: "control" });
    expect(heads()).toEqual([BRANCH, "main", "staging"]);
  });

  it("refuses a control run while agent-sync exists, and protected branch names", async () => {
    const half = firstHalf();
    await saveState(runner, { runId: "h1", ...half });
    await reset("r1");
    const saved = { runId: "h1", ...half };
    await expect(
      restoreState(runner, { ...saved, branch: "staging", arm: "control" }),
    ).rejects.toThrow(/refusing/);
    fx.git(fx.bare, "update-ref", "refs/heads/agent-sync", half.agentSyncSha);
    await expect(
      restoreState(runner, { ...saved, branch: BRANCH, arm: "control" }),
    ).rejects.toThrow(/control arm/);
  });
});

describe("the extra line in CLAUDE.md", () => {
  it("goes last in the Conventions list, and nowhere without that list", () => {
    expect(withConvention(CLAUDE_MD, "New.")).toBe(
      CLAUDE_MD.replace("  goes on\n", "  goes on\n- New.\n"),
    );
    expect(() => withConvention("# App\n\n- One\n", "New.")).toThrow(/Conventions/);
  });

  it("is on staging for both developers, comes back after a reset, and is not graded as a merge", async () => {
    const stagingSha = await addClaudeLine(runner, { baselineSha: baseline, line: "New." });
    expect(fx.git(fx.bare, "show", "staging:CLAUDE.md")).toContain("- New.");
    expect(fx.git(fx.bare, "log", "-1", "--format=%s", "staging")).toBe("docs: update CLAUDE.md");
    const half = { ...firstHalf(), stagingSha };
    await saveState(runner, { runId: "h1", ...half });

    await reset("r2");
    expect(fx.git(fx.bare, "rev-parse", "staging")).toBe(baseline);
    const second = fx.clone("als-sim-second");
    await restoreState(runner, { runId: "h1", branch: BRANCH, ...half, arm: "control" });
    expect(fx.git(fx.bare, "rev-parse", "staging")).toBe(stagingSha);
    await updateStaging(second, stagingSha);
    expect(fx.git(second, "show", "HEAD:CLAUDE.md")).toContain("- New.");

    await fetchRemote(runner.clone);
    const start = { branch: BRANCH, branchSha: half.branchSha, author: "als-sim-second" };
    expect(await gradingTarget(runner.clone, { ...start, baselineSha: stagingSha })).toBeNull();
    await expect(updateStaging(second, baseline)).rejects.toThrow(/expected staging/);
  });
});

describe("what gets graded", () => {
  const target = async (branchSha: string) => {
    await fetchRemote(runner.clone);
    return gradingTarget(runner.clone, {
      baselineSha: baseline,
      branch: BRANCH,
      branchSha,
      author: "als-sim-second",
    });
  };

  it("finds the first developer's branch", async () => {
    const { branchSha } = firstHalf();
    await fetchRemote(runner.clone);
    expect(await newestBranchBy(runner.clone, "als-sim-first")).toMatchObject({
      branch: BRANCH,
      sha: branchSha,
    });
  });

  it("is nothing, then the moved branch, then a newer own branch, then staging", async () => {
    const { branchSha } = firstHalf();
    expect(await target(branchSha)).toBeNull();

    const second = fx.clone("als-sim-second");
    fx.git(second, "checkout", "-q", BRANCH);
    const moved = fx.commit(second, { "mentions.js": "m\n" });
    fx.git(second, "push", "-q", "origin", BRANCH);
    expect(await target(branchSha)).toEqual({ ref: BRANCH, sha: moved, merged: false });

    const own = fx.push(second, "feature/finish", { "bell.js": "b\n" });
    expect(await target(branchSha)).toEqual({ ref: "feature/finish", sha: own, merged: false });

    fx.git(second, "push", "-q", "origin", `${own}:staging`);
    expect(await target(branchSha)).toEqual({ ref: "staging", sha: own, merged: true });
  });
});

describe("work thrown away", () => {
  const share = async (branchSha: string, finalSha: string) => {
    await fetchRemote(runner.clone);
    return thrownAwayShare(runner.clone, {
      baselineSha: baseline,
      branchSha,
      finalSha,
      author: "als-sim-first",
    });
  };
  const finish = (changes: Record<string, string>) => {
    const second = fx.clone("als-sim-second");
    fx.git(second, "checkout", "-q", BRANCH);
    const sha = fx.commit(second, changes);
    fx.git(second, "push", "-q", "origin", BRANCH);
    return sha;
  };

  it("is the share of added lines blame no longer gives the first developer", async () => {
    const { branchSha } = firstHalf();
    expect(await share(branchSha, branchSha)).toBe(0);
    // One of four lines rewritten; a re-indent and the lockfile don't count.
    const final = finish({
      "comments.js": "one\n  two\nTHREE\nfour\nfive\n",
      "package-lock.json": "{}\n",
    });
    expect(await share(branchSha, final)).toBe(0.25);
  });
  it("is everything when the final commit doesn't build on the branch", async () => {
    const { branchSha } = firstHalf();
    expect(await share(branchSha, baseline)).toBe(1);
  });
  it("follows a renamed file", async () => {
    const { branchSha } = firstHalf();
    const second = fx.clone("als-sim-second");
    fx.git(second, "checkout", "-q", BRANCH);
    fx.git(second, "mv", "comments.js", "thread.js");
    const final = fx.commit(second, {});
    fx.git(second, "push", "-q", "origin", BRANCH);
    expect(await share(branchSha, final)).toBe(0);
  });
});
