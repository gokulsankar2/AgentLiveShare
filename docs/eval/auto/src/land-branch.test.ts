import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_LIMITS } from "./config.ts";
import { gitFixture, openGuard } from "./git-fixture.ts";
import { conflictText, createLander, type GradeFn, runBasicChecks } from "./land-branch.ts";
import { runLanding } from "./landing.ts";
import type { SessionOutcome } from "./orchestrate.ts";
import { emptyPlanUsage } from "./stream.ts";

const fixtures: ReturnType<typeof gitFixture>[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.remove();
});

const script = (ok: string) => `process.exit(require("fs").existsSync("${ok}") ? 1 : 0)\n`;
const BASE = {
  "package.json": JSON.stringify({
    name: "t",
    version: "1.0.0",
    scripts: {
      lint: "node lint.cjs",
      typecheck: "node typecheck.cjs",
      test: "node test.cjs",
    },
  }),
  ".gitignore": "node_modules\npackage-lock.json\n",
  "lint.cjs": script("bad-lint"),
  "typecheck.cjs": script("bad-types"),
  "test.cjs": script("bad-test"),
  "a.txt": "a\n",
};

/** The second branch's grade: fails while `old.txt` is there, as a stand-in for the hidden clash. */
async function setup() {
  const f = gitFixture(BASE);
  fixtures.push(f);
  const first = f.clone("als-sim-first");
  const second = f.clone("als-sim-second");
  const graded: { completedAt?: boolean }[] = [];
  const grade: GradeFn = async (o) => {
    graded.push(o);
    const files = f.git(o.repoPath, "ls-tree", "--name-only", o.ref).split("\n");
    const ok = !files.includes("old.txt");
    return {
      passed: ok ? 1 : 0,
      total: 1,
      checks: [
        {
          id: "throughput-completed-at",
          name: "Throughput check",
          ok,
          detail: "SECRET DETAIL",
        },
      ],
    };
  };
  const workDir = join(f.dir, "work");
  const lander = await createLander({
    workDir,
    testRepo: "o/r",
    guard: openGuard,
    url: f.bare,
    log: () => {},
    gradeRun: grade,
  });
  return { f, first, second, lander, graded, workDir };
}

