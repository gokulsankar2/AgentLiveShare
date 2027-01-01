import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  type Clash,
  canKeepBoth,
  countWords,
  goneWords,
  isPlainBranch,
  keepBothAttributes,
  parseTeamConfig,
  REQUEST_REF,
  type RedactConfig,
  type RequestRow,
  type RequestState,
  redactText,
  removedWords,
  requestBranches,
  type StaleBranch,
  SYNC_BRANCH,
  TEAM_CONFIG_PATH,
  type TeammateRequest,
} from "@als/core";
import { SAFE_GIT } from "./distill.js";

// The git side of Head Start (docs/ARCHITECTURE.md §2.6): moving requests, and
// finding out where teammates' work is and whether it clashes. Everything read
// from origin is untrusted; @als/core checks and frames it.

const GIT_TIMEOUT_MS = 5_000;
const STATE_DAYS = 7;
const DAY_S = 86_400;
/** Longer than any look at origin takes. What is older was left behind by one that was killed. */
const ABANDONED_MS = 60_000;

interface GitResult {
  /** Null when git was killed or never started. */
  code: number | null;
  out: string;
}
interface GitOptions {
  input?: string;
  env?: Record<string, string>;
  maxBuffer?: number;
}
/** Runs git in one folder. Resolves to its output, or undefined on any failure. */
export type Git = (args: string[], o?: GitOptions) => Promise<string | undefined>;
type Env = Record<string, string>;

const runGit = (cwd: string, args: string[], o: GitOptions = {}): Promise<GitResult> =>
  new Promise((done) => {
    const child = execFile(
      "git",
      [...SAFE_GIT, "-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args],
      {
        cwd,
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: o.maxBuffer ?? 1 << 20,
        // Never stop to ask for a password: a hook has nobody to ask.
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", ...o.env },
      },
      (err, stdout) =>
        done({
          code: err ? (typeof err.code === "number" ? err.code : null) : 0,
          out: stdout.trim(),
        }),
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(o.input ?? "");
  });

export const gitIn =
  (cwd: string, env: Env = {}): Git =>
  async (args, o) => {
    const r = await runGit(cwd, args, { ...o, env: { ...env, ...o?.env } });
    return r.code === 0 ? r.out : undefined;
  };

const lines = (out: string | undefined) => (out ?? "").split("\n").filter(Boolean);
const names = (out: string | undefined) => (out ?? "").split("\0").filter(Boolean);

/** `origin`'s push address or addresses, exactly as git would use them. */
export const pushAddress = (git: Git) => git(["remote", "get-url", "--push", "--all", "origin"]);

/** For people to read: without a user name or token in it. */
export function displayAddress(address: string): string {
  const [first = ""] = address.split("\n");
  const bare = first.replace(/^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^/]*@)?/i, "").replace(/\.git$/, "");
  return redactText(bare).text;
}

// --- reading origin ---

export interface Origin {
  rows: RequestRow[];
  /** The team's redaction rules, or why nothing may be shared under them. */
  config: { ok: true; config: RedactConfig } | { ok: false; reason: string };
  /** Branch name to newest commit. Next to none when there were too many to fetch in time. */
  heads: ReadonlyMap<string, string>;
  /** Where those branches are while `use` runs. */
  headsAt: string;
}

/**
 * Fetch everyone's requests and branches into a namespace of the caller's own
 * (`as`), let `use` read them, and delete the refs again: left behind, they
 * would show up in `git log --all`. Undefined when the fetch failed.
 */
