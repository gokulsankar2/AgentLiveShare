#!/usr/bin/env node
// start-run.mjs: gets one person from "just finished the last run" to "recorder running, prompt on the
// clipboard, ready to paste". Dependency-free (Node >= 22). Both people run it, each with their own role.
// It does what docs/eval/scenario1-runbook.md §0 to §2 describe, and checks each step.
//
//   Gokul:  node docs/eval/start-run.mjs --role first  --arm als
//   Joe:    node docs/eval/start-run.mjs --role second --arm als
//
// The attempt label is the next unused one (r6 after r5), worked out from the shared eval-data branch, so
// neither of you types it or has to agree on it; --attempt <label> overrides it.
//
// Start it on both machines at about the same time. The two scripts take turns through a few small
// signal files on the `eval-data` branch, so neither goes ahead of the other:
//
//   first : prep checks -> remote reset (archive, reset staging+main, delete feature branches; refuses
//           until the last run has been graded, so the grade isn't lost)
//   second: prep checks -> waits for the remote reset
//   both  : local reset -> you reload the VS Code window (the one step it can't do) ->
//   first : once both have reloaded, deletes agent-sync and checks it stayed gone
//   both  : preflight -> prompt copied to the clipboard -> recorder starts in this window.
//   then  : the SECOND person sends first; the first person's recorder prints GO once the second agent has
//           started working, and the first person sends then.
//
// The destructive steps (force-push staging and main, delete branches, `git reset --hard`) are what the
// runbook already has you type; they are listed up front and need a typed "yes" unless you pass --yes.
// --dry-run reads and checks everything but changes nothing. --rehearsal is for testing the script
// against scratch repos.

import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import {
  DEFAULT_DATA_REMOTE,
  ensureDataClone,
  findAlsLog,
  git,
  main as recordMain,
  preflight,
  publish,
  pullData,
  readPriorRuns,
  vscodeLogRoots,
} from "./record-run.mjs";

const exec = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const ALS_REPO_ROOT = resolve(HERE, "..", "..");
const IS_WIN = process.platform === "win32";
const ALLOWED_LOCAL = new Set(["main", "staging", "agent-sync"]);
const KEEP_REMOTE = new Set(["main", "staging", "agent-sync", "dev-setup"]); // agent-sync is cleared later, after both reload; same list as the preflight
const ROLE_DEFAULTS = {
  first: { person: "gokulsankar2", repo: join(homedir(), "Desktop", "Projects", "tasklane") },
  second: { person: "vsankarv", repo: join(homedir(), "als-collab", "tasklane") },
};

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested in start-run.test.mjs)
// ---------------------------------------------------------------------------

/** The three prompts, copied verbatim from the runbook's Prompts section. */
export function extractPrompts(markdown) {
  const grab = (heading) => {
    const i = markdown.indexOf(heading);
    if (i < 0) return null;
    const open = markdown.indexOf("```text\n", i);
    if (open < 0) return null;
    const close = markdown.indexOf("\n```", open + 8);
    return close < 0 ? null : markdown.slice(open + 8, close);
  };
  return { first: grab("### Gokul's prompt"), second: grab("### Joe's prompt"), followUp: grab("### Joe's follow-up") };
}

/** Newest run in the data repo by the recorder's start time, optionally skipping the run being set up. */
export function latestRunId(runs, exclude) {
  return runs
    .filter((r) => r.runId !== exclude && Number.isFinite(Date.parse(r.startedAt)))
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0]?.runId;
}

/** What to do about the last run's result before `staging` is reset. */
export function decideArchive({ stagingSha, baseline, archiveSha }) {
  if (stagingSha === baseline) return "none-needed";
  if (!archiveSha) return "archive";
  return archiveSha === stagingSha ? "already-archived" : "conflict";
}

/** Whether the Claude settings match the arm: ALS hooks installed for als, none for control. */
export function hooksNeed(count, arm) {
  if (arm === "als") return count > 0 ? "ok" : "install";
  return count === 0 ? "ok" : "uninstall";
}

/**
 * The first person's recorder grades the finished staging; a reset before that loses the grade. Only applies when the
 * archive name was inferred from the last recorded run (an explicit --archive-as means you know what you're saving).
 */
