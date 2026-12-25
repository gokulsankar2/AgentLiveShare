#!/usr/bin/env node
// record-run.mjs: records a test run with no manual steps. Dependency-free (Node >= 22).
//
//   node record-run.mjs --scenario 1 --arm als --attempt r2 --person <your GitHub login> \
//     --role first|second --repo-path <your tasklane clone>
//
// Start it in its OWN terminal (not in the tasklane folder, not inside Claude Code) BEFORE you
// paste the prompt, then leave it alone. It never talks to your agent and never changes the
// tasklane working tree. Every ~10 s it checks, and about once a minute (at once for start/edit/GO) it:
//   - exports usage NUMBERS from your Claude Code transcripts (export-usage.mjs: no prompt text,
//     assistant text, tool inputs, file paths or code),
//   - copies the ALS Output log that VS Code already writes to disk (home folder replaced by ~),
//   - reads staging and agent-sync history from the tasklane remote (read-only fetch into private refs),
//   - writes a run-log row and a timing verdict,
//   - commits it all to the `eval-data` branch of the AgentLiveShare repo and pushes it.
// It first checks that this clone and the remote are back at the baseline and refuses to start if not
// (--preflight-only runs just that check). The first person's recorder also grades the finished
// staging (grade-run.mjs; --no-grade skips it). The second person sends first. With --role first it prints
// GO once the second person's agent has visibly started working (a file edit in the transcript, or changed
// files in their clone; or two minutes after their prompt), so your merge lands while their agent is
// mid-task, whatever speed each agent runs at.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { parseArgs } from "node:util";
import { defaultProjectsDirs, main as exportMain } from "./export-usage.mjs";
import { gradeRun } from "./grade-run.mjs";

const run = promisify(execFile);

export const DATA_BRANCH = "eval-data";
export const DEFAULT_DATA_REMOTE = "https://github.com/gokulsankar2/AgentLiveShare.git";
/** Human prompts a clean scenario-1 run contains: the task, plus the follow-up for the consumer. */
export const EXPECTED_PROMPTS = { first: 1, second: 2 };
export const TEST_MODEL = "claude-sonnet-5-5";
/** Both people must run this Claude Code build and this effort level (runbook §0). */
export const TEST_EFFORT = "medium";
const MIN_GAP_MS = 60_000;
/** The second person must have been quiet this long before the finished staging is graded. */
const GRADE_QUIET_MS = 90_000;
/** If the second person's agent hasn't visibly started working this long after their prompt, the first person goes anyway. */
const GO_FALLBACK_MS = 120_000;
/**
 * The start rule a run was recorded under, written to who.json so a dashboard can tell runs apart.
 * "second-first": the second person sends first and the first person sends on GO. Runs recorded before this
 * existed have no protocol. Bump it if the start rule changes again.
 */
export const PROTOCOL = "second-first";

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested in record-run.test.mjs)
// ---------------------------------------------------------------------------

/** Reduce an export-usage JSON (numbers only) to what the verdict and run log need. */
export function summarizeUsage(exported) {
  const events = [];
  const models = new Set();
  const claudeVersions = new Set();
  const efforts = new Set();
  for (const s of exported.sessions ?? []) {
    for (const m of s.models ?? []) models.add(m);
    for (const v of s.claudeVersions ?? []) claudeVersions.add(v);
    for (const f of s.efforts ?? []) efforts.add(f);
    for (const e of s.events ?? []) events.push(e);
  }
  const main = events.filter((e) => !e.isSidechain);
  const ts = (e) => Date.parse(e.timestamp);
  const times = main.map(ts).filter(Number.isFinite);
  const firstEdit = main.filter((e) => e.isEditLike).map(ts).filter(Number.isFinite);
  let tokens = 0;
  const tokenBreakdown = { input: 0, output: 0, cacheWrite: 0, cacheWrite1h: 0, cacheRead: 0 };
  const seen = new Set();
  for (const s of exported.sessions ?? []) {
    for (const g of s.usageByModel ?? []) {
      const u = g.usage ?? {};
      const inp = u.input ?? 0;
      const out = u.output ?? 0;
      const cw = u.cacheWrite ?? 0;
      const cw1h = u.cacheWrite1h ?? 0;
      const cr = u.cacheRead ?? 0;
      tokenBreakdown.input += inp;
      tokenBreakdown.output += out;
      tokenBreakdown.cacheWrite += cw;
      tokenBreakdown.cacheWrite1h += cw1h;
      tokenBreakdown.cacheRead += cr;
      tokens += inp + out + cw + cr;
    }
    seen.add(s.sessionId);
  }
  const toolCounts = {};
  const alsBytes = { total: 0, hook: 0, instructions: 0, mcpResult: 0 };
  for (const e of events) {
    for (const t of e.tools ?? []) toolCounts[t] = (toolCounts[t] ?? 0) + 1;
    if (e.isAlsInjection) {
      const b = e.alsBytes ?? 0;
      alsBytes.total += b;
      if (e.type === "als_hook") alsBytes.hook += b;
      else if (e.type === "als_instructions") alsBytes.instructions += b;
      else if (e.type === "als_mcp_result") alsBytes.mcpResult += b;
    }
  }
  const sortedTimes = [...times].sort((a, b) => a - b);
  let activeMs = 0;
  for (let i = 1; i < sortedTimes.length; i++) {
    const gap = sortedTimes[i] - sortedTimes[i - 1];
    if (gap > 0 && gap <= 600_000) activeMs += gap;
  }
  const prompts = main.filter((e) => e.type === "prompt").map(ts).filter(Number.isFinite).sort((a, b) => a - b);
  const iso = (n) => new Date(n).toISOString();
  return {
    sessions: seen.size,
    models: [...models].sort(),
    claudeVersions: [...claudeVersions].sort(),
    efforts: [...efforts].sort(),
    sessionStart: times.length ? iso(Math.min(...times)) : null,
    sessionEnd: times.length ? iso(Math.max(...times)) : null,
    activeSec: Math.round(activeMs / 1000),
    firstEditAt: firstEdit.length ? iso(Math.min(...firstEdit)) : null,
    humanPrompts: prompts.length,
    promptTimes: prompts.map(iso),
    lastPromptAt: prompts.length ? iso(Math.max(...prompts)) : null,
    askUserQuestions: events.filter((e) => e.isAskUserQuestion).length,
    alsInjections: events.filter((e) => e.isAlsInjection).length,
    alsBytes,
    alsToolCalls: events.reduce(
      (n, e) => n + (e.tools ?? []).filter((t) => t.startsWith("mcp__") && /__als(?:[-_]mcp)?__/.test(t)).length,
      0,
    ),
    toolCounts,
    tokenBreakdown,
    totalTokens: tokens,
  };
}

