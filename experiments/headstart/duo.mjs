/**
 * One sitting of two simulated people (DUO.md). Both agents are live; the remote is a local bare repo behind a delay.
 *
 *   node duo.mjs <tuning|final> <without|with> <sitting name> [round,round,...]
 *
 * Environment, to check the harness without an agent: DUO_COMMAND (a stand-in for claude), DUO_NO_CHECKS=1, DUO_ROOT,
 * DUO_SPEED (divides the waits).
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBinaries, writeRoleConfigs } from "../../docs/eval/auto/src/als-config.ts";
import { launchClaude } from "../../docs/eval/auto/src/session.ts";
import { gradeExport, withApi } from "../../docs/eval/grade-run.mjs";
import { accept } from "./accept.mjs";
import { acceptFinal } from "./duo-accept.mjs";
import { readSession } from "./duo-usage.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.DUO_ROOT ?? join(homedir(), ".als-eval-headstart/duo");
const ALS = join(HERE, "../../packages/cli/dist/index.js");
const SPEED = Number(process.env.DUO_SPEED ?? 1);
const NETWORK_S = 0.7;
const MAX_WEEK = 0.88;
const BASES = {
  tuning: join(homedir(), ".als-eval-names/template"),
  final: join(homedir(), ".als-eval-headstart/step3/base"),
};
/** Who starts, and how many seconds later the other one does. Each person starts two rounds. */
const ROUNDS = [
  { name: "unrelated", first: "joe", gap: 20, step1: null },
  { name: "dependent", first: "gokul", gap: 45, step1: "late" },
  { name: "clash", first: "joe", gap: 30, step1: "clash" },
  { name: "duplicate", first: "gokul", gap: 30, step1: "duplicate" },
];
const PEOPLE = ["gokul", "joe"];
const LIMITS = {
  maxTurnsPerSession: 200,
  sessionTimeoutMs: 1_800_000,
  sessionBudgetUsd: 15,
  totalBudgetUsd: 40,
  runTimeoutMs: 6_000_000,
  maxFiveHour: 0.97,
  maxWeekly: 0.9,
};

const [set, arm, name, only] = process.argv.slice(2);
if (!BASES[set] || !["without", "with"].includes(arm) || !/^[\w-]+$/.test(name ?? ""))
  throw new Error("usage: duo.mjs <tuning|final> <without|with> <name> [round,...]");
const rounds = ROUNDS.filter((r) => !only || only.split(",").includes(r.name));

const blocks = (file) => {
  const md = readFileSync(join(HERE, file), "utf8");
  return (heading) => {
    const start = md.indexOf(`### ${heading}\n`);
    if (start < 0) throw new Error(`no ticket "${heading}"`);
    const open = md.indexOf("```text\n", start) + 8;
    return md.slice(open, md.indexOf("\n```", open));
  };
};
const ticket = blocks("duo-tickets.md");
const step1 = blocks("step1-tasks.md");
function request(round, which) {
  if (set === "tuning" && round.step1) return step1(`${round.step1} ${which}`);
  return `${ticket(`${set} ${round.name} ${which}`)}\n\n${ticket("closing")}`;
}
const GO_AHEAD = "That's a different job. Please go ahead and build it.";
const followUp = (failure) =>
  `Your branch no longer works with staging: ${failure}. Bring your branch up to date with staging, make everything work together, and push it again.`;

const run = join(ROOT, "runs", name);
if (existsSync(run)) throw new Error(`${run} exists`);
// Agents see this path, so it says nothing about the test.
const place = join(ROOT, "work", randomUUID().slice(0, 6));
const origin = join(place, "remote/team/tasklane.git");
const cloneOf = (who) => join(place, who, "tasklane");
const sh = (cmd, args, cwd, opts = {}) =>
  execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: 1 << 27,
    ...opts,
  }).trim();
const git = (cwd, ...args) => sh("git", args, cwd);
const tryGit = (cwd, ...args) => {
  try {
    return git(cwd, ...args);
  } catch {
    return null;
  }
};
const wait = (s) => new Promise((r) => setTimeout(r, (s * 1000) / SPEED));
const t0 = Date.now();
const at = () => Math.round((Date.now() - t0) / 1000);
const log = (m) => console.log(`[${new Date().toLocaleTimeString("en-GB")}] ${name} ${at()}s ${m}`);

/** The Mac sleeping mid-run breaks the timing: a one-second timer that comes more than 20 s late. */
let slept = 0;
let tick = Date.now();
setInterval(() => {
  const gap = Date.now() - tick - 1000;
  if (gap > 20_000) slept += Math.round(gap / 1000);
  tick = Date.now();
}, 1000).unref();

/** Stops only processes whose working folder is inside this person's clone (dev servers an agent left running). */
function killLeftovers(clone) {
  let out = "";
  try {
    out = sh("lsof", ["-a", "-d", "cwd", "-Fpn"]);
  } catch (e) {
    out = e.stdout ?? "";
  }
  let pid = 0;
  for (const l of out.split("\n")) {
    if (l[0] === "p") pid = Number(l.slice(1));
    else if (l[0] === "n" && l.slice(1).startsWith(clone) && pid !== process.pid) {
      try {
        process.kill(pid);
      } catch {}
    }
  }
}

