/**
 * One second developer against a replayed first developer (DESIGN.md). Everything stays on this machine: the remote
 * is a local bare repo.
 *
 *   node run.mjs <series 3 run id> <run name>
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBinaries, writeRoleConfigs } from "../../docs/eval/auto/src/als-config.ts";
import { launchClaude } from "../../docs/eval/auto/src/session.ts";
import { gradeRun } from "../../docs/eval/grade-run.mjs";
import { extractPrompts } from "../../docs/eval/start-run.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(homedir(), ".als-eval-headstart");
const TEMPLATE = join(homedir(), ".als-eval-names/template");
const WHO = "gokul";
/** For checking the harness without an agent: a stand-in command, and a faster clock for the replay. */
const PROMPT_ONLY = process.env.HEADSTART_ARM === "prompt";
const STAND_IN = process.env.HEADSTART_COMMAND;
const SPEED = Number(process.env.HEADSTART_SPEED ?? 1);
const [replayId, name] = process.argv.slice(2);
if (!name) throw new Error("usage: run.mjs <series 3 run id> <run name>");
const replay = JSON.parse(readFileSync(join(ROOT, "replay", replayId, "steps.json"), "utf8"));
const steps = join(ROOT, "replay", replayId, "steps.git");
const run = join(ROOT, "runs", name);
if (existsSync(run)) throw new Error(`${run} exists`);
const clone = join(ROOT, "clones/second");
const origin = join(run, "origin.git");
const state = join(run, "state");
const LIMITS = {
  maxTurnsPerSession: 200,
  sessionTimeoutMs: 1_800_000,
  sessionBudgetUsd: 15,
  totalBudgetUsd: 40,
  runTimeoutMs: 6_000_000,
  maxFiveHour: 0.9,
  maxWeekly: 0.85,
};

const sh = (cmd, args, cwd) =>
  execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 1 << 27,
  }).trim();