export async function withOrigin<T>(
  git: Git,
  as: string,
  use: (origin: Origin) => Promise<T>,
): Promise<T | undefined> {
  const mine = `${OWN_REFS}/${as}`;
  const headsAt = `${mine}/heads`;
  const fetch = (branches: string) =>
    git([
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-write-fetch-head",
      "--no-recurse-submodules",
      // Leave the clone's own origin/* branches alone.
      "--refmap=",
      "origin",
      `+${REQUEST_REF}/*:${mine}/requests/*`,
      // A pattern, so that a repository without such a branch isn't an error.
      `+refs/heads/${branches}:${headsAt}/${branches}`,
    ]);
  try {
    const start = Date.now();
    let fetched = await fetch("*");
    // Where the branches take too long, the requests and team rules still work.
    if (fetched === undefined && Date.now() - start >= GIT_TIMEOUT_MS)
      fetched = await fetch(`${SYNC_BRANCH}*`);
    if (fetched === undefined) return undefined;
    const list = await git([
      "-c",
      "i18n.logOutputEncoding=UTF-8",
      "for-each-ref",
      "--sort=-committerdate",
      "--count=100",
      // The subject is always one line, so a message can't forge another row.
      "--format=%(refname)%09%(committerdate:unix)%09%(contents:subject)",
      `${mine}/requests`,
    ]);
    const tips = await git(["for-each-ref", "--format=%(objectname) %(refname)", headsAt]);
    // Too much to read, for one: say so rather than act as if nobody had asked anything.
    if (list === undefined || tips === undefined) return undefined;
    const rows = lines(list).map((line) => {
      const [ref = "", at = "", ...message] = line.split("\t");
      return {
        ref: `${REQUEST_REF}${ref.slice(`${mine}/requests`.length)}`,
        at: Number(at),
        message: message.join("\t"),
      };
    });
    const heads = new Map(
      lines(tips).map((l) => {
        const at = l.indexOf(" ");
        return [l.slice(at + headsAt.length + 2), l.slice(0, at)] as const;
      }),
    );
    const config = await teamConfig(git, heads.has(SYNC_BRANCH), `${headsAt}/${SYNC_BRANCH}`);
    return await use({ rows, config, heads, headsAt });
  } finally {
    await dropRefs(git, mine);
  }
}

const OWN_REFS = "refs/headstart";
async function dropRefs(git: Git, under: string) {
  const refs = await git(["for-each-ref", "--format=delete %(refname)", under]);
  if (refs) await git(["update-ref", "--stdin"], { input: `${refs}\n` });
}

async function teamConfig(git: Git, exists: boolean, branch: string): Promise<Origin["config"]> {
  if (!exists) return { ok: true, config: {} };
  const listed = await git(["ls-tree", "--name-only", branch, TEAM_CONFIG_PATH]);
  // Only an empty answer means there's no config. No answer at all blocks.
  if (listed === "") return { ok: true, config: {} };
  const content = listed && (await git(["show", `${branch}:${TEAM_CONFIG_PATH}`]));
  return content ? parseTeamConfig(content) : { ok: false, reason: "can't be read" };
}

// --- where teammates' work is ---

const SHARED = /^(?:main|master|trunk|dev|develop|development|staging|next|release(?:[/-].*)?)$/;

