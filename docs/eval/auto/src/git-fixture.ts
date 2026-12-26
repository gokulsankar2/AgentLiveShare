/** Test helper: a local bare remote with `main` and `staging`, and clones that commit and push as a given author. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Guard } from "./reset.ts";

export const openGuard: Guard = {
  checkTestRepo: (s) => ({ ok: true, slug: s }),
  checkClone: () => ({ ok: true }),
};

export function gitFixture(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "als-landing-"));
  const bare = join(dir, "remote.git");
  let tick = 0;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      // Each commit a second apart, so "newest" doesn't depend on how fast the test runs.
      env: { ...process.env, GIT_COMMITTER_DATE: `${1_700_000_000 + ++tick} +0000` },
    }).trim();

  const clone = (author: string, path = join(dir, author)) => {
    mkdirSync(dirname(path), { recursive: true });
    git(dir, "clone", "-q", bare, path);
    git(path, "config", "user.name", author);
    git(path, "config", "user.email", `${author}@users.noreply.github.com`);
    return path;
  };
  const commit = (repo: string, changes: Record<string, string>, message = "change") => {
    for (const [name, text] of Object.entries(changes)) {
      mkdirSync(dirname(join(repo, name)), { recursive: true });
      writeFileSync(join(repo, name), text);
    }
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "--allow-empty", "-m", message);
    return git(repo, "rev-parse", "HEAD");
  };
  /** A new branch off origin/staging with one commit, pushed. */
  const push = (
    repo: string,
    branch: string,
    changes: Record<string, string>,
    message?: string,
  ) => {
    git(repo, "fetch", "-q", "origin");
    git(repo, "checkout", "-q", "-B", branch, "origin/staging");
    const sha = commit(repo, changes, message);
    git(repo, "push", "-q", "origin", branch);
    return sha;
  };

  git(dir, "init", "-q", "--bare", "-b", "main", bare);
  const seed = clone("seed");
  git(seed, "checkout", "-q", "-B", "main");
  commit(seed, files, "baseline");
  git(seed, "push", "-q", "origin", "main", "main:staging");

  return {
    dir,
    bare,
    git,
    clone,
    commit,
    push,
    stagingSha: () => git(bare, "rev-parse", "refs/heads/staging"),
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}