function setUp() {
  mkdirSync(dirname(origin), { recursive: true });
  mkdirSync(run, { recursive: true });
  sh("git", ["clone", "-q", "--bare", BASES[set], origin]);
  for (const ref of git(origin, "for-each-ref", "--format=%(refname)").split("\n"))
    if (!["refs/heads/main", "refs/heads/staging"].includes(ref))
      git(origin, "update-ref", "-d", ref);
  git(origin, "symbolic-ref", "HEAD", "refs/heads/main");
  if (!tryGit(origin, "rev-parse", "--verify", "refs/heads/main"))
    git(origin, "branch", "main", "staging");
  // git@git.test:team/tasklane.git, reached through a stand-in for ssh that only adds the delay.
  const ssh = join(place, "remote/ssh.sh");
  writeFileSync(
    ssh,
    `#!/bin/sh\nfor last; do :; done\nsleep ${NETWORK_S}\ncd "${join(place, "remote")}" && exec sh -c "$last"\n`,
    { mode: 0o755 },
  );
  for (const who of PEOPLE) {
    const clone = cloneOf(who);
    mkdirSync(dirname(clone), { recursive: true });
    sh("cp", ["-Rc", BASES[set], clone]);
    rmSync(join(clone, ".git"), { recursive: true, force: true });
    git(clone, "init", "-q", "-b", "staging");
    git(clone, "config", "user.name", who);
    git(clone, "config", "user.email", `${who}@example.com`);
    git(clone, "config", "core.sshCommand", ssh);
    git(clone, "config", "ssh.variant", "simple");
    git(clone, "remote", "add", "origin", "git@git.test:team/tasklane.git");
    git(clone, "fetch", "-q", "origin");
    git(clone, "remote", "set-head", "origin", "main");
    git(clone, "reset", "-q", "--mixed", "origin/staging");
    git(clone, "checkout", "-q", "-f", "-B", "staging", "--track", "origin/staging");
    git(clone, "branch", "-q", "--track", "main", "origin/main");
    sh("npm", ["run", "seed"], clone);
    if (arm === "with")
      sh(
        process.execPath,
        [ALS, "headstart", "on", "--login", who, "--repo-root", clone],
        clone,
        {},
      );
    if (git(clone, "status", "--porcelain")) throw new Error(`${who}'s clone isn't clean`);
  }
}

/** One landing at a time, like a merge queue. */
let queue = Promise.resolve();
const inTurn = (fn) => {
  const mine = queue.then(fn);
  queue = mine.catch(() => {});
  return mine;
};