/** Tells the branches others build on: `origin`'s default one, and names that everybody uses for that. */
async function sharedBranches(git: Git): Promise<(name: string) => boolean> {
  const head = await git(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  const main = head?.replace(/^refs\/remotes\/origin\//, "");
  return (name) => name === main || SHARED.test(name);
}

/** Says for each request whether its work is still being done, pushed or merged. */
export async function withStates(
  git: Git,
  o: Origin,
  list: TeammateRequest[],
): Promise<TeammateRequest[]> {
  if (!list.some((r) => r.tip)) return list;
  const isShared = await sharedBranches(git);
  const claimed = requestBranches(o.rows);
  const stateOf = async (r: TeammateRequest): Promise<RequestState> => {
    if (!r.branch || !r.tip) return { kind: "working" };
    // Finds nothing when the commit isn't there at all.
    const holding = lines(
      await git(["for-each-ref", `--contains=${r.tip}`, "--format=%(refname)", o.headsAt]),
    ).map((ref) => ref.slice(o.headsAt.length + 1));
    const into = holding.find(isShared) ?? holding.find((n) => !claimed.has(n));
    if (into !== undefined && into !== r.branch) return { kind: "merged", into };
    return o.heads.has(r.branch) ? { kind: "pushed", branch: r.branch } : { kind: "gone" };
  };
  return Promise.all(list.map(async (r) => ({ ...r, state: await stateOf(r) })));
}

/** Local branches without commits of their own that miss newer ones on origin: at most two, shared ones first. */
export async function staleBranches(git: Git, o: Origin): Promise<StaleBranch[]> {
  const local = lines(
    await git([
      "for-each-ref",
      "--sort=-committerdate",
      "--count=20",
      "--format=%(objectname) %(upstream) %(refname:lstrip=2)",
      "refs/heads",
    ]),
  );
  const found = await Promise.all(
    local.map(async (l) => {
      const [tip = "", upstream = "", name = ""] = l.split(" ");
      const theirs = o.heads.get(name);
      if (upstream !== `refs/remotes/origin/${name}` || !theirs || theirs === tip) return [];
      const count = await git(["rev-list", "--left-right", "--count", `${tip}...${theirs}`]);
      const [ahead, behind] = (count ?? "").split("\t").map(Number);
      return ahead === 0 && behind ? [{ name, behind }] : [];
    }),
  );
  const isShared = await sharedBranches(git);
  return found
    .flat()
    .sort((a, b) => Number(isShared(b.name)) - Number(isShared(a.name)))
    .slice(0, 2);
}

/** `id` stays the same when the branch lands as it is: it is its newest commit that isn't a merge. */
export type FoundClash = Clash & { tip: string; id: string };

/**
 * Newer work on origin that `mine` breaks with: at most two branches, shared
 * ones first. `where` has the scratch that `mine` is in, if it isn't in the clone.
 */
export async function findClashes(
  cwd: string,
  o: Origin,
  mine: { branch: string; tip: string },
  nowS: number,
  where: Env = {},
): Promise<FoundClash[]> {
  // In a partial clone, comparing would otherwise download the files of every commit it touches.
  const env = { ...where, GIT_NO_LAZY_FETCH: "1" };
  const git = gitIn(cwd, env);
  const isShared = await sharedBranches(git);
  const me = await git(["config", "--get", "user.email"]);
  const candidates = lines(
    await git([
      "for-each-ref",
      `--no-merged=${mine.tip}`,
      "--sort=-committerdate",
      "--count=30",
      "--format=%(refname)%09%(objectname)%09%(committerdate:unix)%09%(authoremail:trim)%09%(authorname)%09%(contents:subject)",
      o.headsAt,
    ]),
  )
    .map((l) => {
      const [ref = "", tip = "", at = "", email = "", by = "", ...commit] = l.split("\t");
      const branch = ref.slice(o.headsAt.length + 1);
      const age = Math.max(0, nowS - Number(at));
      const own = branch === mine.branch || (me !== undefined && email === me);
      return { branch, shared: isShared(branch), own, tip, age, by, commit: commit.join(" ") };
    })
    // The user's other branches aren't a teammate's, and this one there may be an older version of it.
    .filter((c) => c.shared || !c.own)
    // The agent gets the name in a command to run, so only names that are safe there.
    .filter((c) => c.branch !== SYNC_BRANCH && isPlainBranch(c.branch))
    // Someone's branch of last week isn't news. What everybody builds on is, however old.
    .filter((c) => c.shared || c.age < DAY_S)
    .slice(0, 8)
    .sort((a, b) => Number(b.shared) - Number(a.shared));

  const clashes: FoundClash[] = [];
  const looked: string[] = [];
  for (const { own: _own, ...c } of candidates) {
    if (clashes.length === 2) break;
    // A branch that is merged into one already looked at needs no line of its own.
    const covered = await Promise.all(
      looked.map((tip) => git(["merge-base", "--is-ancestor", c.tip, tip])),
    );
    if (covered.some((r) => r !== undefined)) continue;
    looked.push(c.tip);
    const how = await breaks(cwd, env, mine.tip, c.tip);
    if (!how) continue;
    // In this order a commit never comes after its parent, also when both are from the same second.
    const id = await git(["rev-list", "--no-merges", "--date-order", "--max-count=1", c.tip]);
    clashes.push({ ...c, ...how, id: id || c.tip });
  }
  return clashes;
}

const MAX_DIFF_BYTES = 1 << 24;
/** Long, made by tools, and full of words. */
const LOCK_FILES = ["package-lock.json", "pnpm-lock.yaml", "*.lock", "go.sum"];

/** How `mine` and `theirs` break together, or undefined when nothing says they do. */
async function breaks(cwd: string, env: Env, mine: string, theirs: string) {
  const git = gitIn(cwd, env);
  const base = await git(["merge-base", mine, theirs]);
  if (!base) return undefined;
  const diff = (to: string) => {
    const args = [
      "diff",
      "--unified=0",
      "--no-renames",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      base,
      to,
      "--",
      ":/",
      ...LOCK_FILES.map((f) => `:(top,exclude,glob)**/${f}`),
    ];
    return git(args, { maxBuffer: MAX_DIFF_BYTES });
  };
  // Merges in memory. Exit code 1 means conflicts; a git too old for this fails with another one.
  const merging = runGit(
    cwd,
    [
      ...["-c", "merge.conflictStyle=diff3"],
      ...["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", mine, theirs],
    ],
    { env },
  );
  const [ours = "", others = ""] = await Promise.all([diff(mine), diff(theirs)]);
  const [gone, theyUse, merge] = await Promise.all([
    goneFrom(git, theirs, removedWords(ours, others)),
    goneFrom(git, mine, removedWords(others, ours)),
    merging,
  ]);
  const [tree = "", ...files] = merge.code === 1 ? names(merge.out) : [];
  const conflicts = [...new Set(files)];
  if (!conflicts.length && !gone.length && !theyUse.length) return undefined;
  return { conflicts, keepBoth: await allKeepBoth(git, conflicts, tree, base), gone, theyUse };
}

const MAX_KEPT_FILES = 12;
/**
 * Whether every one of the conflicts in `tree` is settled by keeping both
 * sides. One that isn't may mean that both built the same thing, and then
 * the others need a look too.
 */
async function allKeepBoth(git: Git, files: string[], tree: string, base: string) {
  if (!files.length || files.length > MAX_KEPT_FILES) return false;
  const each = await Promise.all(
    files.map(async (f) => {
      const [merged, before] = await Promise.all(
        [tree, base].map((t) => git(["cat-file", "blob", `${t}:${f}`])),
      );
      return merged !== undefined && canKeepBoth(f, merged, before);
    }),
  );
  return each.every(Boolean);
}

/** Which of the removed words are really gone from the whole tree of `commit`, not just from some places. */
async function goneFrom(git: Git, commit: string, removed: ReadonlyMap<string, number>) {
  if (!removed.size) return [];
  const words = [...removed.keys()].flatMap((w) => ["-e", w]);
  const count = async (flags: string[]) =>
    // Exit code 1, so undefined, when there is no match at all.
    countWords((await git(["grep", "-I", "-h", "-w", "-F", ...flags, ...words, commit])) ?? "");
  // One line per match. It fails when there are too many, which `sure` tells from none.
  const left = await count(["-o"]);
  const sure = left.size > 0 || !(await git(["grep", "-I", "-q", "-w", "-F", ...words, commit]));
  return sure ? goneWords(removed, left) : [];
}

/** Writes the git attributes file with which a merge keeps both sides in `files`. */
export async function writeKeepBoth(git: Git, cwd: string, session: string, files: string[]) {
  const dir = await ownFolder(git, cwd);
  if (!dir || !files.length) return undefined;
  // It takes the place of the user's own, so what that says has to be in it.
  const usual =
    (await git(["config", "--type=path", "--get", "core.attributesFile"])) ??
    join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "git", "attributes");
  const own = await readFile(resolve(cwd, usual), "utf8").catch(() => "");
  const path = join(dir, `${session}.keep-both`);
  await mkdir(dir, { recursive: true });
  await writeFile(path, `${own}\n${keepBothAttributes(files)}`);
  return path;
}

// --- work that isn't committed yet ---

/** The clone's folder for what Head Start remembers. */
async function ownFolder(git: Git, cwd: string): Promise<string | undefined> {
  const common = await git(["rev-parse", "--git-common-dir"]);
  return common && join(resolve(cwd, common), "head-start");
}

/**
 * Lets `use` write git objects and an index that aren't the clone's. Gone
 * afterwards. Only one at a time per `name`: undefined when another is at it.
 */
export async function withScratch<T>(
  git: Git,
  cwd: string,
  name: string,
  use: (env: Env) => Promise<T>,
): Promise<T | undefined> {
  const folder = await ownFolder(git, cwd);
  const objects = await git(["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
  if (!folder || !objects) return undefined;
  const dir = join(folder, `${name}.scratch`);
  await mkdir(folder, { recursive: true });
  try {
    await mkdir(dir);
  } catch {
    const other = await stat(dir).catch(() => undefined);
    if (other && Date.now() - other.mtimeMs < ABANDONED_MS) return undefined;
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir);
  }
  try {
    await mkdir(join(dir, "objects"));
    return await use({
      GIT_INDEX_FILE: join(dir, "index"),
      GIT_OBJECT_DIRECTORY: join(dir, "objects"),
      // Quoted the way git reads it, for a path with a colon in it.
      GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects),
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const MAX_FILE_BYTES = 1 << 20;
const MAX_CHANGED_FILES = 500;

/**
 * A commit of everything as it is on disk now in a working tree, written to `env`'s scratch, or
 * HEAD when that is the same. Undefined when too much has changed to read, or
 * in the middle of a merge or rebase.
 */
export async function snapshot(top: string, env: Env): Promise<string | undefined> {
  const git = gitIn(top, env);
  const inMiddle = await Promise.all(
    ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"].map(
      async (f) => {
        const path = await git(["rev-parse", "--git-path", f]);
        return path !== undefined && (await stat(resolve(top, path)).catch(() => undefined));
      },
    ),
  );
  if (inMiddle.some(Boolean)) return undefined;
  // A copy, because it knows which files haven't changed without reading them.
  const index = await gitIn(top)(["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  if (!index || !env.GIT_INDEX_FILE) return undefined;
  await copyFile(index, env.GIT_INDEX_FILE);
  const listed = await git(["ls-files", "-z", "-m", "-o", "-d", "--exclude-standard"]);
  const changed = [...new Set(names(listed))];
  if (listed === undefined || changed.length > MAX_CHANGED_FILES) return undefined;
  const small = await Promise.all(
    changed.map(async (f) => {
      const file = await lstat(join(top, f)).catch(() => undefined);
      return !file || (file.isFile() && file.size <= MAX_FILE_BYTES);
    }),
  );
  const paths = changed.filter((_f, i) => small[i]);
  const input = paths.map((f) => `${f}\0`).join("");
  if ((await git(["update-index", "--add", "--remove", "-z", "--stdin"], { input })) === undefined)
    return undefined;
  const tree = await git(["write-tree"]);
  if (tree && tree === (await git(["rev-parse", "HEAD^{tree}"]))) return git(["rev-parse", "HEAD"]);
  const who = { NAME: "head-start", EMAIL: "head-start@localhost" };
  return (
    tree &&
    git(["commit-tree", tree, "-p", "HEAD", "-m", "work in progress"], {
      env: Object.fromEntries(
        ["AUTHOR", "COMMITTER"].flatMap((r) =>
          Object.entries(who).map(([k, v]) => [`GIT_${r}_${k}`, v]),
        ),
      ),
    })
  );
}

// --- writing to origin ---

export const push = (git: Git, refspecs: string[]) =>
  git([
    "-c",
    "push.gpgSign=false",
    "push",
    "--quiet",
    "--no-follow-tags",
    "--recurse-submodules=no",
    "origin",
    ...refspecs,
  ]);

/** Push the payload as the message of an empty commit, dated `at` (Unix seconds). True once origin has it. */
export async function publish(
  git: Git,
  o: { login: string; session: string; payload: string; at: number },
): Promise<boolean> {
  const tree = await git(["mktree"]);
  if (!tree) return false;
  // Not git's configured identity: that would send an email address along.
  const who = { NAME: o.login, EMAIL: `${o.login}@users.noreply.github.com` };
  const env = Object.fromEntries(
    ["AUTHOR", "COMMITTER"].flatMap((r) => [
      [`GIT_${r}_NAME`, who.NAME],
      [`GIT_${r}_EMAIL`, who.EMAIL],
      [`GIT_${r}_DATE`, `${o.at} +0000`],
    ]),
  );
  const commit = await git(["-c", "i18n.commitEncoding=UTF-8", "commit-tree", tree], {
    input: o.payload,
    env,
  });
  if (!commit) return false;
  const ref = `${REQUEST_REF}/${o.login}/${o.session}`;
  return (await push(git, [`+${commit}:${ref}`])) !== undefined;
}

// --- what this session did, in the clone's git folder ---

export interface SessionState {
  /** When its request was shared (Unix seconds), and exactly what was. */
  at?: number;
  payload?: string;
}

/** Whether this is the session's first request. Leaves a file that says it was. */
export async function firstRequest(git: Git, cwd: string, session: string, now: number) {
  const dir = await ownFolder(git, cwd);
  if (!dir) return false;
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(join(dir, session), "{}", { flag: "wx" });
  } catch {
    return false;
  }
  await cleanUp(git, dir, now);
  return true;
}

/** What earlier sessions left: their files after a week, and the refs of a look at origin that was killed. */
async function cleanUp(git: Git, dir: string, now: number) {
  const running = new Set<string>();
  for (const f of await readdir(dir)) {
    const age = now - ((await stat(join(dir, f)).catch(() => undefined))?.mtimeMs ?? now);
    const scratch = f.endsWith(".scratch");
    if (age > (scratch ? ABANDONED_MS : STATE_DAYS * DAY_S * 1000))
      await rm(join(dir, f), { recursive: true, force: true }).catch(() => {});
    else if (scratch) running.add(f.slice(0, -".scratch".length));
  }
  const left = lines(await git(["for-each-ref", "--format=%(refname)", OWN_REFS])).map(
    (ref) => ref.split("/")[2] ?? "",
  );
  // Only the background look can be cut off without anyone noticing, and it always has a scratch folder.
  for (const as of new Set(left))
    if (as.endsWith(WATCH) && !running.has(as)) await dropRefs(git, `${OWN_REFS}/${as}`);
}
/** Ends the name of what belongs to a session's background look. */
export const WATCH = "-watch";

export async function readState(
  git: Git,
  cwd: string,
  session: string,
): Promise<SessionState | undefined> {
  const dir = await ownFolder(git, cwd);
  try {
    const s: unknown = dir && JSON.parse(await readFile(join(dir, session), "utf8"));
    return typeof s === "object" && s !== null ? s : undefined;
  } catch {
    return undefined;
  }
}

export async function writeState(git: Git, cwd: string, session: string, state: SessionState) {
  const dir = await ownFolder(git, cwd);
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, session), JSON.stringify(state));
}

/** Whether the session may look at origin again. */
export async function isTime(git: Git, cwd: string, session: string, now: number) {
  const dir = await ownFolder(git, cwd);
  if (!dir) return false;
  const next = await readFile(join(dir, `${session}.next`), "utf8").catch(() => "0");
  return now >= Number(next);
}
export async function lookAgainAt(git: Git, cwd: string, session: string, at: number) {
  const dir = await ownFolder(git, cwd);
  if (dir) await writeFile(join(dir, `${session}.next`), String(at));
}

/**
 * True the first time only, for each session and `what`, also when two hooks
 * ask at once. Never true if `unless` was the case in the last `withinMs`.
 */
export async function firstTime(
  git: Git,
  cwd: string,
  session: string,
  what: string,
  unless: { what: string; withinMs: number },
) {
  const dir = await ownFolder(git, cwd);
  if (!dir) return false;
  const file = (w: string) =>
    join(dir, `${session}.told-${createHash("sha256").update(w).digest("hex").slice(0, 16)}`);
  const other = await stat(file(unless.what)).catch(() => undefined);
  if (other && Date.now() - other.mtimeMs < unless.withinMs) return false;
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(file(what), "", { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}
