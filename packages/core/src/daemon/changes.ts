import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { GitRunner } from "./checkout.js";

// What git says changed in a checkout — docs/ARCHITECTURE.md §2.2, "Files
// changed through Bash". This only reports; which of it a session is credited
// with is decided by the SessionTracker from its Bash calls' time windows.
// No path from the repo is ever passed back to git or a shell.

/**
 * More listed paths than this is a generated tree, not an edit: none is
 * reported. Also the most one read credits.
 */
export const MAX_CHANGED_PATHS = 500;
/** More filters than this in git's config: the uncommitted read is skipped. */
const MAX_FILTERS = 20;
/** A setting of our own, so that listing the filters never matches nothing. */
const FILTER_PROBE = "filter.als-probe.required";
/** How far back in HEAD's reflog to look. */
export const REFLOG_ENTRIES = 100;

export interface ChangedFile {
  /** Relative to the checkout's top level, "/" separators. */
  path: string;
  /** mtime (ms); for a deleted path, that of the nearest directory still there. */
  at: number | undefined;
  deleted: boolean;
}

/** A commit this checkout's HEAD reflog says was made here (not merged or picked). */
export interface CommitRef {
  sha: string;
  at: number;
}

export interface RepoChanges {
  /**
   * Every uncommitted path. Undefined when that can't be told: git failed,
   * too many paths, or a merge/rebase/cherry-pick/revert is in progress.
   */
  files: ChangedFile[] | undefined;
  commits: (CommitRef & { files: ChangedFile[] })[];
}

export type ChangeReader = (
  root: string,
  wanted: (commit: CommitRef) => boolean,
  /** Whether a file time could be credited: only those count towards the cap. */
  covered: (at: number) => boolean,
) => Promise<RepoChanges>;

const COMMIT_ACTIONS: ReadonlySet<string> = new Set([
  "commit",
  "commit (initial)",
  "commit (amend)",
]);
/**
 * While one of these exists, the index holds somebody else's files, or is being
 * rewritten: a fast-forward or switch writes the files before the index.
 */
const IN_PROGRESS = [
  "index.lock",
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "SQUASH_MSG",
  "rebase-merge",
  "rebase-apply",
];
const REFLOG_LINE = /^([0-9a-f]{40,64})\tHEAD@\{(\d+)\}\t(.*)$/;

/**
 * A name from the repo that may go on a card: a file, inside the checkout,
 * without control characters or "\" (which card paths treat as a separator).
 */
function usable(path: string): boolean {
  return (
    path !== "" &&
    !/[\p{Cc}\\]/u.test(path) &&
    !path.startsWith("/") &&
    !path.endsWith("/") && // a nested repository or worktree
    !path.split("/").includes("..")
  );
}

/**
 * `status --porcelain=v2 -z --branch`: no entry starts with whitespace, so a
 * runner that trims can't damage one (v1's " M path" would lose its space),
 * and the branch headers mean a clean tree still prints something.
 * Unmerged ("u") entries are the other side's work and aren't listed.
 */
function parseStatus(out: string): { path: string; code: string }[] | undefined {
  const entries: { path: string; code: string }[] = [];
  let listed = 0;
  for (const field of out.split("\0")) {
    if (field.startsWith("? ")) {
      listed++;
      entries.push({ path: field.slice(2), code: "?" });
    } else if (field.startsWith("1 ")) {
      // 1 XY sub mH mI mW hH hI path
      const parts = field.split(" ");
      listed++;
      entries.push({ path: parts.slice(8).join(" "), code: parts[1] ?? "" });
    }
    if (listed > MAX_CHANGED_PATHS) return undefined;
  }
  return entries.filter((e) => usable(e.path));
}

const statOf = (path: string) => lstat(path).catch(() => undefined);

async function changedFile(root: string, path: string, removed: boolean): Promise<ChangedFile> {
  const stat = await statOf(join(root, path));
  if (stat) return { path, at: Math.floor(stat.mtimeMs), deleted: false };
  if (!removed) return { path, at: undefined, deleted: false };
  // Removing a file touches its directory; git may remove emptied ones too.
  let dir = dirname(path);
  let parent = await statOf(join(root, dir));
  while (!parent && dir !== ".") {
    dir = dirname(dir);
    parent = await statOf(join(root, dir));
  }
  return { path, at: parent && Math.floor(parent.mtimeMs), deleted: true };
}

/**
 * `-c` flags that turn off every clean and process filter git's config names:
 * `status` would run them to compare a touched file, and our other git calls run
 * nothing from a repo's config. Undefined when that can't be done safely.
 */