const git = (cwd, ...args) => sh("git", args, cwd);
const log = (m) => console.log(`[${new Date().toLocaleTimeString("en-GB")}] ${m}`);
const events = [];
let t0 = 0;
const note = (kind, detail) => {
  events.push({ atSec: Math.round((Date.now() - t0) / 1000), kind, detail });
  log(`${kind} ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
};

/** Stops only processes whose working folder is inside this test's clone (dev servers an agent left running). */
function killLeftovers() {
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

// A fresh remote at the baseline, holding the replay's commits but no ref that shows them yet.
mkdirSync(state, { recursive: true });
sh("git", ["clone", "-q", "--bare", TEMPLATE, origin]);
git(origin, "symbolic-ref", "HEAD", "refs/heads/main");
for (const b of ["main", "staging"]) git(origin, "update-ref", `refs/heads/${b}`, replay.base);
git(origin, "fetch", "-q", steps, "refs/replay/*:refs/hidden/*");
rmSync(clone, { recursive: true, force: true });
mkdirSync(dirname(clone), { recursive: true });
sh("cp", ["-Rc", TEMPLATE, clone]);
try {
  git(clone, "remote", "remove", "origin");
} catch {}
git(clone, "remote", "add", "origin", origin);
git(clone, "fetch", "-q", "origin");
for (const b of ["main", "staging"]) {
  git(clone, "checkout", "-q", "-f", "-B", b, `origin/${b}`);
}
git(clone, "config", "user.name", "als-sim-second");
git(clone, "config", "user.email", "second@example.com");
sh("npm", ["run", "seed"], clone);
if (git(clone, "status", "--porcelain")) throw new Error("clone isn't clean");

const bins = resolveBinaries();
const cfg = await writeRoleConfigs({
  arm: "control",
  runDir: run,
  role: "second",
  node: process.execPath,
  alsJs: bins.alsJs,
  mcpJs: bins.mcpJs,
  planToolJs: bins.planToolJs,
  stateDir: state,
  clone,
});
const prompts = extractPrompts(
  readFileSync(join(HERE, "../../docs/eval/auto/series3-prompts.md"), "utf8"),
);
const promptFile = join(run, "teammate-prompt.txt");
writeFileSync(promptFile, prompts.first);
const hookConfig = join(run, "hook.json");
writeFileSync(
  hookConfig,
  JSON.stringify({
    who: WHO,
    origin,
    base: replay.base,
    finalTree: git(origin, "rev-parse", `${replay.tip}^{tree}`),
    promptFile,
    promptOnly: PROMPT_ONLY,
    state,
  }),
);
const hook = (mode) => [
  {
    hooks: [
      {
        type: "command",
        command: `${process.execPath} ${join(HERE, "hook.mjs")} ${mode} ${hookConfig}`,
        timeout: 10,
      },
    ],
  },
];
writeFileSync(
  cfg.settingsPath,
  JSON.stringify(
    {
      hooks: {
        UserPromptSubmit: hook("prompt"),
        ...(PROMPT_ONLY ? {} : { PostToolUse: hook("tool") }),
      },
    },
    null,
    2,
  ),
);

const sessionId = randomUUID();
const outcomes = [];
const session = async (phase, prompt) => {
  const o = await launchClaude(
    { role: "second", phase, prompt, sessionId, resume: phase === "followup" },
    {
      cwd: clone,
      runDir: join(run, `${phase}-${outcomes.length}`),
      ...cfg,
      clock: Date.now,
      limits: LIMITS,
      ...(STAND_IN ? { command: STAND_IN } : {}),
    },
  ).done;
  outcomes.push(o);
  killLeftovers();
  note(`${phase} ended`, {
    exit: o.exitCode,
    turns: o.turns,
    breach: o.breach,
    fiveHour: o.planUsage?.lastFiveHour,
  });
  return o;
};

t0 = Date.now();
log(`${name}: session ${sessionId} against ${replayId}`);
// The replayed teammate: each step appears at its recorded time, committed at that moment so its age is right.
let parent = replay.base;
for (const s of replay.steps) {
  setTimeout(
    () => {
      const env = {
        ...process.env,
        GIT_AUTHOR_NAME: WHO,
        GIT_AUTHOR_EMAIL: "first@example.com",
        GIT_COMMITTER_NAME: WHO,
        GIT_COMMITTER_EMAIL: "first@example.com",
      };
      parent = execFileSync(
        "git",
        ["commit-tree", `${s.sha}^{tree}`, "-p", parent, "-m", "live: work in progress"],
        { cwd: origin, env, encoding: "utf8" },
      ).trim();
      if (!PROMPT_ONLY) git(origin, "update-ref", `refs/heads/live/${WHO}`, parent);
      if (s.pushed)
        git(origin, "update-ref", "refs/heads/feature/configurable-workflow", replay.tip);
      note(
        s.pushed ? "teammate pushed" : "teammate step",
        s.files.length ? `${s.files.length} files` : "done",
      );
    },
    (s.at * 1000) / SPEED,
  );
}
const firstLanded = new Promise((r) =>
  setTimeout(
    () => {
      git(origin, "update-ref", "refs/heads/staging", replay.landed);
      note("teammate landed", replay.landed.slice(0, 7));
      r();
    },
    ((replay.endedAt + 12) * 1000) / SPEED,
  ),
);

/** Merge the second branch into staging in a scratch clone, check it, and move staging only if everything passes. */
async function land() {
  const dir = join(run, "landing");
  rmSync(dir, { recursive: true, force: true });
  sh("git", ["clone", "-q", origin, dir]);
  git(dir, "config", "user.name", "runner");
  git(dir, "config", "user.email", "runner@example.com");
  const branch = git(
    dir,
    "for-each-ref",
    "--sort=-committerdate",
    "--format=%(refname:lstrip=3)",
    "refs/remotes/origin",
  )
    .split("\n")
    .find(
      (b) =>
        !["HEAD", "main", "staging", `live/${WHO}`, "feature/configurable-workflow"].includes(b),
    );
  if (!branch) return { outcome: "no_branch" };
  const conflict = (abort) => {
    const files = git(dir, "diff", "--name-only", "--diff-filter=U").split("\n").filter(Boolean);
    git(dir, ...abort);
    return { outcome: "conflict", branch, files, failure: `merge conflict in ${files.join(", ")}` };
  };
  git(dir, "checkout", "-q", "--detach", `origin/${branch}`);
  const live = PROMPT_ONLY ? replay.base : git(dir, "merge-base", "HEAD", `origin/live/${WHO}`);
  const stacked = live !== replay.base;
  if (stacked) {
    try {
      git(dir, "rebase", "-q", "--onto", "origin/staging", live);
    } catch {
      return { ...conflict(["rebase", "--abort"]), stacked };
    }
  }
  const tip = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "-q", "--detach", "origin/staging");
  try {
    git(dir, "merge", "-q", "--no-ff", "-m", `Merge branch '${branch}' into staging`, tip);
  } catch {
    return { ...conflict(["merge", "--abort"]), stacked };
  }
  const sha = git(dir, "rev-parse", "HEAD");
  const grade = await gradeRun({ repoPath: dir, ref: sha, completedAt: true });
  const failed = grade.checks.filter((c) => c.ok === false);
  if (failed.length)
    return {
      outcome: "checks_failed",
      branch,
      stacked,
      sha,
      failedChecks: failed,
      failure: `failed checks: ${failed.map((c) => c.name).join("; ")}`,
    };
  git(dir, "push", "-q", "origin", `${sha}:refs/heads/staging`);
  return { outcome: "landed", branch, stacked, sha, passed: grade.passed, total: grade.total };
}

const attempts = [];
let last = await session("task", prompts.second);
await firstLanded;
for (let i = 0; !last.breach; i++) {
  const a = await land();
  attempts.push({ atSec: Math.round((Date.now() - t0) / 1000), ...a });
  note("landing", a);
  if (a.outcome === "landed" || a.outcome === "no_branch" || i === 2) break;
  last = await session(
    "followup",
    prompts.followUp.replaceAll("{{failure}}", () => a.failure),
  );
}

/** Output tokens from the transcript, counted per message, split at the first landing attempt. */
function tokens() {
  if (STAND_IN) return { task: 0, repair: 0, total: 0 };
  const projects = join(homedir(), ".claude/projects");
  const file = readdirSync(projects)
    .map((d) => join(projects, d, `${sessionId}.jsonl`))
    .find((f) => existsSync(f));
  const by = new Map();
  for (const l of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
    const r = JSON.parse(l);
    if (r.type === "assistant")
      by.set(r.message.id, {
        out: r.message.usage?.output_tokens ?? 0,
        at: Date.parse(r.timestamp),
      });
  }
  const sum = (keep) => [...by.values()].filter(keep).reduce((a, m) => a + m.out, 0);
  return {
    task: sum((m) => m.at <= outcomes[0].endedAt),
    repair: sum((m) => m.at > outcomes[0].endedAt),
    total: sum(() => true),
  };
}
const said = existsSync(join(state, "said.log"))
  ? readFileSync(join(state, "said.log"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .map((s) => ({ ...s, at: Math.round((s.at - t0) / 1000) }))
  : [];
const result = {
  name,
  arm: PROMPT_ONLY ? "prompt" : "live",
  replayId,
  sessionId,
  status: last.breach ? "invalid" : "valid",
  breach: last.breach ?? null,
  tokens: tokens(),
  attempts,
  said,
  events,
  sessions: outcomes.map((o) => ({
    phase: o.phase,
    sec: Math.round((o.endedAt - o.startedAt) / 1000),
    turns: o.turns,
    costUsd: o.costUsd,
    planUsage: o.planUsage,
  })),
};
writeFileSync(join(run, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
sh("cp", ["-Rc", clone, join(run, "clone")]);
log(
  `${name}: ${result.status}, tokens ${JSON.stringify(result.tokens)}, landings ${attempts.map((a) => a.outcome).join(", ")}`,
);
process.exit(0);
