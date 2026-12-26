import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { evaluatePreflight, git, readPreflightState } from "../../record-run.mjs";
import type { RemoteResetPlan } from "./guard.ts";
import { checkClone, checkTestRepo, DATA_BRANCH, planRemoteReset } from "./guard.ts";

const execFileP = promisify(execFile);

export interface Guard {
  checkTestRepo: typeof checkTestRepo;
  checkClone: typeof checkClone;
}
export const realGuard: Guard = { checkTestRepo, checkClone };

// ---- pure helpers ----------------------------------------------------------

export function parseLsRemote(text: string): Map<string, string> {
  const refs = new Map<string, string>();
  for (const line of text.split("\n")) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (sha && ref) refs.set(ref, sha);
  }
  return refs;
}

/** The v0-baseline tag's commit: the peeled entry when the tag is annotated. */
export function baselineFromRefs(refs: ReadonlyMap<string, string>): string | null {
  return refs.get("refs/tags/v0-baseline^{}") ?? refs.get("refs/tags/v0-baseline") ?? null;
}

export const archiveRef = (runId: string, branch: string) =>
  `refs/archive/before-${runId}/${branch}`;

/** After a reset: staging and main at the baseline and no other heads. Returns problems. */
export function verifyResetRefs(refs: ReadonlyMap<string, string>, baseline: string): string[] {
  const problems: string[] = [];
  for (const b of ["staging", "main"]) {
    if (refs.get(`refs/heads/${b}`) !== baseline) problems.push(`${b} is not at the baseline`);
  }
  for (const r of refs.keys()) {
    if (
      r.startsWith("refs/heads/") &&
      r !== "refs/heads/main" &&
      r !== "refs/heads/staging" &&
      r !== `refs/heads/${DATA_BRANCH}`
    )
      problems.push(`stray branch ${r}`);
  }
  return problems;
}

export const insideDir = (path: string, dir: string) => {
  const d = resolve(dir);
  const p = resolve(path);
  return p !== d && p.startsWith(d.endsWith(sep) ? d : d + sep);
};

// ---- I/O -------------------------------------------------------------------

async function originUrl(clone: string): Promise<string> {
  return String(await git(clone, ["remote", "get-url", "origin"])).trim();
}

/** Run right before every destructive call, not only at startup. */
export async function assertCloneGuard(o: {
  clone: string;
  workDir: string;
  testRepo: string;
  guard?: Guard;
}): Promise<void> {
  const guard = o.guard ?? realGuard;
  const r = guard.checkTestRepo(o.testRepo);
  if (!r.ok) throw new Error(`guard: ${r.reason}`);
  const c = guard.checkClone({
    path: o.clone,
    workDir: o.workDir,
    originUrl: await originUrl(o.clone),
    testRepo: o.testRepo,
  });
  if (!c.ok) throw new Error(`guard: ${c.reason}`);
}

export async function ensureClone(o: {
  /** "landing" is the runner's own clone, where it merges the branches (land-branch.ts). */
  role: "first" | "second" | "landing";
  workDir: string;
  testRepo: string;
  guard?: Guard;
  url?: string;
  log: (m: string) => void;
}): Promise<string> {
  const guard = o.guard ?? realGuard;
  const path = join(o.workDir, "clones", o.role);
  const repo = guard.checkTestRepo(o.testRepo);
  if (!repo.ok) throw new Error(repo.reason);
  if (!existsSync(join(path, ".git"))) {
    await mkdir(join(o.workDir, "clones"), { recursive: true });
    o.log(`cloning ${repo.slug} into ${path}`);
    await git(o.workDir, ["clone", "-q", o.url ?? `https://github.com/${repo.slug}.git`, path], {
      auth: true,
    });
  }
  const set = (k: string, v: string) => git(path, ["config", "--local", k, v]);
  await git(path, ["config", "--local", "--replace-all", "credential.helper", ""]);
  await git(path, ["config", "--local", "--add", "credential.helper", "!gh auth git-credential"]);
  await set("user.name", `als-sim-${o.role}`);
  await set("user.email", `als-sim-${o.role}@users.noreply.github.com`);
  const c = guard.checkClone({
    path,
    workDir: o.workDir,
    originUrl: await originUrl(path),
    testRepo: o.testRepo,
  });
  if (!c.ok) throw new Error(`clone guard: ${c.reason}`);
  return path;
}