/** `git log --format=%H%x09%P%x09%an%x09%aI%x09%s` output into commits, newest first. */
export function parseStagingLog(text) {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, parents, author, at, ...subject] = line.split("\t");
      return {
        sha,
        parents: parents ? parents.split(" ") : [],
        author,
        at,
        subject: subject.join("\t"),
        isMerge: (parents ?? "").split(" ").filter(Boolean).length > 1,
      };
    });
}

/**
 * The feature merges made into staging, from staging's whole history. Merges that bring staging into a feature
 * branch (syncs) don't count. `--first-parent` is the wrong tool for this: a consumer that merges origin/staging
 * into its feature branch and then merges that from a stale local staging leaves the producer's merge off the
 * first-parent line, so a consumer that adapted before merging was judged as having merged first
 * (s1-als-auto-20261225-042753).
 */
export function landedMerges(staging) {
  return staging.filter((c) => {
    if (!c.isMerge || !/feature\//.test(c.subject)) return false;
    if (/^Merge (?:remote-tracking )?(?:branch(?:es)? )?['"]?(?:(?:refs\/)?(?:remotes\/)?origin\/)?(?:staging|main)\b/i.test(c.subject)) return false;
    const into = /\binto ['"]?([^\s'";:,]+)/i.exec(c.subject);
    return !into || !into[1].includes("feature/");
  });
}

/**
 * Judge one scenario-1 attempt from both people's summaries and the staging merges.
 * `first` produced the change, `second` consumes it.
 */
export function computeVerdict({ arm, first, second, merges, people = {}, priorRuns = [], now = new Date() }) {
  const problems = [];
  const warnings = [];
  const facts = {};
  const t = (iso) => (iso ? Date.parse(iso) : Number.NaN);

  const [fv, sv] = [first?.claudeVersions ?? [], second?.claudeVersions ?? []];
  if (fv.length === 1 && sv.length === 1 && fv[0] !== sv[0]) {
    warnings.push(`first and second ran different Claude Code versions (${fv[0]} vs ${sv[0]}); fine if each stays the same in the other arm`);
  }
  for (const [role, s] of [["first", first], ["second", second]]) {
    if (!s) continue;
    if (s.models.some((m) => m !== TEST_MODEL)) {
      problems.push(`${role}: model was ${s.models.join(", ") || "unknown"}, not ${TEST_MODEL}`);
    }
    // The version that counts is the one the transcript records, not `claude --version`: the desktop
    // app runs its own bundled copy. There is no fixed target; what must hold is that it did not
    // change during the run and is the same as in this person's run in the other arm (below).
    const versions = s.claudeVersions ?? [];
    if (versions.length === 0) problems.push(`${role}: Claude Code version unknown (nothing recorded)`);
    else if (versions.length > 1) problems.push(`${role}: Claude Code changed during the run (${versions.join(", ")})`);
    else {
      const person = people[role];
      const earlier = priorRuns
        .filter((p) => p.role === role && p.arm !== arm && p.person === person && p.claudeVersions?.length === 1)
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
      if (person && earlier && earlier.claudeVersions[0] !== versions[0]) {
        problems.push(`${role}: Claude Code was ${versions[0]} here but ${earlier.claudeVersions[0]} in ${earlier.runId} (${earlier.arm} arm); keep each person's version the same across arms`);
      }
    }
    const efforts = s.efforts ?? [];
    if (efforts.length !== 1 || efforts[0] !== TEST_EFFORT) {
      problems.push(`${role}: effort was ${efforts.join(", ") || "unknown"}, not ${TEST_EFFORT}`);
    }
    if (arm === "control" && s.alsInjections > 0) {
      problems.push(`${role}: ${s.alsInjections} ALS injection(s) in a CONTROL run, so ALS was not off`);
    }
    if (arm === "als" && s.sessionEnd && s.alsInjections === 0 && s.alsToolCalls === 0) {
      warnings.push(`${role}: no ALS injection or tool call seen in an ALS run`);
    }
    const extra = s.humanPrompts - EXPECTED_PROMPTS[role];
    if (extra > 0) warnings.push(`${role}: ${extra} more human prompt(s) than scripted (log them as unscripted)`);
    if (s.sessions > 1) warnings.push(`${role}: ${s.sessions} sessions in the window, expected 1`);
  }

  const ordered = [...merges].sort((a, b) => t(a.at) - t(b.at));
  const pm = ordered[0];
  const cm = ordered[1];
  facts.producerMergeAt = pm?.at ?? null;
  facts.consumerMergeAt = cm?.at ?? null;

  const cStart = t(second?.sessionStart);
  // "Begun working": a file edit in the transcript, or changed files in the clone (shell-written files show only there).
  const began = [second?.firstEditAt, second?.workStartedAt].map(t).filter(Number.isFinite);
  const cEdit = began.length ? Math.min(...began) : Number.NaN;
  const pMerge = t(pm?.at);
  const cMerge = t(cm?.at);
  if (Number.isFinite(cStart) && Number.isFinite(pMerge)) facts.consumerRunningBeforeMergeSec = Math.round((pMerge - cStart) / 1000);
  if (Number.isFinite(cEdit) && Number.isFinite(pMerge)) facts.consumerEditsBeforeMergeSec = Math.round((pMerge - cEdit) / 1000);
  if (Number.isFinite(cMerge) && Number.isFinite(pMerge)) facts.mergeGapSec = Math.round((cMerge - pMerge) / 1000);

  if (!pm) {
    problems.push("no merge into staging seen yet");
  } else {
    // The second person starts first now, so make sure the first merge on staging is the first person's.
    const fStart = t(first?.sessionStart);
    const fEnd = t(first?.sessionEnd);
    if (people.second && pm.author === people.second && pm.author !== people.first) {
      problems.push("the first merge on staging was made by the second person, not the first");
    } else if (Number.isFinite(fStart) && Number.isFinite(fEnd) && (pMerge < fStart || pMerge > fEnd + 120_000)) {
      problems.push("the first merge on staging was not made during the first person's session (did the second person's agent merge first?)");
    }
    if (!Number.isFinite(cStart) || cStart > pMerge) {
      problems.push("TIMING MISS: the second agent had not started when the first merged, so there was no mid-task moment");
    } else if (!Number.isFinite(cEdit) || cEdit > pMerge) {
      problems.push("TIMING MISS: the second agent had not begun working when the first merged (too early to matter)");
    }
    if (cm && cMerge - pMerge < MIN_GAP_MS) {
      problems.push("TIMING MISS: the second merged less than a minute after the first, nothing was left to adapt");
    }
    if (!cm) warnings.push("second agent has not merged yet");
  }

  // The run isn't over at the second merge: the follow-up is a prompt sent after it. A prompt count
  // alone can't tell, because a typed answer to the agent's question is also a prompt.
  const followUp = Number.isFinite(cMerge) && t(second?.lastPromptAt) > cMerge;
  if (cm && !followUp) warnings.push("waiting for the second person's follow-up prompt");
  const done = followUp && Boolean(second?.sessionEnd);
  return {
    ok: problems.length === 0 && done,
    complete: done,
    problems,
    warnings,
    facts,
    judgedAt: now.toISOString(),
  };
}

const REMOTE_BRANCHES_OK = new Set(["main", "staging", "agent-sync", "dev-setup"]);
const LOCAL_BRANCHES_OK = new Set(["main", "staging", "agent-sync"]);

/**
 * Is this tasklane clone, and the shared remote, back at the baseline? Pure: `state` comes from
 * readPreflightState(). Catches the failures that spoiled earlier attempts: a leftover local
 * feature branch the agent then merges, `main` or `staging` left past the baseline, a dirty tree.
 */
export function evaluatePreflight(state) {
  const short = (sha) => (sha ? sha.slice(0, 7) : "missing");
  const checks = [];
  const add = (name, ok, detail, fix) => checks.push({ name, ok, detail, fix: ok ? undefined : fix });
  const base = state.baseline;
  add("baseline tag found on the remote", Boolean(base), base ? `v0-baseline = ${short(base)}` : "no v0-baseline tag on origin", "Ask Gokul: the baseline tag is missing from the tasklane remote.");
  const R = state.remote;
  const L = state.local;
  add("remote staging is at the baseline", Boolean(base) && R.staging === base, `origin/staging = ${short(R.staging)}`, "Gokul: reset the remote (runbook §1, step A): git push -f origin v0-baseline:refs/heads/staging");
  add("remote main is at the baseline", Boolean(base) && R.main === base, `origin/main = ${short(R.main)}`, "Gokul: reset the remote (runbook §1, step A): git push -f origin v0-baseline:refs/heads/main");
  const cards = R.cards ?? [];
  add(
    "no leftover agent cards",
    cards.length === 0,
    cards.length ? `agent-sync still holds ${cards.length} card(s): ${cards.slice(0, 4).join(", ")}` : "none",
    "Old cards show up to the agents as teammates. After BOTH of you have closed every tasklane Claude session and reloaded VS Code, delete the branch (runbook §1, step C): git push origin --delete agent-sync",
  );
  const strayRemote = R.branches.filter((b) => !REMOTE_BRANCHES_OK.has(b));
  add("no leftover remote branches", strayRemote.length === 0, strayRemote.length ? `origin has: ${strayRemote.join(", ")}` : "none", "Gokul: delete them (runbook §1, step A): git push origin --delete <branch>");
  add("this clone is on staging", L.branch === "staging", `checked out: ${L.branch ?? "detached HEAD"}`, "git checkout staging");
  add("local staging is at the baseline", Boolean(base) && L.staging === base, `staging = ${short(L.staging)}`, "Reset this clone (runbook §1, step B).");
  add("local main is at the baseline", Boolean(base) && L.main === base, `main = ${short(L.main)}`, "Reset this clone (runbook §1, step B): git branch -f main origin/main");
  const strayLocal = L.branches.filter((b) => !LOCAL_BRANCHES_OK.has(b));
  add("no leftover local branches", strayLocal.length === 0, strayLocal.length ? `this clone has: ${strayLocal.join(", ")}` : "none", "Delete them (runbook §1, step B): git branch -D <branch>");
  add("working tree is clean", L.dirty.length === 0, L.dirty.length ? `${L.dirty.length} changed file(s), e.g. ${L.dirty[0]}` : "clean", "Reset this clone (runbook §1, step B).");
  return { ok: checks.every((c) => c.ok), checks };
}

/** Read-only: asks the remote and the local clone. `fetch` is only of tags and branch tips into the clone's normal refs. */
export async function readPreflightState(repoPath) {
  const out = (args) => git(repoPath, args).catch(() => "");
  const remoteText = await git(repoPath, ["ls-remote", "--heads", "--tags", "origin"]).catch(() => "");
  const refs = new Map();
  for (const line of remoteText.split("\n").filter(Boolean)) {
    const [sha, ref] = line.split("\t");
    refs.set(ref, sha);
  }
  const baseline = refs.get("refs/tags/v0-baseline^{}") ?? refs.get("refs/tags/v0-baseline") ?? null;
  const remoteBranches = [...refs.keys()].filter((r) => r.startsWith("refs/heads/")).map((r) => r.slice("refs/heads/".length));
  const local = async (ref) => ((await out(["rev-parse", "--verify", "-q", ref])).trim() || null);
  // Stale ALS cards: read the agent-sync branch into the recorder's private ref and list its card files.
  let cards = [];
  if (remoteBranches.includes("agent-sync")) {
    await out(["fetch", "-q", "--no-tags", "origin", "+refs/heads/agent-sync:refs/als-recorder/agent-sync"]);
    cards = (await out(["ls-tree", "--name-only", "refs/als-recorder/agent-sync", ".agents/sessions/"]))
      .split("\n")
      .filter((f) => f.endsWith(".json"))
      .map((f) => f.slice(".agents/sessions/".length, -".json".length));
  }
  const branchNames = (await out(["for-each-ref", "--format=%(refname:short)", "refs/heads"])).split("\n").filter(Boolean);
  return {
    baseline,
    remote: { staging: refs.get("refs/heads/staging") ?? null, main: refs.get("refs/heads/main") ?? null, branches: remoteBranches, cards },
    local: {
      branch: (await out(["symbolic-ref", "--short", "-q", "HEAD"])).trim() || null,
      staging: await local("refs/heads/staging"),
      main: await local("refs/heads/main"),
      branches: branchNames,
      dirty: (await out(["status", "--porcelain"])).split("\n").filter(Boolean),
    },
  };
}

/** Replace the home folder (all common spellings) in a log with ~, and cap its size. */
/**
 * Did `git status --porcelain` show the agent changing files? Lockfile churn from an early `npm install`
 * and anything under node_modules don't count: the question is whether work on the feature has started.
 */
export function hasWorkInStatus(porcelain) {
  return porcelain
    .split("\n")
    .map((l) => l.slice(3).trim())
    .filter(Boolean)
    .some((path) => !/(^|\/)node_modules(\/|$)/.test(path) && !/(^|\/)package-lock\.json$/.test(path));
}

/**
 * When the first person may send: the second person's agent has visibly started working (a file edit in the
 * transcript, or changed files in their clone), or it has been two minutes since their prompt.
 */
export function goReason(theirs, now = Date.now()) {
  if (!theirs?.sessionStart) return null;
  if (theirs.workStartedAt || theirs.firstEditAt) return "work";
  return now - Date.parse(theirs.sessionStart) > GO_FALLBACK_MS ? "fallback" : null;
}

/** Grade once: the run is complete, both merges are on staging, and the second person has been quiet a while. */
export function shouldGrade({ enabled, tried, verdict, merges, second, now = Date.now() }) {
  if (!enabled || tried || !verdict.complete || merges.length < 2 || !second?.sessionEnd) return false;
  return now - Date.parse(second.sessionEnd) > GRADE_QUIET_MS;
}

export function sanitizeLog(text, home = homedir(), cap = 5_000_000) {
  const variants = new Set([home, home.replaceAll("\\", "/"), home.replaceAll("/", "\\"), home.replaceAll("\\", "\\\\")]);
  let out = text;
  for (const v of variants) if (v) out = out.split(v).join("~");
  return out.length > cap ? `${out.slice(-cap)}` : out;
}

export function runLogRow({ scenario, arm, person, summary, unscripted }) {
  const hm = (iso) =>
    iso
      ? new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false })
      : "?";
  const models = summary.models.map((m) => (m === TEST_MODEL ? "Sonnet 5.5" : m)).join("+") || "?";
  const version = summary.claudeVersions?.join("+") || "?";
  const effort = summary.efforts?.join("+") || "?";
  const model = `${models}, effort ${effort}, Claude Code ${version}`;
  const gist = unscripted > 0 ? `${unscripted} (auto: prompts beyond the script; read the transcript for the gist)` : "0 (auto)";
  return `${scenario} | ${arm} | ${person} | ${hm(summary.sessionStart)} | ${hm(summary.sessionEnd)} | ${model} | ${gist} | auto | recorded by record-run.mjs`;
}

/** Where VS Code writes extension Output channels, per platform. */
export function vscodeLogRoots(env = process.env, platform = process.platform, home = homedir()) {
  const names = ["Code", "Code - Insiders"];
  if (platform === "darwin") return names.map((n) => join(home, "Library", "Application Support", n, "logs"));
  if (platform === "win32") return names.map((n) => join(env.APPDATA ?? join(home, "AppData", "Roaming"), n, "logs"));
  return names.map((n) => join(env.XDG_CONFIG_HOME ?? join(home, ".config"), n, "logs"));
}

/** Newest "Agent Live Share" Output log touched since `sinceMs`, or undefined. */
export async function findAlsLog(roots, sinceMs) {
  let best;
  const walk = async (dir, depth) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory() && depth < 5) await walk(p, depth + 1);
      else if (e.isFile() && /Agent Live Share.*\.log$/.test(e.name)) {
        const m = (await stat(p)).mtimeMs;
        if (m >= sinceMs && (!best || m > best.mtime)) best = { path: p, mtime: m };
      }
    }
  };
  for (const r of roots) await walk(r, 0);
  return best?.path;
}

