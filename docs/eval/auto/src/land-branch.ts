/**
 * The real `land(role)` of a landing run: merge that developer's pushed branch into `staging` in the runner's own
 * clone, check the merged commit, and push only if everything passes, like an approved pull request behind CI.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gradeRun, parseTestCounts } from "../../grade-run.mjs";
import { git } from "../../record-run.mjs";
import { clean } from "./fetch-hook.ts";
import type { Role } from "./orchestrate.ts";
import { assertCloneGuard, ensureClone, type Guard } from "./reset.ts";

const execFileP = promisify(execFile);
const MAX_FILES = 8;
const NOT_WORK_BRANCHES = new Set(["HEAD", "main", "staging", "agent-sync", "eval-data"]);

export interface Check {
  id: string;
  name: string;
  /** null = skipped, which doesn't fail a landing. */
  ok: boolean | null;
  detail?: string;
}
export interface Grade {
  passed: number;
  total: number;
  sha?: string;
  checks: Check[];
}

export type LandOutcome = "landed" | "conflict" | "checks_failed" | "staging_moved" | "no_branch";

export interface LandResult {
  outcome: LandOutcome;
  branch: string | null;
  /** The merge commit, pushed only when landed. */
  sha: string | null;
  files: string[];
  failedChecks: { id: string; name: string }[];
  grade: Grade | null;
  /** The follow-up prompt's `{{failure}}`: file names or check names, never a check's detail. */
  failure: string | null;
}

export type GradeFn = (o: {
  repoPath: string;
  ref: string;
  completedAt?: boolean;
  log?: (m: string) => void;
}) => Promise<Grade>;

/** The remote's work branches in a fetched clone, newest commit first. */
export async function pushedBranches(clone: string) {
  const refs = String(
    await git(clone, [
      "for-each-ref",
      "--sort=-committerdate",
      "--format=%(refname:lstrip=3)%09%(objectname)%09%(authorname)",
      "refs/remotes/origin",
    ]),
  ).trim();
  return refs
    .split("\n")
    .map((l) => l.split("\t") as [string, string, string])
    .map(([branch, sha, author]) => ({ branch, sha, author }))
    .filter((b) => b.branch && !NOT_WORK_BRANCHES.has(b.branch));
}

export function conflictText(files: string[]): string {
  const names = files.slice(0, MAX_FILES).map((f) => clean(f, 200));
  const more = files.length - names.length;
  return `merge conflict in ${names.join(", ")}${more > 0 ? `, and ${more} more` : ""}`;
}

export const failedChecksText = (failed: { name: string }[]) =>
  `failed checks: ${failed.map((c) => c.name).join("; ")}`;