export async function resetRemote(o: {
  clone: string;
  workDir: string;
  testRepo: string;
  runId: string;
  dryRun: boolean;
  guard?: Guard;
  log: (m: string) => void;
}): Promise<RemoteResetPlan> {
  const assertGuard = () => assertCloneGuard(o);
  await assertGuard();
  const lsRemote = async () =>
    parseLsRemote(
      String(await git(o.clone, ["ls-remote", "--heads", "--tags", "origin"], { auth: true })),
    );
  const refs = await lsRemote();
  const baseline = baselineFromRefs(refs);
  if (!baseline) throw new Error("the v0-baseline tag is not on the remote");
  const plan = planRemoteReset(refs, baseline);
  o.log(
    `remote plan: archive ${plan.archive.map((a) => a.branch).join(", ") || "nothing"}; force ${plan.forceToBaseline.join(", ") || "nothing"} to ${baseline.slice(0, 7)}; delete ${plan.deleteBranches.join(", ") || "nothing"}`,
  );
  if (o.dryRun) return plan;

  await git(o.clone, ["fetch", "-q", "--tags", "origin", "+refs/heads/*:refs/remotes/origin/*"], {
    auth: true,
  });
  for (const a of plan.archive) {
    await assertGuard();
    await git(o.clone, ["push", "-q", "origin", `${a.sha}:${archiveRef(o.runId, a.branch)}`], {
      auth: true,
    });
  }
  if (plan.archive.length) {
    const after = parseLsRemote(
      String(
        await git(o.clone, ["ls-remote", "origin", `refs/archive/before-${o.runId}/*`], {
          auth: true,
        }),
      ),
    );
    for (const a of plan.archive) {
      if (after.get(archiveRef(o.runId, a.branch)) !== a.sha)
        throw new Error(`archive of ${a.branch} did not save; aborting before any force-push`);
    }
  }
  for (const b of plan.forceToBaseline) {
    await assertGuard();
    await git(o.clone, ["push", "-q", "--force", "origin", `${baseline}:refs/heads/${b}`], {
      auth: true,
    });
  }
  for (const b of plan.deleteBranches) {
    await assertGuard();
    await git(o.clone, ["push", "-q", "origin", "--delete", `refs/heads/${b}`], { auth: true });
  }
  const problems = verifyResetRefs(await lsRemote(), baseline);
  if (problems.length) throw new Error(`remote reset verification failed: ${problems.join("; ")}`);
  o.log("remote reset verified");
  return plan;
}

export async function resetClone(
  clone: string,
  dryRun: boolean,
  log: (m: string) => void,
): Promise<void> {
  log(`${dryRun ? "would reset" : "resetting"} clone ${clone}`);
  if (dryRun) return;
  await git(clone, ["fetch", "-q", "--prune", "--tags", "origin"], { auth: true });
  await git(clone, ["checkout", "-f", "staging"]).catch(() =>
    git(clone, ["checkout", "-f", "-B", "staging", "origin/staging"]),
  );
  await git(clone, ["reset", "-q", "--hard", "origin/staging"]);
  await git(clone, ["branch", "-f", "main", "origin/main"]);
  const branches = String(
    await git(clone, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]),
  )
    .split("\n")
    .filter(Boolean);
  for (const b of branches.filter((x) => !["main", "staging", "agent-sync"].includes(x)))
    await git(clone, ["branch", "-D", b]);
  await git(clone, ["clean", "-fdq"]);
  if (!existsSync(join(clone, "node_modules")))
    await execFileP("npm", ["install", "--no-audit", "--no-fund"], {
      cwd: clone,
      maxBuffer: 64 * 1024 * 1024,
    });
  await execFileP("npm", ["run", "seed"], { cwd: clone, maxBuffer: 64 * 1024 * 1024 });
  const dirty = String(await git(clone, ["status", "--porcelain"])).trim();
  if (dirty)
    throw new Error(
      `clone ${clone} is not clean after reset:\n${dirty.split("\n").slice(0, 5).join("\n")}`,
    );
}

export async function wipeState(stateDir: string, workDir: string): Promise<void> {
  if (!insideDir(stateDir, workDir))
    throw new Error(`refusing to wipe ${stateDir}: not inside ${workDir}`);
  await rm(stateDir, { recursive: true, force: true });
  await mkdir(stateDir, { recursive: true });
}

/**
 * The recorder's preflight, except that the eval-data branch (where runs are published, on this same repo) is not
 * a "leftover remote branch". record-run.mjs's own list doesn't know it, and we don't change that file for it.
 */
export async function preflightIgnoringData(
  repoPath: string,
  log: (m: string) => void,
): Promise<boolean> {
  log("checking that this clone and the tasklane remote are back at the baseline...");
  const state = await readPreflightState(repoPath);
  state.remote.branches = state.remote.branches.filter((b: string) => b !== DATA_BRANCH);
  const result = evaluatePreflight(state);
  for (const c of result.checks) {
    log(`  ${c.ok ? "PASS" : "FAIL"}  ${c.name}: ${c.detail}`);
    if (!c.ok) log(`        fix: ${c.fix}`);
  }
  log(result.ok ? "PREFLIGHT OK" : "PREFLIGHT FAILED");
  return result.ok;
}

export async function preflightBoth(clones: string[], log: (m: string) => void): Promise<boolean> {
  let ok = true;
  for (const c of clones) ok = (await preflightIgnoringData(c, log)) && ok;
  return ok;
}