export function ungradedBlock({ decision, inferred, hasGrade, allowUngraded }) {
  return decision === "archive" && inferred && !hasGrade && !allowUngraded;
}

/** The next unused attempt label (r1 if there are none), so neither person has to type it or agree on it. */
export function nextAttempt(runIds) {
  const nums = runIds.map((id) => /-r(\d+)$/.exec(id)?.[1]).filter(Boolean).map(Number);
  return `r${(nums.length ? Math.max(...nums) : 0) + 1}`;
}

/**
 * When VS Code's ALS Output log last said "syncing ..." (the daemon starting up). The log's times are UTC with no
 * date, so take the latest moment with that time of day that isn't in the future.
 */
export function lastSyncingAt(text, now = Date.now()) {
  let last = null;
  for (const m of text.matchAll(/^\[(\d\d):(\d\d):(\d\d)\] syncing /gm)) last = m;
  if (!last) return null;
  const d = new Date(now);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), Number(last[1]), Number(last[2]), Number(last[3]));
  if (t > now + 60_000) t -= 86_400_000;
  return t;
}

export const mcpHasAls = (out) => /^als:/m.test(out);

export function nodeVersionOk(v) {
  const [major, minor] = v.split(".").map(Number);
  return major > 22 || (major === 22 && minor >= 12);
}

export const branchesToDelete = (all) => all.filter((b) => !ALLOWED_LOCAL.has(b));

// ---------------------------------------------------------------------------
// Shell helpers
// ---------------------------------------------------------------------------

async function sh(cmd, args, { cwd, input, shell = false } = {}) {
  return new Promise((ok) => {
    const child = execFile(cmd, args, { cwd, shell, maxBuffer: 64 * 1024 * 1024, timeout: 600_000 }, (err, stdout, stderr) =>
      ok({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, out: `${stdout ?? ""}${stderr ?? ""}` }),
    );
    if (input !== undefined) child.stdin.end(input);
  });
}
const npm = (args, cwd) => sh(IS_WIN ? "npm.cmd" : "npm", args, { cwd, shell: IS_WIN });
const claude = (args, cwd) => sh("claude", args, { cwd, shell: IS_WIN });
const lines = (s) => s.split("\n").map((l) => l.trim()).filter(Boolean);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const stamp = () => new Date().toLocaleTimeString("en-GB");
const log = (m) => console.log(`[${stamp()}] ${m}`);
const ok = (m) => log(`  OK    ${m}`);
const warn = (m) => log(`  WARN  ${m}`);
const info = (m) => log(`  ...   ${m}`);

class Stop extends Error {}
const fail = (m) => {
  throw new Stop(m);
};