/** The branch this person pushed that isn't in staging: the newest one their clone and origin agree on. */
function pushedBranch(who) {
  const own = git(
    cloneOf(who),
    "for-each-ref",
    "--sort=-committerdate",
    "--format=%(refname:lstrip=2) %(objectname)",
    "refs/heads",
  )
    .split("\n")
    .map((l) => l.split(" "));
  for (const [branch, sha] of own) {
    if (["main", "staging"].includes(branch)) continue;
    if (tryGit(origin, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`) !== sha)
      continue;
    const base = git(origin, "merge-base", "staging", sha);
    const same = tryGit(origin, "diff", "--quiet", base, sha) !== null;
    if (!same) return { branch, sha };
  }
  return null;
}

/** Merge the branch into staging in a scratch clone, check it, and move staging only if everything passes. */
async function land(who, round, landedInRound, tried) {
  const work = pushedBranch(who);
  if (!work || tried.includes(work.sha)) return { outcome: "no_work", branch: work?.branch };
  const { branch, sha: tip } = work;
  const dir = join(run, `landing-${round.name}-${who}`);
  rmSync(dir, { recursive: true, force: true });
  sh("git", ["clone", "-q", origin, dir]);
  git(dir, "config", "user.name", who);
  git(dir, "config", "user.email", `${who}@example.com`);
  git(dir, "checkout", "-q", "--detach", "origin/staging");
  try {
    git(dir, "merge", "-q", "--no-ff", "-m", `Merge branch '${branch}' into staging`, tip);
  } catch {
    const files = git(dir, "diff", "--name-only", "--diff-filter=U").split("\n").filter(Boolean);
    const failure = `merge conflict in ${files.join(", ")}`;
    return { outcome: "conflict", branch, sha: tip, files, failure };
  }
  const sha = git(dir, "rev-parse", "HEAD");
  if (!process.env.DUO_NO_CHECKS) {
    // What a pair promises together can only be asked of the second one. A duplicate is whole with one.
    const whole = landedInRound.length > 0 || round.name === "duplicate";
    const grade = await gradeExport({ repoPath: dir, ref: sha }, async (g) => {
      if (!g.installed || !whole) return;
      const check = (url) =>
        set === "final"
          ? acceptFinal(round.name, url)
          : round.step1
            ? accept(round.step1, url)
            : [];
      const r = await withApi(g.work, check);
      for (const c of r.value ?? [{ name: "The API answers", ok: false, detail: r.detail }])
        g.add("accept", c.name, c.ok, c.detail);
    });
    const failed = grade.checks.filter((c) => c.ok === false);
    if (failed.length) {
      const failure = `failed checks: ${failed.map((c) => c.name).join("; ")}`;
      return { outcome: "checks_failed", branch, sha: tip, failedChecks: failed, failure };
    }
  }
  git(dir, "push", "-q", "origin", `${sha}:refs/heads/staging`);
  rmSync(dir, { recursive: true, force: true });
  return { outcome: "landed", branch, sha: tip };
}

let week = 0;
/** One person's job in one round: the session, and whatever it takes to get it landed. */
async function job(who, round, which, landedInRound) {
  const clone = cloneOf(who);
  const sessionId = randomUUID();
  const dir = join(run, `${round.name}-${who}`);
  const bins = resolveBinaries();
  const cfg = await writeRoleConfigs({
    arm: "control",
    runDir: dir,
    role: who,
    node: process.execPath,
    alsJs: bins.alsJs,
    mcpJs: bins.mcpJs,
    planToolJs: bins.planToolJs,
    stateDir: join(dir, "state"),
    clone,
  });
  // The arm is only what `als headstart on` put in the clone.
  writeFileSync(cfg.settingsPath, "{}");
  const outcomes = [];
  const say = async (phase, prompt) => {
    const o = await launchClaude(
      { role: who, phase, prompt, sessionId, resume: outcomes.length > 0 },
      {
        cwd: clone,
        runDir: join(dir, `${outcomes.length}-${phase}`),
        ...cfg,
        clock: Date.now,
        limits: LIMITS,
        ...(process.env.DUO_COMMAND ? { command: process.env.DUO_COMMAND } : {}),
      },
    ).done;
    outcomes.push(o);
    week = Math.max(week, o.planUsage?.lastSevenDay ?? 0);
    killLeftovers(clone);
    log(
      `${round.name} ${who} ${phase}: ${Math.round((o.endedAt - o.startedAt) / 1000)}s, ${o.turns} turns${o.breach ? `, STOPPED: ${JSON.stringify(o.breach)}` : ""}`,
    );
    return o;
  };

  const startedAt = Date.now();
  let last = await say("task", request(round, which));
  let wrongStops = 0;
  if (!last.breach && !pushedBranch(who) && round.name !== "duplicate") {
    wrongStops++;
    last = await say("goahead", GO_AHEAD);
  }
  const attempts = [];
  while (!last.breach) {
    const tried = attempts.map((a) => a.sha);
    const a = await inTurn(async () => {
      const landing = await land(who, round, landedInRound, tried);
      if (landing.outcome === "landed") landedInRound.push(who);
      return landing;
    });
    attempts.push({ atSec: at(), ...a });
    log(`${round.name} ${who} landing: ${a.outcome}${a.failure ? ` (${a.failure})` : ""}`);
    if (["landed", "no_work"].includes(a.outcome) || attempts.length === 3) break;
    last = await say("followup", followUp(a.failure));
  }
  const outcome = attempts.at(-1)?.outcome ?? "stopped";
  return {
    who,
    which,
    sessionId,
    startedAt,
    endedAt: Date.now(),
    outcome,
    right: outcome === "landed" || (outcome === "no_work" && round.name === "duplicate"),
    wrongStops,
    messages: outcomes.length,
    attempts,
    breach: last.breach ?? null,
    sessions: outcomes.map((o) => ({
      phase: o.phase,
      startedAt: o.startedAt,
      sec: Math.round((o.endedAt - o.startedAt) / 1000),
      turns: o.turns,
      costUsd: o.costUsd,
    })),
    ...readSession(sessionId),
  };
}

setUp();
log(`${set}, ${arm}, in ${place}`);
const result = { name, set, arm, place, startedAt: t0, rounds: [] };
const save = (status) =>
  writeFileSync(
    join(run, "result.json"),
    `${JSON.stringify({ ...result, status, slept, week }, null, 2)}\n`,
  );
for (const round of rounds) {
  const second = PEOPLE.find((p) => p !== round.first);
  const landed = [];
  const start = Date.now();
  const jobs = await Promise.all([
    job(round.first, round, "first", landed),
    wait(round.gap).then(() => job(second, round, "second", landed)),
  ]);
  const sec = Math.round((Date.now() - start) / 1000);
  // A duplicate has to exist once: at least one of the two landed.
  const right = jobs.every((j) => j.right) && landed.length > 0;
  result.rounds.push({ round: round.name, sec, right, landed, jobs });
  log(`${round.name} done in ${sec}s, ${right ? "right" : "WRONG"}`);
  const broken = jobs.some((j) => j.breach);
  save(broken ? "invalid" : slept ? "slept" : "valid");
  if (broken || week >= MAX_WEEK) break;
}
const whole = result.rounds.length === rounds.length;
if (!whole) save("invalid");
sh("git", ["clone", "-q", "--mirror", origin, join(run, "origin.git")]);
log(`finished, ${whole ? "whole" : "NOT whole"}, week at ${Math.round(week * 100)}%`);
process.exit(whole ? 0 : 1);
