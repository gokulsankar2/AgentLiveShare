import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HEADSTART_MARKER } from "@als/core";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { headstartCommand } from "./headstart.js";
import type { HookIo } from "./hooks.js";

// docs/ARCHITECTURE.md §2.6, against real git and a local bare remote.

export const AWS = "AKIAIOSFODNN7EXAMPLE";
export const ASK = "Add task search to the header of every page";
export const S1 = "0badc0de-0000-4000-8000-000000000001";
export const S2 = "0badc0df-0000-4000-8000-000000000002";

export let root: string;
export let origin: string;
export const git = (cwd: string, args: string[], env = {}, input = "") =>
  execFileSync("git", args, {
    cwd,
    input,
    encoding: "utf8",
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
export const requests = (at = origin) =>
  git(at, ["for-each-ref", "--format=%(refname:lstrip=3)", "refs/live"])
    .split("\n")
    .filter(Boolean);
/** Everything origin holds, reachable or not. */
export const objects = (at = origin) => git(at, ["cat-file", "--batch-all-objects", "--batch"]);

export async function clone(name: string) {
  const dir = join(root, name);
  git(root, ["clone", "-q", origin, dir]);
  git(dir, ["config", "user.name", `${name} Real-Name`]);
  git(dir, ["config", "user.email", `${name}@secret-address.example`]);
  return dir;
}
export async function run(dir: string, args: string[], over: Partial<HookIo> = {}) {
  let out = "";
  let err = "";
  const code = await headstartCommand(args, {
    stdout: (s) => {
      out += s;
    },
    stderr: (s) => {
      err += s;
    },
    env: { CLAUDE_PROJECT_DIR: dir },
    exec: () => undefined,
    stdin: async () => undefined,
    ...over,
  });
  return { code, out, err };
}
export const on = (dir: string, login: string) =>
  run(dir, ["on", "--login", login, "--repo-root", dir, "--script", import.meta.filename]);
export async function ask(
  dir: string,
  prompt: string,
  session = S1,
  input: object = {},
  env = {},
  flags: string[] = [],
  clock = Date.now,
) {
  const r = await run(dir, [HEADSTART_MARKER, ...flags], {
    clock,
    env: { CLAUDE_PROJECT_DIR: dir, ...env },
    stdin: async () =>
      JSON.stringify({
        session_id: session,
        cwd: dir,
        hook_event_name: "UserPromptSubmit",
        prompt,
        ...input,
      }),
  });
  expect(r.code).toBe(0);
  const o = r.out ? JSON.parse(r.out) : {};
  return { said: o.systemMessage, told: o.hookSpecificOutput?.additionalContext, raw: o };
}
/** What anyone with push access could write, without our code. */
export function pushRaw(
  dir: string,
  ref: string,
  message: string,
  at = Math.floor(Date.now() / 1000),
) {
  const date = { GIT_AUTHOR_DATE: `${at} +0000`, GIT_COMMITTER_DATE: `${at} +0000` };
  const sha = git(dir, ["commit-tree", git(dir, ["mktree"])], date, message);
  git(dir, ["push", "-q", "origin", `+${sha}:refs/live/requests/${ref}`]);
}
export const payload = (login: string, request: string) => JSON.stringify({ v: 1, login, request });

/** A bare origin with one commit on main, before each test of the file that calls this. */
export function useOrigin() {
  beforeEach(async () => {
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_SYSTEM", "/dev/null");
    root = await realpath(await mkdtemp(join(tmpdir(), "als-headstart-")));
    // Where git looks for the user's ignore and attributes files, also without a global config.
    vi.stubEnv("XDG_CONFIG_HOME", root);
    origin = join(root, "origin.git");
    git(root, ["init", "-q", "--bare", "-b", "main", origin]);
    const seed = await clone("seed");
    await writeFile(join(seed, "a.txt"), "a\n");
    await writeFile(join(seed, ".gitignore"), ".claude/settings.local.json\n");
    git(seed, ["add", "-A"]);
    git(seed, ["commit", "-qm", "first"]);
    git(seed, ["push", "-q", "origin", "HEAD:main"]);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });
}

/** Commit `files` on a new branch from origin/`base` (or go on with the current one) and push it. */
export async function work(
  dir: string,
  branch: string,
  files: Record<string, string>,
  base = "main",
) {
  if (git(dir, ["branch", "--show-current"]) !== branch) {
    git(dir, ["fetch", "-q"]);
    git(dir, ["checkout", "-q", "--no-track", "-b", branch, `origin/${base}`]);
  }
  for (const [f, text] of Object.entries(files)) await writeFile(join(dir, f), text);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", `work on ${branch}`]);
  git(dir, ["push", "-q", "-u", "origin", branch]);
}
/** What was pushed as `branch` lands on main, as a merge commit. */
export function land(branch: string) {
  const seed = join(root, "seed");
  git(seed, ["fetch", "-q"]);
  git(seed, ["checkout", "-q", "-B", "main", "origin/main"]);
  git(seed, ["merge", "-q", "--no-ff", "-m", `Merge ${branch}`, `origin/${branch}`]);
  git(seed, ["push", "-q", "origin", "main"]);
}
/** Two developers with Head Start on. */
export async function pair() {
  const [gokul, joe] = [await clone("gokul"), await clone("joe")];
  await on(gokul, "gokul");
  await on(joe, "joe");
  return { gokul, joe };
}