function filtersOff(out: string): string[] | undefined {
  const names = new Set<string>();
  for (const key of out.split("\0")) {
    const end = key.lastIndexOf(".");
    // filter.<name>.<variable>; without a name it configures no filter.
    if (key === FILTER_PROBE || end < "filter.".length) continue;
    names.add(key.slice("filter.".length, end));
  }
  if (names.size > MAX_FILTERS || [...names].some((n) => /[=\p{Cc}]/u.test(n))) return undefined;
  return [...names].flatMap((n) =>
    ["clean=", "process=", "required=false"].flatMap((v) => ["-c", `filter.${n}.${v}`]),
  );
}

export function changeReader(git: GitRunner): ChangeReader {
  const run = (root: string, args: string[]) => git(["-c", "core.fsmonitor=false", ...args], root);

  const inProgress = async (root: string): Promise<boolean> => {
    const out = await run(root, [
      "rev-parse",
      "--path-format=absolute",
      ...IN_PROGRESS.flatMap((name) => ["--git-path", name]),
    ]);
    if (!out) return true; // can't tell: credit nothing
    const found = await Promise.all(out.split("\n").map((p) => statOf(p.trim())));
    return found.some(Boolean);
  };

  const uncommitted = async (root: string): Promise<ChangedFile[] | undefined> => {
    if (await inProgress(root)) return undefined;
    // The runners can't tell "no match" (exit 1) from a failure: the probe,
    // set here, is always a match.
    const config = await run(root, [
      "-c",
      `${FILTER_PROBE}=false`,
      "config",
      "-z",
      "--name-only",
      "--get-regexp",
      "^filter\\.",
    ]);
    const off = config ? filtersOff(config) : undefined;
    if (!off) return undefined;
    const out = await run(root, [
      ...off,
      "--no-optional-locks",
      "status",
      "--porcelain=v2",
      "--branch",
      "-z",
      "-uall",
      "--no-renames",
      "--ignore-submodules=all",
    ]);
    const entries = out ? parseStatus(out) : undefined;
    if (!entries) return undefined;
    const files = await Promise.all(
      entries.map((e) => changedFile(root, e.path, e.code.includes("D"))),
    );
    // A merge may have started while git was listing.
    return (await inProgress(root)) ? undefined : files;
  };

  const committed = async (
    root: string,
    wanted: (commit: CommitRef) => boolean,
    covered: (at: number) => boolean,
    found: number,
  ): Promise<RepoChanges["commits"]> => {
    const log = await run(root, [
      "log",
      "-g",
      "--no-show-signature",
      "--date=unix",
      "-n",
      String(REFLOG_ENTRIES),
      "--format=%H%x09%gd%x09%gs",
      "HEAD",
      "--",
    ]);
    const commits: RepoChanges["commits"] = [];
    let creditable = found;
    for (const line of (log ?? "").split("\n")) {
      if (creditable >= MAX_CHANGED_PATHS) break; // newest first
      const [, sha, seconds, subject] = REFLOG_LINE.exec(line) ?? [];
      if (!sha || !seconds || subject === undefined) continue;
      if (!COMMIT_ACTIONS.has(subject.split(": ", 1)[0] ?? "")) continue;
      const commit = { sha, at: Number(seconds) * 1000 };
      if (!wanted(commit)) continue;
      // --name-status: the output starts with a letter, never with the name
      // itself, so trimming can't shorten a name.
      const out = await run(root, [
        "diff-tree",
        "-r",
        "--name-status",
        "-z",
        "--no-commit-id",
        "--no-renames",
        "--ignore-submodules=all",
        "--root",
        sha,
      ]);
      if (out === undefined) continue;
      // status NUL path NUL …
      const fields = out.split("\0");
      const listed: string[] = [];
      for (let i = 1; i < fields.length; i += 2) listed.push(fields[i] as string);
      // The commit's own time proves nothing about who wrote what is in it:
      // each file's time does.
      const files =
        listed.length > MAX_CHANGED_PATHS
          ? []
          : // One gone since the commit, however it changed there, has its directory's time.
            await Promise.all(listed.filter(usable).map((p) => changedFile(root, p, true)));
      creditable += files.filter((f) => f.at !== undefined && covered(f.at)).length;
      commits.push({ ...commit, files });
    }
    return commits;
  };

  return async (root, wanted, covered) => {
    const files = await uncommitted(root);
    const found = files?.filter((f) => f.at !== undefined && covered(f.at)).length ?? 0;
    return { files, commits: await committed(root, wanted, covered, found) };
  };
}