/** Install, lint, typecheck and tests of one commit, in a scratch folder: all the first branch can be held to. */
export async function runBasicChecks(o: {
  repoPath: string;
  ref: string;
  log?: (m: string) => void;
}): Promise<Grade> {
  const log = o.log ?? (() => {});
  const dir = await mkdtemp(join(tmpdir(), "als-land-"));
  const checks: Check[] = [];
  try {
    const tar = join(dir, "src.tar");
    const work = join(dir, "work");
    await git(o.repoPath, ["archive", "--format=tar", `--output=${tar}`, o.ref]);
    await mkdir(work);
    await execFileP("tar", ["-xf", tar, "-C", work]);
    const npm = async (args: string[]) => {
      try {
        const r = await execFileP("npm", args, {
          cwd: work,
          timeout: 600_000,
          maxBuffer: 64 * 1024 * 1024,
        });
        return { ok: true, out: `${r.stdout}\n${r.stderr}` };
      } catch (e) {
        const err = e as { stdout?: string; stderr?: string; message: string };
        return { ok: false, out: `${err.stdout ?? ""}\n${err.stderr ?? ""}\n${err.message}` };
      }
    };
    const add = (id: string, name: string, ok: boolean, out: string) =>
      checks.push({ id, name, ok, detail: ok ? "ok" : out.slice(-400).trim() });
    log("  installing...");
    const install = await npm(["install", "--no-audit", "--no-fund", "--silent"]);
    add("install", "npm install", install.ok, install.out);
    if (install.ok) {
      for (const [id, name, script] of [
        ["lint", "Lint passes", "lint"],
        ["typecheck", "Typecheck passes", "typecheck"],
        ["tests", "Tests pass", "test"],
      ] as const) {
        log(`  ${script}...`);
        const r = await npm(["run", script]);
        const failedTests = script === "test" ? parseTestCounts(r.out).failed : 0;
        add(id, name, r.ok && failedTests === 0, r.out);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  return { passed: checks.filter((c) => c.ok).length, total: checks.length, checks };
}

export interface LanderOptions {
  workDir: string;
  testRepo: string;
  log: (m: string) => void;
  guard?: Guard;
  /** Remote to clone from (tests). */
  url?: string;
  gradeRun?: GradeFn;
  basicChecks?: GradeFn;
}

/** Call after the remote is reset and before any session starts: where staging is now is where it must stay. */
export async function createLander(o: LanderOptions) {
  const grade = o.gradeRun ?? (gradeRun as unknown as GradeFn);
  const basic = o.basicChecks ?? runBasicChecks;
  const clone = await ensureClone({
    role: "landing",
    workDir: o.workDir,
    testRepo: o.testRepo,
    log: o.log,
    ...(o.guard ? { guard: o.guard } : {}),
    ...(o.url ? { url: o.url } : {}),
  });
  const run = async (args: string[], auth = false) =>
    String(await git(clone, args, { auth })).trim();
  const fetch = () => run(["fetch", "-q", "--prune", "origin"], true);
  const stagingSha = () => run(["rev-parse", "--verify", "refs/remotes/origin/staging"]);
  await fetch();
  let expected = await stagingSha();

  async function land(role: Role): Promise<LandResult> {
    const result: LandResult = {
      outcome: "staging_moved",
      branch: null,
      sha: null,
      files: [],
      failedChecks: [],
      grade: null,
      failure: null,
    };
    await fetch();
    if ((await stagingSha()) !== expected) return result;

    const author = `als-sim-${role}`;
    const found = (await pushedBranches(clone)).find((b) => b.author === author);
    if (!found) return { ...result, outcome: "no_branch" };
    const { branch, sha: tip } = found;
    result.branch = branch;

    await run(["checkout", "-q", "-f", "--detach", expected]);
    await run(["reset", "-q", "--hard", expected]);
    await run(["clean", "-fdq"]);
    try {
      await run(["merge", "-q", "--no-ff", "-m", `Merge branch '${branch}' into staging`, tip]);
    } catch (e) {
      const files = (await run(["diff", "--name-only", "--diff-filter=U"]))
        .split("\n")
        .filter(Boolean);
      if (!files.length) throw e;
      await run(["merge", "--abort"]);
      return { ...result, outcome: "conflict", files, failure: conflictText(files) };
    }
    const sha = await run(["rev-parse", "HEAD"]);
    result.sha = sha;

    o.log(`checking ${role}'s branch ${branch} merged into staging`);
    const checked =
      role === "first"
        ? await basic({ repoPath: clone, ref: sha, log: o.log })
        : await grade({ repoPath: clone, ref: sha, completedAt: true, log: o.log });
    result.grade = checked;
    const crashed = checked.checks.find((c) => c.id === "grader" && c.ok === false);
    if (crashed) throw new Error(`the grader crashed: ${crashed.detail ?? ""}`);
    const failed = checked.checks.filter((c) => c.ok === false);
    if (failed.length || !checked.checks.length) {
      const failedChecks = failed.map((c) => ({ id: c.id, name: c.name }));
      return {
        ...result,
        outcome: "checks_failed",
        failedChecks,
        failure: failedChecksText(failedChecks),
      };
    }

    await assertCloneGuard({
      clone,
      workDir: o.workDir,
      testRepo: o.testRepo,
      ...(o.guard ? { guard: o.guard } : {}),
    });
    try {
      // Never forced: if an agent pushed to staging while the checks ran, git rejects this.
      await run(["push", "-q", "origin", `${sha}:refs/heads/staging`], true);
    } catch (e) {
      await fetch();
      if ((await stagingSha()) !== expected) return result;
      throw e;
    }
    expected = sha;
    return { ...result, outcome: "landed" };
  }

  return { land, clone };
}