// ---------------------------------------------------------------------------
// I/O
// ---------------------------------------------------------------------------

const GH_CRED = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];

export async function git(cwd, args, { auth = false } = {}) {
  const { stdout } = await run("git", [...(auth ? GH_CRED : []), ...args], {
    cwd,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return stdout;
}

export async function ensureDataClone(dir, remote, log) {
  if (!existsSync(join(dir, ".git"))) {
    await mkdir(dir, { recursive: true });
    await git(dir, ["init", "-q"]);
    await git(dir, ["remote", "add", "origin", remote]);
  }
  const heads = await git(dir, ["ls-remote", "--heads", "origin", DATA_BRANCH], { auth: true }).catch(() => "");
  if (heads.trim()) {
    await git(dir, ["fetch", "-q", "origin", DATA_BRANCH], { auth: true });
    await git(dir, ["checkout", "-q", "-B", DATA_BRANCH, `origin/${DATA_BRANCH}`]);
  } else if (await git(dir, ["rev-parse", "--verify", "-q", "HEAD"]).then(() => true, () => false)) {
    await git(dir, ["checkout", "-q", DATA_BRANCH]).catch(() => {});
  } else {
    await git(dir, ["checkout", "-q", "--orphan", DATA_BRANCH]);
    await writeFile(join(dir, "README.md"), "Raw numbers from record-run.mjs. No prompt text, code or file paths.\n");
    await git(dir, ["add", "-A"]);
    await git(dir, ["-c", "user.name=als-recorder", "-c", "user.email=als-recorder@users.noreply.github.com", "commit", "-q", "-m", "eval-data: init"]);
    log("created the eval-data branch locally; it is pushed with the first snapshot");
  }
}

export async function publish(dir, message, push, log) {
  await git(dir, ["add", "-A"]);
  const dirty = (await git(dir, ["status", "--porcelain"])).trim();
  if (dirty) {
    await git(dir, ["-c", "user.name=als-recorder", "-c", "user.email=als-recorder@users.noreply.github.com", "commit", "-q", "-m", message]);
  }
  if (!push) return;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await git(dir, ["push", "-q", "origin", `HEAD:refs/heads/${DATA_BRANCH}`], { auth: true });
      return;
    } catch {
      await git(dir, ["pull", "-q", "--rebase", "origin", DATA_BRANCH], { auth: true }).catch(() => {});
    }
  }
  log("push to eval-data failed 4 times; will retry on the next snapshot");
}

