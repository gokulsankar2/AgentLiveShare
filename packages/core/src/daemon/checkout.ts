import { realpath } from "node:fs/promises";
import { normalizePath, samePath, withoutSuffix } from "../paths.js";
import { SYNC_BRANCH } from "../sync/github.js";
import { changeReader } from "./changes.js";
import type { Checkout } from "./session.js";

// Which git checkout a session ran in — docs/ARCHITECTURE.md §1.3 ("git
// worktrees and different clone locations resolve to the same team"). A
// session in a worktree must publish paths relative to ITS root and ITS HEAD,
// or a teammate's check on `src/a.ts` never matches `.claude/worktrees/x/src/a.ts`.

/** Runs git (with the caller's safety flags) in `cwd`; trimmed stdout, or undefined on failure. */
export type GitRunner = (args: string[], cwd: string) => Promise<string | undefined>;

const SHA = /^[0-9a-f]{7,40}$/;

/** A successful push of this clone, from a remote-tracking branch's reflog. */
export interface RemotePush {
  /** Branch name on `origin`. */
  branch: string;
  /** Full sha the push moved it to. */
  head: string;
  /** When git recorded it (ms; reflogs keep whole seconds). */
  at: number;
}

const PUSH_ENTRY = /^([0-9a-f]{40,64})\trefs\/remotes\/origin\/(.+)@\{(\d+)\}$/;

/**
 * Resolvers for the daemon's `checkout` and `checkoutRoots` options. A cwd
 * counts as this repo when its git common dir is the repo's (worktrees share
 * it). The root is derived from the cwd, so it keeps the cwd's own spelling
 * (macOS `/var` vs `/private/var`) and paths in the transcript stay relative
 * to it. On Windows the cwd has "\" and git prints "/": the root is returned
 * normalized.
 */
export function gitCheckouts(git: GitRunner, repoRoot: string) {
  const commonDir = (cwd: string) =>
    git(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd);
  let repoCommon: Promise<string | undefined> | undefined;
  return {
    changes: changeReader(git),
    checkout: async (cwd: string): Promise<Checkout | undefined> => {
      repoCommon ??= commonDir(repoRoot);
      const [common, mine, prefix, head] = await Promise.all([
        repoCommon,
        commonDir(cwd),
        git(["rev-parse", "--show-prefix"], cwd),
        git(["rev-parse", "--short", "HEAD"], cwd),
      ]);
      if (!common || !mine || prefix === undefined) return undefined;
      // A worktree's common dir comes from its `.git` file, so on Windows its
      // drive letter or separators can differ from the main checkout's.
      if (mine !== common && !samePath(mine, common)) return undefined;
      const root = prefix ? withoutSuffix(cwd, prefix) : normalizePath(cwd);
      if (root === undefined) return undefined;
      const real = await realpath(root).catch(() => undefined);
      return { root, head: head && SHA.test(head) ? head : undefined, ...(real ? { real } : {}) };
    },
    /**
     * The pushes git recorded in the reflogs of origin's branches: it writes
     * `update by push` after an accepted push and nothing after a rejected one.
     * Our own sync branch is left out.
     */
    pushes: async (cwd: string): Promise<RemotePush[]> => {
      const out = await git(
        [
          "log",
          "-g",
          "--no-show-signature",
          "--date=unix",
          "--grep-reflog=^update by push$",
          "--format=%H%x09%gD",
          "--glob=refs/remotes/origin/*",
        ],
        cwd,
      );
      return (out ?? "").split("\n").flatMap((l) => {
        const [, head, branch, at] = PUSH_ENTRY.exec(l.trim()) ?? [];
        if (!head || !branch || !at || branch === SYNC_BRANCH) return [];
        return [{ head, branch, at: Number(at) * 1000 }];
      });
    },
    /** This repo's worktrees (`git worktree list --porcelain`). */
    checkoutRoots: async (): Promise<string[]> => {
      const out = await git(["worktree", "list", "--porcelain"], repoRoot);
      return (out ?? "")
        .split("\n")
        .filter((l) => l.startsWith("worktree "))
        .map((l) => l.slice("worktree ".length));
    },
  };
}
