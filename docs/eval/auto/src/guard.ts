import { resolve, sep } from "node:path";

export const ALLOWED_TEST_REPOS: readonly string[] = ["gokulsankar2/tasklane-auto"];
export const FORBIDDEN_REPOS: readonly string[] = [
  "gokulsankar2/tasklane",
  "gokulsankar2/agentliveshare",
];

const SLUG_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

export function checkTestRepo(
  slug: string,
): { ok: true; slug: string } | { ok: false; reason: string } {
  if (typeof slug !== "string" || !SLUG_RE.test(slug)) {
    return { ok: false, reason: `not a valid owner/name slug: ${String(slug)}` };
  }
  const s = slug.toLowerCase();
  if (FORBIDDEN_REPOS.includes(s))
    return { ok: false, reason: `${s} is a protected repo and can never be reset` };
  if (!ALLOWED_TEST_REPOS.includes(s))
    return { ok: false, reason: `${s} is not in the test-repo allowlist` };
  return { ok: true, slug: s };
}

export function parseGitHubRemote(url: string): string | null {
  const u = url.trim();
  const m =
    /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(u) ??
    /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(u) ??
    /^ssh:\/\/git@github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(u);
  if (!m) return null;
  const slug = `${m[1]}/${m[2]}`;
  return SLUG_RE.test(slug) ? slug.toLowerCase() : null;
}

export function checkClone(o: {
  path: string;
  workDir: string;
  originUrl: string;
  testRepo: string;
}): { ok: true } | { ok: false; reason: string } {
  const repo = checkTestRepo(o.testRepo);
  if (!repo.ok) return repo;
  const work = resolve(o.workDir);
  const p = resolve(o.path);
  if (p === work) return { ok: false, reason: "clone path is the work dir itself" };
  if (!p.startsWith(work.endsWith(sep) ? work : work + sep)) {
    return { ok: false, reason: `clone path ${p} is outside work dir ${work}` };
  }
  const origin = parseGitHubRemote(o.originUrl);
  if (!origin) return { ok: false, reason: "origin is not a recognizable GitHub remote" };
  if (origin !== repo.slug)
    return { ok: false, reason: `origin ${origin} does not match test repo ${repo.slug}` };
  return { ok: true };
}

export interface RemoteResetPlan {
  archive: { branch: string; sha: string }[];
  forceToBaseline: ("staging" | "main")[];
  deleteBranches: string[];
}

const HEADS = "refs/heads/";

/** The data branch publish.ts pushes run results to. A reset must never archive, delete or flag it. */
export const DATA_BRANCH = "eval-data";

export function planRemoteReset(
  refs: ReadonlyMap<string, string>,
  baseline: string,
): RemoteResetPlan {
  if (!/^[0-9a-f]{40}$/i.test(baseline))
    throw new Error(`baseline is not a 40-hex sha: ${baseline}`);
  const base = baseline.toLowerCase();
  const branches = [...refs.entries()]
    .filter(([ref]) => ref.startsWith(HEADS))
    .map(([ref, sha]) => ({ branch: ref.slice(HEADS.length), sha }))
    .filter((b) => b.branch !== DATA_BRANCH);
  const archive = branches.filter((b) => b.sha.toLowerCase() !== base);
  const forceToBaseline = (["staging", "main"] as const).filter(
    (n) => refs.get(HEADS + n)?.toLowerCase() !== base,
  );
  const deleteBranches = branches
    .filter((b) => b.branch !== "main" && b.branch !== "staging")
    .map((b) => b.branch);
  return { archive, forceToBaseline, deleteBranches };
}