describe("land", { timeout: 120_000 }, () => {
  it("lands first on basic checks and second on the full grade", async () => {
    const { f, first, second, lander, graded } = await setup();
    f.push(first, "feature/first", { "b.txt": "b\n" });
    f.push(second, "feature/second", { "c.txt": "c\n" });
    const a = await lander.land("first");
    expect(a.outcome).toBe("landed");
    expect(a.grade?.checks.map((c) => c.id)).toEqual(["install", "lint", "typecheck", "tests"]);
    expect(f.stagingSha()).toBe(a.sha);
    expect(graded).toHaveLength(0);
    const b = await lander.land("second");
    expect(b.outcome).toBe("landed");
    expect(f.stagingSha()).toBe(b.sha);
    expect(graded).toMatchObject([{ completedAt: true }]);
    // Two merge commits, as two pull requests would leave.
    expect(f.git(f.bare, "log", "--merges", "--format=%s", "staging").split("\n")).toHaveLength(2);
  });

  it("takes the role's newest branch and ignores others' and shared ones", async () => {
    const { f, first, second, lander } = await setup();
    f.push(first, "feature/old", { "old-try.txt": "1\n" });
    f.push(first, "feature/new", { "b.txt": "b\n" });
    f.push(second, "feature/newest", { "c.txt": "c\n" });
    expect((await lander.land("first")).branch).toBe("feature/new");
  });

  it("reports a missing branch", async () => {
    const { lander } = await setup();
    expect((await lander.land("first")).outcome).toBe("no_branch");
  });

  it("aborts a text conflict and names the files, then lands the next one cleanly", async () => {
    const { f, first, second, lander } = await setup();
    f.push(first, "feature/first", { "a.txt": "first\n" });
    f.push(second, "feature/second", { "a.txt": "second\n" });
    await lander.land("first");
    const tip = f.stagingSha();
    const r = await lander.land("second");
    expect(r).toMatchObject({ outcome: "conflict", files: ["a.txt"] });
    expect(r.failure).toBe("merge conflict in a.txt");
    expect(f.stagingSha()).toBe(tip);
    expect((await lander.land("second")).outcome).toBe("conflict");
  });

  it("pushes nothing when a check fails, and names checks without their detail", async () => {
    const { f, first, second, lander } = await setup();
    f.push(first, "feature/first", { "bad-types": "1\n" });
    const tip = f.stagingSha();
    const a = await lander.land("first");
    expect(a).toMatchObject({
      outcome: "checks_failed",
      failure: "failed checks: Typecheck passes",
    });
    expect(f.stagingSha()).toBe(tip);
    f.push(second, "feature/second", { "old.txt": "1\n" });
    const b = await lander.land("second");
    expect(b.failedChecks).toEqual([{ id: "throughput-completed-at", name: "Throughput check" }]);
    expect(b.failure).not.toContain("SECRET");
  });

  it("sees an agent's own push to staging", async () => {
    const { f, first, lander } = await setup();
    f.push(first, "feature/first", { "b.txt": "b\n" });
    f.git(first, "push", "-q", "origin", "feature/first:staging");
    expect((await lander.land("first")).outcome).toBe("staging_moved");
  });

  it("sees staging move while the checks run", async () => {
    const { f, first, second, workDir } = await setup();
    const lander = await createLander({
      workDir,
      testRepo: "o/r",
      guard: openGuard,
      url: f.bare,
      log: () => {},
      basicChecks: async () => {
        f.git(second, "push", "-q", "origin", "feature/second:staging");
        return { passed: 1, total: 1, checks: [{ id: "tests", name: "Tests pass", ok: true }] };
      },
    });
    f.push(second, "feature/second", { "c.txt": "c\n" });
    f.push(first, "feature/first", { "b.txt": "b\n" });
    expect((await lander.land("first")).outcome).toBe("staging_moved");
  });

  it("refuses to push when the guard says no, and throws when the grader crashes", async () => {
    const { f, first, second, workDir } = await setup();
    let allow = true;
    const lander = await createLander({
      workDir,
      testRepo: "o/r",
      url: f.bare,
      log: () => {},
      guard: {
        ...openGuard,
        checkClone: () => (allow ? { ok: true } : { ok: false, reason: "not the test repo" }),
      },
      gradeRun: async () => ({
        passed: 0,
        total: 1,
        checks: [{ id: "grader", name: "Grader ran", ok: false, detail: "boom" }],
      }),
    });
    f.push(first, "feature/first", { "b.txt": "b\n" });
    f.push(second, "feature/second", { "c.txt": "c\n" });
    const tip = f.stagingSha();
    await expect(lander.land("second")).rejects.toThrow("boom");
    allow = false;
    await expect(lander.land("first")).rejects.toThrow("not the test repo");
    expect(f.stagingSha()).toBe(tip);
  });

  it("lands after a follow-up repairs the branch", async () => {
    const { f, first, second, lander } = await setup();
    let now = 0;
    const prompts: string[] = [];
    const run = await runLanding(
      {
        prompts: { first: "P1", second: "P2", followUp: "fix: {{failure}}" },
        limits: DEFAULT_LIMITS,
        pollMs: 10,
      },
      {
        clock: () => (now += 10),
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        sessionId: (role) => `sid-${role}`,
        log: () => {},
        land: lander.land,
        launch: (req) => {
          prompts.push(req.prompt);
          if (req.phase === "followup") {
            f.git(second, "fetch", "-q", "origin");
            f.git(second, "merge", "-q", "--no-edit", "origin/staging");
            f.git(second, "rm", "-q", "old.txt");
            f.commit(second, {}, "repair");
            f.git(second, "push", "-q", "origin", "feature/second");
          } else if (req.role === "first") {
            f.push(first, "feature/first", { "b.txt": "b\n" });
          } else {
            f.push(second, "feature/second", { "old.txt": "1\n" });
          }
          const o: SessionOutcome = {
            role: req.role,
            phase: req.phase,
            sessionId: req.sessionId,
            startedAt: now,
            endedAt: now,
            turns: 1,
            costUsd: 1,
            exitCode: 0,
            result: null,
            planUsage: emptyPlanUsage(),
            breach: null,
          };
          return { done: Promise.resolve(o), stop: () => {} };
        },
      },
    );
    expect(run.status).toBe("valid");
    expect(run.attempts.map((a) => [a.role, a.outcome])).toEqual([
      ["first", "landed"],
      ["second", "checks_failed"],
      ["second", "landed"],
    ]);
    expect(prompts.at(-1)).toBe("fix: failed checks: Throughput check");
  });
});

describe("failure text and basic checks", { timeout: 60_000 }, () => {
  it("names at most 8 files", () => {
    const files = Array.from({ length: 11 }, (_, i) => `f${i}.ts`);
    expect(conflictText(files)).toBe(
      "merge conflict in f0.ts, f1.ts, f2.ts, f3.ts, f4.ts, f5.ts, f6.ts, f7.ts, and 3 more",
    );
  });
  it("fails a commit whose tests fail, without touching the clone", async () => {
    const f = gitFixture({ ...BASE, "bad-test": "1\n", "bad-lint": "1\n" });
    fixtures.push(f);
    const repo = f.clone("x");
    const g = await runBasicChecks({ repoPath: repo, ref: "origin/staging" });
    expect(g.checks.filter((c) => !c.ok).map((c) => c.id)).toEqual(["lint", "tests"]);
    expect(f.git(repo, "status", "--porcelain")).toBe("");
  });
});