async function ask(question) {
  if (!process.stdin.isTTY) fail("this step needs you to answer at the keyboard, but there is no terminal here");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

async function copyToClipboard(text) {
  const cmd = process.platform === "darwin" ? ["pbcopy", []] : IS_WIN ? ["clip", []] : ["xclip", ["-selection", "clipboard"]];
  const r = await sh(cmd[0], cmd[1], { input: text, shell: IS_WIN });
  return r.code === 0;
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

async function prepChecks({ ctx }) {
  log("1. Prep checks");
  if (!nodeVersionOk(process.versions.node)) fail(`Node ${process.versions.node} is too old; Node 22.12 or newer is needed.`);
  ok(`Node ${process.versions.node}`);

  const gh = await sh("gh", ["auth", "status"], { shell: IS_WIN });
  if (gh.code !== 0) fail("`gh auth status` failed. Sign in with `gh auth login`, then run this again.");
  ok("gh is signed in");

  if (!existsSync(join(ctx.repo, ".git"))) fail(`${ctx.repo} is not a git clone (use --repo-path).`);
  ok(`tasklane clone: ${ctx.repo}`);

  await git(ALS_REPO_ROOT, ["fetch", "-q", "origin", "main"], { auth: true }).catch(() => {});
  const behind = Number((await git(ALS_REPO_ROOT, ["rev-list", "--count", "HEAD..origin/main"]).catch(() => "0")).trim());
  if (behind > 0) {
    const branch = (await git(ALS_REPO_ROOT, ["symbolic-ref", "--short", "-q", "HEAD"]).catch(() => "")).trim();
    const clean = !(await git(ALS_REPO_ROOT, ["status", "--porcelain", "--untracked-files=no"]).catch(() => "x")).trim();
    if (ctx.dryRun) warn(`AgentLiveShare is ${behind} commit(s) behind main (dry run: not pulling).`);
    else if (branch === "main" && clean) {
      await git(ALS_REPO_ROOT, ["pull", "--ff-only", "-q", "origin", "main"], { auth: true });
      fail(`AgentLiveShare was ${behind} commit(s) behind main, so I updated it. Run the same command again to start with the new version (the other person should have the same one).`);
    } else {
      fail(`this AgentLiveShare clone is ${behind} commit(s) behind main and I can't update it myself (${branch ? `it is on branch ${branch}` : "detached HEAD"}${clean ? "" : ", with uncommitted changes"}). Run \`git checkout main && git pull\` in ${ALS_REPO_ROOT}, then run this again.`);
    }
  } else ok("AgentLiveShare is up to date with main");

  await alsState({ ctx });
  await versionInfo({ ctx });

  if (process.platform === "darwin") {
    spawn("caffeinate", ["-dimsu", "-w", String(process.pid)], { stdio: "ignore", detached: true }).unref();
    ok("keeping this Mac awake while the script and recorder run");
  } else {
    warn("keep this computer awake yourself (Windows: Settings > Power > never sleep while plugged in). A sleeping laptop stops recording.");
  }
  warn("set the session's model to Sonnet 5.5, effort medium and auto mode. The recorder checks the model and effort afterwards but this script cannot set them.");
}

async function extensionDir() {
  const base = join(homedir(), ".vscode", "extensions");
  try {
    const names = (await readdir(base)).filter((n) => n.startsWith("agent-live-share.agent-live-share-")).sort();
    return names.length ? join(base, names[names.length - 1]) : null;
  } catch {
    return null;
  }
}

async function alsState({ ctx }) {
  const settings = join(ctx.repo, ".claude", "settings.local.json");
  let count = 0;
  try {
    count = (await readFile(settings, "utf8")).split("--als-hook").length - 1;
  } catch {
    /* no file means no hooks */
  }
  const mcp = mcpHasAls((await claude(["mcp", "list"], ctx.repo)).out);
  const ext = await extensionDir();
  const need = hooksNeed(count, ctx.arm);
  const wantMcp = ctx.arm === "als";

  if (need === "ok" && mcp === wantMcp) {
    ok(ctx.arm === "als" ? `ALS is on: ${count} hook entries, MCP server registered` : "ALS is off: no hooks, no MCP server");
    return;
  }
  if (ctx.dryRun) {
    warn(`ALS would be changed for the ${ctx.arm} arm (hooks: ${count}, MCP registered: ${mcp}). Dry run: not changing it.`);
    return;
  }
  if (!ext) fail("the Agent Live Share VS Code extension is not installed (looked in ~/.vscode/extensions), so hooks and MCP can't be switched here.");
  const als = join(ext, "dist", "als.js");
  const mcpJs = join(ext, "dist", "mcp.js");
  if (ctx.arm === "als") {
    info("switching ALS on: installing hooks and the MCP server");
    const h = await sh(process.execPath, [als, "hooks", "install", "--repo", "gokulsankar2/tasklane", "--repo-root", ctx.repo, "--script", als]);
    if (h.code !== 0) fail(`hooks install failed: ${h.out.slice(-300)}`);
    await claude(["mcp", "remove", "als", "--scope", "local"], ctx.repo);
    const m = await claude(["mcp", "add", "als", "--scope", "local", "--", "node", mcpJs, "--repo", "gokulsankar2/tasklane"], ctx.repo);
    if (m.code !== 0) fail(`mcp add failed: ${m.out.slice(-300)}`);
  } else {
    info("switching ALS off: removing hooks and the MCP server");
    const h = await sh(process.execPath, [als, "hooks", "uninstall"], { cwd: ctx.repo });
    if (h.code !== 0) fail(`hooks uninstall failed: ${h.out.slice(-300)}`);
    await claude(["mcp", "remove", "als", "--scope", "local"], ctx.repo);
  }
  let after = 0;
  try {
    after = (await readFile(settings, "utf8")).split("--als-hook").length - 1;
  } catch {
    /* none */
  }
  const mcpAfter = mcpHasAls((await claude(["mcp", "list"], ctx.repo)).out);
  if (hooksNeed(after, ctx.arm) !== "ok" || mcpAfter !== wantMcp) fail(`ALS settings still don't match the ${ctx.arm} arm (hooks: ${after}, MCP registered: ${mcpAfter}).`);
  ok(ctx.arm === "als" ? "ALS is on" : "ALS is off");
}

async function versionInfo({ ctx }) {
  const prior = (await readPriorRuns(ctx.dataDir, ctx.runId, 1))
    .filter((p) => p.person === ctx.person && p.claudeVersions?.length === 1)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
  const bases = [join(homedir(), "Library", "Application Support", "Claude", "claude-code"), join(process.env.APPDATA ?? "", "Claude", "claude-code")];
  const bundled = [];
  for (const b of bases) {
    try {
      bundled.push(...(await readdir(b)).filter((n) => /^\d+\.\d+\.\d+$/.test(n)));
    } catch {
      /* not there */
    }
  }
  const cli = (await sh("claude", ["--version"], { shell: IS_WIN })).out.trim().split(" ")[0];
  if (!prior) {
    info(`no earlier recorded run for ${ctx.person}; this run sets your Claude Code version. Desktop app bundles: ${bundled.join(", ") || "unknown"}; CLI: ${cli || "unknown"}.`);
    return;
  }
  const v = prior.claudeVersions[0];
  if (bundled.length && !bundled.includes(v) && cli !== v) {
    warn(`your last run (${prior.runId}) used Claude Code ${v}, but this machine now has the desktop app at ${bundled.join(", ")} and the CLI at ${cli}. Don't update between runs: a different version invalidates a control run. Check before you continue.`);
  } else {
    ok(`Claude Code ${v} (the version of your last run) is still installed; don't update it before the last run`);
  }
}

async function listRuns(dataDir) {
  const out = [];
  let ids = [];
  try {
    ids = await readdir(join(dataDir, "runs"));
  } catch {
    return out;
  }
  for (const runId of ids) {
    for (const role of ["first", "second"]) {
      try {
        const who = JSON.parse(await readFile(join(dataDir, "runs", runId, role, "who.json"), "utf8"));
        out.push({ runId, startedAt: who.recorderStartedAt });
        break;
      } catch {
        /* try the other role */
      }
    }
  }
  return out;
}

async function remoteRefs(repo) {
  const text = await git(repo, ["ls-remote", "origin", "refs/heads/*", "refs/tags/*", "refs/archive/*"]);
  const map = new Map();
  for (const line of lines(text)) {
    const [sha, ref] = line.split(/\s+/);
    map.set(ref, sha);
  }
  return map;
}

async function baselineSha(repo) {
  await git(repo, ["fetch", "-q", "origin", "+refs/tags/v0-baseline:refs/tags/v0-baseline"]).catch(() => {});
  const sha = (await git(repo, ["rev-parse", "--verify", "-q", "v0-baseline^{commit}"]).catch(() => "")).trim();
  if (!sha) fail("the v0-baseline tag isn't on the tasklane remote.");
  return sha;
}

/** First person only: the remote half of the reset. */
async function remoteReset({ ctx }) {
  log("2. Reset the tasklane remote (staging, main, leftover branches)");
  await git(ctx.repo, ["fetch", "--prune", "-q", "origin"]);
  const baseline = await baselineSha(ctx.repo);
  const refs = await remoteRefs(ctx.repo);
  const staging = refs.get("refs/heads/staging");
  const main = refs.get("refs/heads/main");
  // Every remote branch except the ones the preflight allows (an agent may push a branch not named feature/*).
  const features = [...refs.keys()].filter((r) => r.startsWith("refs/heads/")).map((r) => r.slice("refs/heads/".length)).filter((b) => !KEEP_REMOTE.has(b));
  info(`baseline ${baseline.slice(0, 7)}; staging ${staging?.slice(0, 7)}; main ${main?.slice(0, 7)}; feature branches: ${features.join(", ") || "none"}`);

  const inferred = !ctx.archiveAs;
  const name = ctx.archiveAs ?? latestRunId(await listRuns(ctx.dataDir), ctx.runId);
  const archiveSha = name ? refs.get(`refs/archive/${name}/staging`) : undefined;
  const decision = decideArchive({ stagingSha: staging, baseline, archiveSha });
  if (decision === "conflict") fail(`refs/archive/${name}/staging already exists at ${archiveSha.slice(0, 7)} but staging is ${staging.slice(0, 7)}. Pass --archive-as <new name> to save the current state under a different name.`);
  if (decision === "archive" && !name) fail("staging holds a finished run but I can't tell which one. Pass --archive-as <name>, for example s1-als-r4.");
  const hasGrade = Boolean(name) && existsSync(join(ctx.dataDir, "runs", name, "first", "grade.json"));
  if (ungradedBlock({ decision, inferred, hasGrade, allowUngraded: ctx.allowUngraded })) {
    fail(`${name} has no grade yet, so resetting staging now would lose it. Wait until your recorder for ${name} prints "grade: N/11 checks passed" and exits, open the Reports page once, then run this again. (--allow-ungraded if that run was abandoned and has nothing to grade.)`);
  }

  if (decision === "archive") {
    info(`archiving the last run as refs/archive/${name}/...`);
    if (ctx.dryRun) info("dry run: not pushing the archive");
    else {
      const toSave = [["staging", staging], ...(main && main !== baseline ? [["main", main]] : []), ...features.map((f) => [f, refs.get(`refs/heads/${f}`)])];
      for (const [b, sha] of toSave) await git(ctx.repo, ["push", "-q", "origin", `${sha}:refs/archive/${name}/${b}`], { auth: true });
      const check = (await remoteRefs(ctx.repo)).get(`refs/archive/${name}/staging`);
      if (check !== staging) fail("the archive didn't save (ls-remote doesn't show it), so I'm not resetting staging.");
      ok(`archived as refs/archive/${name}/staging at ${staging.slice(0, 7)}`);
    }
  } else if (decision === "already-archived") {
    ok(`already archived as refs/archive/${name}/staging`);
  } else {
    ok("staging is already at the baseline; nothing to archive");
  }

  for (const [branch, sha] of [["staging", staging], ["main", main]]) {
    if (sha === baseline) continue;
    if (ctx.dryRun) info(`dry run: would force ${branch} to ${baseline.slice(0, 7)}`);
    else {
      await git(ctx.repo, ["push", "-f", "-q", "origin", `${baseline}:refs/heads/${branch}`], { auth: true });
      ok(`${branch} reset to the baseline`);
    }
  }
  for (const f of features) {
    if (ctx.dryRun) info(`dry run: would delete ${f}`);
    else {
      await git(ctx.repo, ["push", "-q", "origin", "--delete", f], { auth: true });
      ok(`deleted remote ${f}`);
    }
  }
  if (!ctx.dryRun) {
    const after = await remoteRefs(ctx.repo);
    if (after.get("refs/heads/staging") !== baseline || after.get("refs/heads/main") !== baseline) fail("after the reset the remote staging/main still aren't at the baseline.");
  }
}

/** Both people: reset this clone. */
async function localReset({ ctx }) {
  log("Reset this clone (staging, main, leftover branches, seed data)");
  await git(ctx.repo, ["fetch", "--prune", "-q", "origin"]);
  const baseline = await baselineSha(ctx.repo);
  const refs = await remoteRefs(ctx.repo);
  if (refs.get("refs/heads/staging") !== baseline || refs.get("refs/heads/main") !== baseline) {
    if (ctx.dryRun) warn("remote staging/main are not at the baseline yet (the first person's reset hasn't run). Dry run: continuing.");
    else fail("remote staging/main are not at the baseline, so there is nothing safe to reset to. Has the first person's reset finished?");
  }
  const all = lines(await git(ctx.repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]));
  const stray = branchesToDelete(all);
  if (ctx.dryRun) {
    info(`dry run: would reset staging and main, delete ${stray.join(", ") || "no branches"}, and reseed`);
    return;
  }
  await git(ctx.repo, ["checkout", "-f", "-q", "staging"]).catch(() => git(ctx.repo, ["checkout", "-f", "-q", "-B", "staging", "origin/staging"]));
  await git(ctx.repo, ["reset", "--hard", "-q", "origin/staging"]);
  await git(ctx.repo, ["branch", "-f", "main", "origin/main"]);
  for (const b of stray) await git(ctx.repo, ["branch", "-D", b]);
  const seed = await npm(["run", "seed"], ctx.repo);
  if (seed.code !== 0) fail(`npm run seed failed: ${seed.out.slice(-300)}`);
  const dirty = lines(await git(ctx.repo, ["status", "--porcelain"]));
  if (dirty.length) fail(`this clone still has changes after the reset: ${dirty.slice(0, 4).join("; ")}. Look at \`git status\`; \`git clean -fd\` removes untracked files.`);
  ok(`on staging at the baseline, main reset, ${stray.length ? `deleted ${stray.join(", ")}, ` : ""}seeded, clean`);
}

async function reloadWindow({ ctx }) {
  log("Reload VS Code (the one step this script can't do)");
  info("Close every Claude session in the tasklane folder.");
  if (ctx.arm === "control") info("CONTROL arm: in VS Code also run \"Agent Live Share: Pause Sync\" (ALS settings are already off).");
  info("In VS Code: Command Palette > \"Developer: Reload Window\", then check the 👥 status item is back (ALS arm).");
  if (ctx.arm === "als") info("If the status item says \"paused\" (left over from a control run), run \"Agent Live Share: Resume Sync\" before you reload.");
  if (ctx.dryRun || ctx.rehearsal) return;
  const shown = Date.now();
  for (let tries = 1; ; tries++) {
    const answer = await ask("Press Enter when the window has reloaded and no tasklane Claude sessions are open: ");
    if (ctx.arm !== "als" || answer.toLowerCase() === "skip") return;
    // The ALS extension logs "syncing <repo>" when its daemon starts, which a reload does.
    const path = await findAlsLog(vscodeLogRoots(), shown - 60_000);
    const at = path ? lastSyncingAt(await readFile(path, "utf8")) : null;
    if (at !== null && at >= shown - 5000) {
      ok("saw the ALS daemon restart in VS Code's log");
      return;
    }
    if (tries >= 3) fail("I can't see the ALS daemon restart in VS Code's Output log, so the reload may not have happened (or ALS sync is off or paused for this folder: the 👥 item should show in the status bar; if it says paused, run \"Agent Live Share: Resume Sync\"). Reload the window, then run this again.");
    warn("I didn't see the ALS daemon restart in VS Code's log. Reload the window (Command Palette > Developer: Reload Window) and press Enter again, or type skip to continue anyway.");
  }
}

// ---------------------------------------------------------------------------
// Coordination through the eval-data branch
// ---------------------------------------------------------------------------

function makeSignals(ctx) {
  const dir = join(ctx.dataDir, "signals", ctx.runId);
  const read = async (name) => {
    try {
      return JSON.parse(await readFile(join(dir, `${name}.json`), "utf8"));
    } catch {
      return null;
    }
  };
  return {
    read,
    async begin() {
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir, { recursive: true });
      ctx.token = `${Date.now()}`;
      await writeFile(join(dir, "begin.json"), JSON.stringify({ token: ctx.token, by: ctx.person, at: new Date().toISOString() }));
      await publish(ctx.dataDir, `setup: ${ctx.runId} begin (${ctx.person})`, true, log);
    },
    async send(name) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${name}.json`), JSON.stringify({ token: ctx.token, by: ctx.person, at: new Date().toISOString() }));
      await publish(ctx.dataDir, `setup: ${ctx.runId} ${name} (${ctx.person})`, true, log);
    },
    /** Waits for `name` from the other person. The second person adopts whatever token the first person's begin carries. */
    async wait(name, what) {
      const started = Date.now();
      let lastNote = 0;
      for (;;) {
        await pullData(ctx.dataDir);
        const begin = await read("begin");
        if (ctx.role === "second" && begin?.token) ctx.token = begin.token;
        const sig = await read(name);
        if (sig && ctx.token && sig.token === ctx.token) return sig;
        if (Date.now() - started > ctx.waitMs) fail(`gave up waiting for ${what} after ${Math.round(ctx.waitMs / 60000)} minutes. Check that the other person is running start-run.mjs with the same --arm and --attempt.`);
        if (Date.now() - lastNote > 30_000) {
          info(`waiting for ${what}...`);
          lastNote = Date.now();
        }
        await sleep(5000);
      }
    },
  };
}

async function clearCards({ ctx }) {
  log("3. Delete agent-sync (after both have reloaded) and check it stayed gone");
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (ctx.dryRun) {
      info("dry run: would delete agent-sync and re-check after a minute");
      return;
    }
    await git(ctx.repo, ["push", "-q", "origin", "--delete", "agent-sync"], { auth: true }).catch(() => {});
    info("deleted agent-sync; waiting a minute to see whether it comes back...");
    await sleep(ctx.cardWaitMs);
    const back = (await remoteRefs(ctx.repo)).get("refs/heads/agent-sync");
    if (!back) {
      ok("agent-sync is gone and stayed gone");
      return;
    }
    warn("agent-sync came back (a running VS Code window re-created it).");
    if (attempt === 3) fail("agent-sync keeps coming back. Make sure both people closed every tasklane Claude session and reloaded VS Code, then run this again.");
    await ask("Both people: close tasklane Claude sessions and reload VS Code again, then press Enter here to try again: ");
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export async function main(argv) {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      role: { type: "string" },
      arm: { type: "string" },
      attempt: { type: "string" },
      person: { type: "string" },
      "repo-path": { type: "string" },
      "archive-as": { type: "string" },
      "data-dir": { type: "string", default: join(homedir(), ".als-eval-data") },
      "data-remote": { type: "string", default: DEFAULT_DATA_REMOTE },
      "wait-minutes": { type: "string", default: "60" },
      yes: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      rehearsal: { type: "boolean", default: false },
      "copy-followup": { type: "boolean", default: false },
      "allow-ungraded": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  const usage = "Usage: node start-run.mjs --role first|second --arm als|control [--attempt <label>] [--yes] [--dry-run]";
  const prompts = extractPrompts(await readFile(join(HERE, "scenario1-runbook.md"), "utf8"));

  if (v["copy-followup"]) {
    if (!prompts.followUp) {
      console.log("Couldn't find the follow-up prompt in scenario1-runbook.md.");
      return 1;
    }
    console.log((await copyToClipboard(prompts.followUp)) ? "Joe's follow-up prompt is on the clipboard." : "Couldn't use the clipboard; copy it from the runbook.");
    return 0;
  }
  if (v.help || !["first", "second"].includes(v.role) || !["als", "control"].includes(v.arm) || (v.attempt !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,30}$/.test(v.attempt))) {
    console.log(usage);
    return v.help ? 0 : 2;
  }
  const def = ROLE_DEFAULTS[v.role];
  const ctx = {
    role: v.role,
    arm: v.arm,
    attempt: v.attempt,
    person: v.person ?? def.person,
    repo: resolve(v["repo-path"] ?? def.repo),
    runId: null,
    dataDir: resolve(v["data-dir"]),
    archiveAs: v["archive-as"],
    dryRun: v["dry-run"],
    allowUngraded: v["allow-ungraded"],
    rehearsal: v.rehearsal,
    waitMs: Number(v["wait-minutes"]) * 60_000,
    cardWaitMs: v.rehearsal ? 2000 : 60_000,
    token: null,
  };
  const prompt = ctx.role === "first" ? prompts.first : prompts.second;

  try {
    if (!prompt) fail("couldn't read the prompts from scenario1-runbook.md.");
    log(`start-run: ${ctx.person} (${ctx.role}), ${ctx.arm} arm${ctx.dryRun ? " [dry run: nothing is changed]" : ""}`);
    await ensureDataClone(ctx.dataDir, v["data-remote"], log);
    if (!ctx.attempt) {
      ctx.attempt = nextAttempt((await listRuns(ctx.dataDir)).map((r) => r.runId));
      log(`attempt label: ${ctx.attempt} (the next unused one; both of you get the same)`);
    }
    ctx.runId = `s1-${ctx.arm}-${ctx.attempt}`;
    log(`run: ${ctx.runId}`);

    if (!ctx.rehearsal) await prepChecks({ ctx });
    else info("rehearsal: skipping the environment checks");

    if (!v.yes && !ctx.dryRun) {
      const actions = [
        ...(ctx.role === "first" ? ["archive the last run's staging, then FORCE-PUSH staging and main back to v0-baseline and delete leftover remote feature branches", "delete the agent-sync branch"] : []),
        `in ${ctx.repo}: git reset --hard to staging, reset main, delete every local branch except main/staging/agent-sync, re-seed (uncommitted changes in that clone are discarded)`,
        ctx.arm === "als" ? "make sure the ALS hooks and MCP server are installed" : "remove the ALS hooks and MCP server",
        "copy your prompt to the clipboard and start the recorder",
      ];
      console.log(`\nThis will, for ${ctx.runId}:\n${actions.map((a) => `  - ${a}`).join("\n")}\n`);
      if ((await ask('Type "yes" to continue: ')).toLowerCase() !== "yes") fail("not confirmed; nothing was changed.");
    }

    const sig = makeSignals(ctx);
    if (ctx.role === "first") {
      if (!ctx.dryRun) await sig.begin();
      await remoteReset({ ctx });
      if (!ctx.dryRun) await sig.send("remote-reset");
    } else if (!ctx.dryRun) {
      log("2. Waiting for the first person's remote reset");
      await sig.wait("remote-reset", "the first person's remote reset");
    }

    await localReset({ ctx });
    await reloadWindow({ ctx });
    if (!ctx.dryRun) {
      await sig.send(`reloaded-${ctx.role}`);
      if (ctx.role === "first") {
        await sig.wait("reloaded-second", "the second person to reload VS Code");
        await clearCards({ ctx });
        await sig.send("cards-cleared");
      } else {
        log("3. Waiting for the first person to clear the old cards");
        await sig.wait("cards-cleared", "the first person to clear the old cards");
      }
    } else if (ctx.role === "first") await clearCards({ ctx });

    log("4. Preflight");
    if (!(await preflight(ctx.repo, log))) fail("the preflight failed (details above). Fix those and run this again.");

    if (ctx.dryRun) {
      log("Dry run finished: everything above was checked and nothing was changed.");
      return 0;
    }

    const copied = ctx.rehearsal ? true : await copyToClipboard(prompt);
    const recorderArgs = ["--scenario", "1", "--arm", ctx.arm, "--attempt", ctx.attempt, "--person", ctx.person, "--role", ctx.role, "--repo-path", ctx.repo, "--data-dir", ctx.dataDir, "--data-remote", v["data-remote"]];
    if (ctx.role === "second") {
      await sig.send("ready-second");
    } else {
      log("5. Waiting for the second person to be ready");
      await sig.wait("ready-second", "the second person's recorder");
      await sleep(8000);
    }
    const where = copied ? "on the clipboard" : "in the runbook (the clipboard wasn't available)";
    const session = "Open a NEW Claude session in the tasklane folder: Sonnet 5.5, effort medium, auto mode.";
    const banner = ctx.role === "first"
      ? `SETUP DONE. Everything else is yours:\n  1. ${session}\n  2. Paste your prompt (it is ${where}) but DON'T send it yet.\n  3. Joe sends first. Send yours the moment this window prints GO (when Joe's agent has started working: usually within a minute or two; it goes anyway after two minutes).\n  4. Then leave this window open.`
      : `SETUP DONE. Everything else is yours:\n  1. ${session}\n  2. Paste your prompt (it is ${where}) and SEND IT NOW: you go first, and Gokul's recorder waits for your agent to start working.\n  3. After your agent finishes and Gokul's merge is on staging, run this in another terminal to get the follow-up on the clipboard, and paste it in the SAME session:\n       node ${join(HERE, "start-run.mjs")} --copy-followup`;
    console.log(`\n${"=".repeat(64)}\n  ${banner}\n${"=".repeat(64)}\n`);
    if (ctx.rehearsal) return 0;
    return await recordMain(recorderArgs);
  } catch (err) {
    if (err instanceof Stop) {
      log(`STOPPED: ${err.message}`);
      return 1;
    }
    throw err;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