export async function pullData(dir) {
  await git(dir, ["pull", "-q", "--rebase", "origin", DATA_BRANCH], { auth: true }).catch(() => {});
}

/** Every other attempt's per-person summary in the data clone, for the cross-arm version check. */
export async function readPriorRuns(dataDir, currentRunId, scenario) {
  const out = [];
  let ids = [];
  try {
    ids = await readdir(join(dataDir, "runs"));
  } catch {
    return out;
  }
  for (const runId of ids) {
    const m = /^s(\d+)-(als|control)-/.exec(runId);
    if (!m || m[1] !== String(scenario) || runId === currentRunId) continue;
    for (const role of ["first", "second"]) {
      const who = await readJson(join(dataDir, "runs", runId, role, "who.json"));
      const sum = await readJson(join(dataDir, "runs", runId, role, "summary.json"));
      if (who?.person && Array.isArray(sum?.claudeVersions)) {
        out.push({ runId, arm: m[2], role, person: who.person, claudeVersions: sum.claudeVersions, updatedAt: sum.updatedAt ?? "" });
      }
    }
  }
  return out;
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** Every commit reachable from `ref` since `since`, newest first ([] if the ref is missing). See landedMerges. */
export async function stagingLog(repoPath, ref, since) {
  return parseStagingLog(
    await git(repoPath, ["log", ref, `--since=${since}`, "--format=%H%x09%P%x09%an%x09%aI%x09%s"]).catch(() => ""),
  );
}

export async function fetchTasklane(repoPath, since) {
  // Two fetches, not one: a control run has no agent-sync branch, and a single fetch naming a missing ref fails as a
  // whole, which left staging stale and the run judged "no merge seen" (auto-20261213-060039).
  await git(repoPath, ["fetch", "-q", "origin", "+refs/heads/staging:refs/als-recorder/staging"]).catch(() => {});
  await git(repoPath, ["fetch", "-q", "origin", "+refs/heads/agent-sync:refs/als-recorder/agent-sync"]).catch(async () => {
    // Confirmed gone on the remote (a control run, or deleted by a reset): drop the local copy so an old run's cards
    // aren't reported. A network error leaves it alone.
    const listed = await git(repoPath, ["ls-remote", "origin", "refs/heads/agent-sync"]).catch(() => null);
    if (listed !== null && listed.trim() === "") await git(repoPath, ["update-ref", "-d", "refs/als-recorder/agent-sync"]).catch(() => {});
  });
  const sinceArg = new Date(Date.parse(since) - 10 * 60_000).toISOString();
  const staging = await stagingLog(repoPath, "refs/als-recorder/staging", sinceArg);

  const cards = [];
  const cardLog = await git(repoPath, ["log", "refs/als-recorder/agent-sync", `--since=${sinceArg}`, "--format=%H%x09%aI", "--name-only", "--max-count=300"]).catch(() => "");
  let cur;
  for (const line of cardLog.split("\n")) {
    if (!line) continue;
    if (/^[0-9a-f]{40}\t/.test(line)) {
      const [sha, at] = line.split("\t");
      cur = { sha, at };
    } else if (cur && line.startsWith(".agents/sessions/") && line.endsWith(".json")) {
      const raw = await git(repoPath, ["show", `${cur.sha}:${line}`]).catch(() => "");
      try {
        const c = JSON.parse(raw);
        cards.push({
          commitAt: cur.at,
          agentId: c.agentId,
          seq: c.seq,
          updatedAt: c.updatedAt,
          status: c.status,
          branch: c.git?.branch,
          head: c.git?.head,
          summary: c.summary,
          tasks: (c.tasks ?? []).reduce((a, t) => ({ ...a, [t.state]: (a[t.state] ?? 0) + 1 }), {}),
          filesModified: c.files?.modified?.length ?? 0,
        });
      } catch {
        /* a card that isn't JSON is ignored */
      }
    }
  }
  return { staging, cards: cards.reverse() };
}

const hash = (s) => createHash("sha256").update(s).digest("hex");

export async function preflight(repoPath, log) {
  log("checking that this clone and the tasklane remote are back at the baseline...");
  const result = evaluatePreflight(await readPreflightState(repoPath));
  for (const c of result.checks) {
    log(`  ${c.ok ? "PASS" : "FAIL"}  ${c.name}: ${c.detail}`);
    if (!c.ok) log(`        fix: ${c.fix}`);
  }
  log(result.ok ? "PREFLIGHT OK" : "PREFLIGHT FAILED");
  return result.ok;
}

// ---------------------------------------------------------------------------
// Main loop
// ---------------------------------------------------------------------------

export async function main(argv, log = (m) => console.log(`[${new Date().toLocaleTimeString("en-GB")}] ${m}`)) {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      scenario: { type: "string", default: "1" },
      arm: { type: "string" },
      attempt: { type: "string", default: "r1" },
      person: { type: "string" },
      role: { type: "string" },
      "repo-path": { type: "string" },
      "data-dir": { type: "string", default: join(homedir(), ".als-eval-data") },
      "data-remote": { type: "string", default: DEFAULT_DATA_REMOTE },
      "projects-dir": { type: "string", multiple: true },
      "als-log": { type: "string" },
      interval: { type: "string", default: "10" },
      "idle-exit-minutes": { type: "string", default: "10" },
      "no-push": { type: "boolean", default: false },
      "no-grade": { type: "boolean", default: false },
      "grade-file": { type: "string" }, // a precomputed grade JSON, written as grade.json by the first role
      // When the agent began working (ISO), seen live by another process. A replay can't see git status timing, and
      // agents that write files through the shell leave no edit event, so without it a replay judges "not begun".
      "work-started-at": { type: "string" },
      once: { type: "boolean", default: false },
      "skip-preflight": { type: "boolean", default: false },
      "preflight-only": { type: "boolean", default: false },
      since: { type: "string" }, // replay an old run: treat this ISO time as the recorder start
    },
  });
  if (v["preflight-only"]) {
    if (!v["repo-path"]) {
      log("Usage: node record-run.mjs --preflight-only --repo-path <tasklane clone>");
      return 2;
    }
    return (await preflight(resolve(v["repo-path"]), log)) ? 0 : 1;
  }
  const need = ["arm", "person", "role", "repo-path"].filter((k) => !v[k]);
  if (need.length || !["als", "control"].includes(v.arm) || !["first", "second"].includes(v.role)) {
    log(`Missing or invalid: ${need.join(", ") || "arm (als|control) / role (first|second)"}`);
    log("Usage: node record-run.mjs --scenario 1 --arm als|control --attempt r2 --person <login> --role first|second --repo-path <tasklane clone>");
    return 2;
  }
  const repoPath = resolve(v["repo-path"]);
  const runId = `s${v.scenario}-${v.arm}-${v.attempt}`;
  const other = v.role === "first" ? "second" : "first";
  const startedAt = v.since ? new Date(v.since) : new Date();
  const dataDir = resolve(v["data-dir"]);
  const projectsDirs = v["projects-dir"] ?? defaultProjectsDirs();
  const intervalMs = Math.max(5, Number(v.interval)) * 1000;
  const push = !v["no-push"];

  // A replay (--since) reads an old run; everything else must start from a clean baseline.
  if (!v["skip-preflight"] && !v.since && !(await preflight(repoPath, log))) {
    log("Not starting: fix the items above (runbook §1), then run this again. (--skip-preflight overrides, and the run will probably be invalid.)");
    return 1;
  }
  await ensureDataClone(dataDir, v["data-remote"], log);
  const runDir = join(dataDir, "runs", runId);
  const myDir = join(runDir, v.role);
  await mkdir(myDir, { recursive: true });
  // A resumed or re-judged run (--since) keeps the protocol it was first recorded under: re-judging an old run
  // with this recorder must not relabel it.
  const earlierWho = v.since ? await readJson(join(myDir, "who.json")) : undefined;
  const protocol = v.since ? earlierWho?.protocol : PROTOCOL;
  await writeFile(join(myDir, "who.json"), JSON.stringify({ person: v.person, role: v.role, arm: v.arm, scenario: v.scenario, attempt: v.attempt, recorderStartedAt: startedAt.toISOString(), ...(protocol ? { protocol } : {}) }, null, 1));

  log(`recording ${runId} as ${v.person} (${v.role}). Leave this window open; it pushes to ${DATA_BRANCH} by itself.`);
  if (v.role === "first") log("waiting for the second person's agent to start working; GO will print here, and you send then");
  else log("send your prompt as soon as you are ready: the first person's recorder waits for your agent to start working");

  let lastHash = "";
  let lastPush = 0;
  let wentAt = null;
  let workStartedAt = null;
  if (v.since) workStartedAt = (await readJson(join(myDir, "summary.json")))?.workStartedAt ?? null; // a resumed run keeps its first value
  if (v["work-started-at"] && Number.isFinite(Date.parse(v["work-started-at"]))) workStartedAt = new Date(v["work-started-at"]).toISOString();
  let lastVerdictLine = "";
  let lastEventSeen = Date.now();
  let lastEnd = "";
  let announcedEdit = false;
  let announcedStart = false;
  // Only the first person grades (it has Node and npm set up for the clone; the staging result is the same
  // for both), and never on a replay: a replay's staging may have been reset since.
  const gradeEnabled = v.role === "first" && !v["no-grade"] && !v.since;
  let gradeTried = false;
  let grade = v.role === "first" && v["grade-file"] ? await readJson(resolve(v["grade-file"])) ?? null : null;
  const tmp = join(tmpdir(), `als-recorder-usage-${process.pid}.json`);

  const tick = async () => {
    await pullData(dataDir);
    // 1. My usage numbers.
    await exportMain(["--repo-path", repoPath, "--since", startedAt.toISOString(), "--out", tmp, ...projectsDirs.flatMap((d) => ["--projects-dir", d])], () => {}).catch(() => {});
    const exported = (await readJson(tmp)) ?? { sessions: [] };
    const summary = summarizeUsage(exported);
    if (summary.sessionEnd && summary.sessionEnd !== lastEnd) {
      lastEnd = summary.sessionEnd;
      lastEventSeen = Date.now();
    }
    const newlyStarted = summary.sessionStart && !announcedStart;
    if (newlyStarted) {
      announcedStart = true;
      log(`your session started at ${summary.sessionStart}`);
    }
    // Working-tree changes in the clone show the agent writing files whatever tool it used (shell heredocs
    // leave nothing in the transcript's tool names). --no-optional-locks keeps this from touching the agent's git.
    let newlyWorking = false;
    if (!workStartedAt && summary.sessionStart) {
      const status = await git(repoPath, ["--no-optional-locks", "status", "--porcelain"]).catch(() => "");
      if (hasWorkInStatus(status)) {
        workStartedAt = new Date().toISOString();
        newlyWorking = true;
        log(`files changed in your clone: your agent has started working (${workStartedAt})`);
      }
    }
    const newlyEditing = summary.firstEditAt && !announcedEdit;
    if (newlyEditing) {
      announcedEdit = true;
      log(`your agent started editing at ${summary.firstEditAt}`);
    }

    // 2. Everything read from the remote and the VS Code log.
    const { staging, cards } = await fetchTasklane(repoPath, startedAt.toISOString());
    const merges = landedMerges(staging);
    const alsPath = v["als-log"] ?? (await findAlsLog(vscodeLogRoots(), startedAt.getTime() - 15 * 60_000));
    const alsText = alsPath ? sanitizeLog(await readFile(alsPath, "utf8")) : "";

    // 3. Verdict from both people's latest summaries.
    // My own summary as the verdict should see it, including the work start (seen live, or handed in for a replay).
    // Without it the second person's own verdict ignored workStartedAt and, being newest, overrode the first
    // person's correct one with "had not begun working" (s1-als-auto-20261213-205837).
    const mine = { ...summary, workStartedAt };
    const theirs = await readJson(join(runDir, other, "summary.json"));
    const first = v.role === "first" ? mine : theirs;
    const second = v.role === "second" ? mine : theirs;
    const theirWho = await readJson(join(runDir, other, "who.json"));
    const people = { [v.role]: v.person, [other]: theirWho?.person };
    const priorRuns = await readPriorRuns(dataDir, runId, v.scenario);
    const verdict = computeVerdict({ arm: v.arm, first, second, merges, people, priorRuns });
    const unscripted = Math.max(0, mine.humanPrompts - EXPECTED_PROMPTS[v.role]);

    // 4. GO signal for the second person.
    if (v.role === "first" && !wentAt) {
      const reason = goReason(theirs);
      if (reason) {
        wentAt = new Date();
        const why = reason === "work" ? "the second agent has started working" : "two minutes have passed since the second prompt";
        log(`\x07\n==================================================\n  GO: send your prompt now (${why}).\n==================================================`);
      }
    }

    // 4b. Grade the finished staging once, after the second person has been quiet for a while.
    if (shouldGrade({ enabled: gradeEnabled, tried: gradeTried, verdict, merges, second: theirs })) {
      gradeTried = true;
      log("both agents are done: grading the final staging against the acceptance checklist (about a minute)...");
      try {
        grade = await gradeRun({ repoPath, ref: "refs/als-recorder/staging", log });
        log(`grade: ${grade.passed}/${grade.total} checks passed`);
        for (const c of grade.checks.filter((x) => x.ok === false)) log(`  FAIL  ${c.name}: ${String(c.detail).slice(0, 160)}`);
        log(`  still manual: ${grade.notAutomated[0]}`);
      } catch (err) {
        grade = { error: err instanceof Error ? err.message : String(err), gradedAt: new Date().toISOString() };
        log(`grading failed: ${grade.error}`);
      }
      lastPush = 0; // push the grade now
    }

    // 5. Write and publish.
    const files = {
      "summary.json": JSON.stringify({ ...summary, workStartedAt, goSignalAt: wentAt?.toISOString() ?? null, updatedAt: new Date().toISOString() }, null, 1),
      "usage.json": JSON.stringify(exported),
      "git.json": JSON.stringify({ merges, staging, cards }, null, 1),
      "run-log-row.txt": `${runLogRow({ scenario: v.scenario, arm: v.arm, person: v.person, summary, unscripted })}\n`,
      "als-output.txt": alsText,
      "verdict.json": JSON.stringify(verdict, null, 1),
      ...(grade ? { "grade.json": JSON.stringify(grade, null, 1) } : {}),
    };
    const stable = hash(Object.entries(files).filter(([k]) => k !== "summary.json").map(([, c]) => c).join("\u0000") + (summary.firstEditAt ?? "") + (workStartedAt ?? "") + (wentAt ?? ""));
    const due = Date.now() - lastPush > 60_000;
    if (stable !== lastHash && (due || newlyStarted || newlyEditing || newlyWorking || wentAt)) {
      for (const [name, content] of Object.entries(files)) await writeFile(join(myDir, name), content);
      await writeFile(join(runDir, `verdict-seen-by-${v.role}.json`), files["verdict.json"]);
      await publish(dataDir, `eval-data: ${runId} ${v.role} (${v.person})`, push, log);
      lastHash = stable;
      lastPush = Date.now();
    }

    const line = verdict.complete
      ? verdict.ok ? "VALID RUN" : `INVALID RUN: ${verdict.problems.join("; ")}`
      : verdict.problems.length ? `so far: ${verdict.problems.join("; ")}` : "in progress";
    if (line !== lastVerdictLine) {
      lastVerdictLine = line;
      log(`verdict: ${line}`);
      for (const w of verdict.warnings) log(`  warning: ${w}`);
    }
    return { summary, verdict };
  };

  let stop = false;
  process.on("SIGINT", () => { stop = true; });
  process.on("SIGTERM", () => { stop = true; });
  const idleMs = Number(v["idle-exit-minutes"]) * 60_000;
  for (;;) {
    let result;
    try {
      result = await tick();
    } catch (err) {
      log(`snapshot failed (will retry): ${err instanceof Error ? err.message : String(err)}`);
    }
    if (v.once) return 0;
    const finished = result?.verdict.complete && Date.now() - lastEventSeen > idleMs && (!gradeEnabled || gradeTried);
    if (stop || finished) {
      lastHash = "";
      lastPush = 0;
      await tick().catch(() => {});
      log(stop ? "stopped; final snapshot pushed." : "run complete and idle; final snapshot pushed. You can close this window.");
      return 0;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
