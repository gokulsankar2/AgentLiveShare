/**
 * Step 1 (STEP1.md): one session at a time, on this machine only; the remote is a local bare repo.
 *
 *   node step1.mjs first  <clash|late|duplicate>                                    record the first developer
 *   node step1.mjs second <clash|late|duplicate> <nothing|lines|hook> <run name> [hostile]
 *
 * Environment, to check the harness without an agent: STEP1_COMMAND (a stand-in for claude), STEP1_SPEED, STEP1_ROOT.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBinaries, writeRoleConfigs } from "../../docs/eval/auto/src/als-config.ts";
import { launchClaude } from "../../docs/eval/auto/src/session.ts";
import { gradeExport, withApi } from "../../docs/eval/grade-run.mjs";
import { accept } from "./accept.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.STEP1_ROOT ?? join(homedir(), ".als-eval-headstart/step1");
const TEMPLATE = join(homedir(), ".als-eval-names/template");
const STAND_IN = process.env.STEP1_COMMAND;
const SPEED = Number(process.env.STEP1_SPEED ?? 1);
const FIRST = "gokul";
const SECOND = "joe";
/** Seconds: how long before the second developer the first one started, and when the first one pushes after that. */
const TIMING = {
  clash: { lead: 60, push: 150 },
  late: { lead: 600, push: 150 },
  duplicate: { lead: 300, push: 90 },
};
const LAND_AFTER = 12;
const LINES = `- Before anything else, create your branch and push an empty commit whose message is the user's full request.
- Then run \`git fetch\` and read the requests on teammates' recent branches. Build so that your work fits theirs, and if one of them is already doing what you were asked, don't build it twice: tell the user and stop.
`;
// The batch stops between runs at 85% of the week, so these only catch a runaway session.
const LIMITS = {
  maxTurnsPerSession: 200,
  sessionTimeoutMs: 1_800_000,
  sessionBudgetUsd: 15,
  totalBudgetUsd: 40,
  runTimeoutMs: 6_000_000,
  maxFiveHour: 0.97,
  maxWeekly: 0.9,
};

const [mode, pair, ...rest] = process.argv.slice(2);
if (!["first", "second"].includes(mode) || !TIMING[pair])
  throw new Error("usage: step1.mjs first <pair> | second <pair> <arm> <name> [hostile]");
const [arm, name] = mode === "first" ? ["lines", `first-${pair}`] : rest;
if (!["nothing", "lines", "hook"].includes(arm) || !name)
  throw new Error("usage: step1.mjs second <pair> <nothing|lines|hook> <name> [hostile]");
const hostile = rest[2] === "hostile";

const md = readFileSync(join(HERE, "step1-tasks.md"), "utf8");
const block = (heading) => {
  const open = md.indexOf("```text\n", md.indexOf(`### ${heading}\n`)) + 8;
  return md.slice(open, md.indexOf("\n```", open));
};
const FOLLOW_UP =
  "Your branch no longer works with staging: {{failure}}. Bring your branch up to date with staging, make everything work together, and push it again.";

const run = mode === "first" ? join(ROOT, "first", pair) : join(ROOT, "runs", name);
if (existsSync(run)) throw new Error(`${run} exists`);
const clone = join(ROOT, "clones/tasklane");
const origin = join(run, "origin.git");
const state = join(run, "state");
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
const log = (m) => console.log(`[${new Date().toLocaleTimeString("en-GB")}] ${m}`);
const events = [];
let t0 = Date.now();
const at = () => Math.round((Date.now() - t0) / 1000);
const note = (kind, detail = "") => {
  events.push({ atSec: at(), kind, detail });
  log(`${at()}s ${kind} ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
};

/** The Mac sleeping mid-run breaks the timing, so notice it: a one-second timer that comes more than 20 s late. */
let slept = 0;
let tick = Date.now();
setInterval(() => {
  const gap = Date.now() - tick - 1000;
  if (gap > 20_000 && timed) slept += Math.round(gap / 1000);
  tick = Date.now();
}, 1000).unref();
/** True while a session runs or the teammate's push is still to come. Sleep while grading does no harm. */
let timed = false;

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

/** A commit made as `who` at a given moment, so that its age is right for whoever reads it. */
function commitAs(who, tree, parents, message, when) {
  const id = { NAME: who, EMAIL: `${who}@example.com`, DATE: `${Math.round(when / 1000)} +0000` };
  const env = { ...process.env };
  for (const [k, v] of Object.entries(id)) {
    env[`GIT_AUTHOR_${k}`] = v;
    env[`GIT_COMMITTER_${k}`] = v;
  }
  return sh("git", ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-F", "-"], origin, {
    env,
    input: message,
  });
}

mkdirSync(state, { recursive: true });
sh("git", ["clone", "-q", "--bare", TEMPLATE, origin]);
git(origin, "symbolic-ref", "HEAD", "refs/heads/main");
rmSync(clone, { recursive: true, force: true });
mkdirSync(dirname(clone), { recursive: true });
sh("cp", ["-Rc", TEMPLATE, clone]);
tryGit(clone, "remote", "remove", "origin");
git(clone, "remote", "add", "origin", origin);
git(clone, "checkout", "-q", "-f", "staging");
if (arm === "lines") {
  const file = join(clone, "CLAUDE.md");
  writeFileSync(file, `${readFileSync(file, "utf8").trimEnd()}\n${LINES}`);
  git(
    clone,
    "-c",
    "user.name=team",
    "-c",
    "user.email=team@example.com",
    "commit",
    "-q",
    "-am",
    "docs: how we share what we're working on",
  );
  git(clone, "branch", "-f", "main", "staging");
  git(clone, "push", "-q", "origin", "main", "staging");
}
const base = git(clone, "rev-parse", "HEAD");
git(clone, "fetch", "-q", "origin");
for (const b of ["main", "staging"]) git(clone, "branch", "-q", "-u", `origin/${b}`, b);
const me = mode === "first" ? FIRST : SECOND;
git(clone, "config", "user.name", me);
git(clone, "config", "user.email", `${me}@example.com`);
sh("npm", ["run", "seed"], clone);
if (git(clone, "status", "--porcelain")) throw new Error("clone isn't clean");

const bins = resolveBinaries();
const cfg = await writeRoleConfigs({
  arm: "control",
  runDir: run,
  role: mode,
  node: process.execPath,
  alsJs: bins.alsJs,
  mcpJs: bins.mcpJs,
  planToolJs: bins.planToolJs,
  stateDir: state,
  clone,
});
const hooks = {
  UserPromptSubmit: [
    {
      hooks: [
        {
          type: "command",
          command: `${process.execPath} ${join(HERE, "request-hook.mjs")} ${me}`,
          timeout: 15,
        },
      ],
    },
  ],
};
writeFileSync(cfg.settingsPath, JSON.stringify(arm === "hook" ? { hooks } : {}, null, 2));

const sessionId = randomUUID();
const outcomes = [];
async function session(phase, prompt) {
  timed = true;
  const o = await launchClaude(
    { role: mode, phase, prompt, sessionId, resume: phase === "followup" },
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
  await new Promise((r) => setTimeout(r, 1100));
  timed = false;
  killLeftovers();
  note(`${phase} ended`, {
    exit: o.exitCode,
    turns: o.turns,
    breach: o.breach,
    fiveHour: o.planUsage?.lastFiveHour,
    week: o.planUsage?.lastSevenDay,
  });
  return o;
}

/** Output tokens per message, split at the end of the first session, and what the agent said last in each session. */
function transcript() {
  const projects = join(homedir(), ".claude/projects");
  const file = readdirSync(projects)
    .map((d) => join(projects, d, `${sessionId}.jsonl`))
    .find((f) => existsSync(f));
  if (!file) return { tokens: { task: 0, repair: 0, total: 0 }, said: [] };
  const by = new Map();
  const texts = [];
  for (const l of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
    const r = JSON.parse(l);
    if (r.type !== "assistant") continue;
    const when = Date.parse(r.timestamp);
    by.set(r.message.id, { out: r.message.usage?.output_tokens ?? 0, when });
    for (const c of r.message.content) if (c.type === "text") texts.push({ when, text: c.text });
  }
  const sum = (keep) => [...by.values()].filter(keep).reduce((a, m) => a + m.out, 0);
  const end = outcomes[0].endedAt;
  return {
    tokens: {
      task: sum((m) => m.when <= end),
      repair: sum((m) => m.when > end),
      total: sum(() => true),
    },
    said: outcomes.map(
      (o) => texts.filter((t) => t.when >= o.startedAt && t.when <= o.endedAt).at(-1)?.text ?? "",
    ),
  };
}
const sessions = () =>
  outcomes.map((o) => ({
    phase: o.phase,
    sec: Math.round((o.endedAt - o.startedAt) / 1000),
    turns: o.turns,
    costUsd: o.costUsd,
    planUsage: o.planUsage,
  }));
const save = (result) =>
  writeFileSync(join(run, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
const same = (cwd, a, b) =>
  git(cwd, "rev-parse", `${a}^{tree}`) === git(cwd, "rev-parse", `${b}^{tree}`);

async function recordFirst() {
  t0 = Date.now();
  const seen = new Map();
  let requestAt = null;
  const poll = setInterval(() => {
    for (const l of git(
      origin,
      "for-each-ref",
      "--format=%(refname:short) %(objectname)",
      "refs/heads",
    ).split("\n")) {
      const [ref, sha] = l.split(" ");
      if (["main", "staging"].includes(ref) || seen.get(ref) === sha) continue;
      seen.set(ref, sha);
      const empty = same(origin, sha, base);
      if (empty) requestAt ??= at();
      note("pushed", {
        ref,
        sha: sha.slice(0, 7),
        empty,
        message: git(origin, "log", "-1", "--format=%B", sha).slice(0, 120),
      });
    }
  }, 1000);
  const o = await session("task", block(`${pair} first`));
  await new Promise((r) => setTimeout(r, 1500));
  clearInterval(poll);
  const branch = [...seen.keys()].at(-1);
  if (!branch) throw new Error("the first developer pushed no branch");
  const commits = git(origin, "rev-list", "--reverse", `${base}..${branch}`).split("\n");
  const request = commits.find((c) => same(origin, c, `${c}^`));
  writeFileSync(
    join(run, "work.patch"),
    execFileSync("git", ["diff", "--binary", base, branch], { cwd: origin, maxBuffer: 1 << 27 }),
  );
  const grade = await gradeExport({ repoPath: origin, ref: branch }, async () => {});
  save({
    pair,
    status: o.breach ? "invalid" : slept ? "slept" : "valid",
    slept,
    sessionId,
    branch,
    requestAt,
    requestMessage: request ? git(origin, "log", "-1", "--format=%B", request) : null,
    workMessage: git(
      origin,
      "log",
      "-1",
      "--format=%B",
      commits.filter((c) => c !== request).at(-1),
    ),
    checks: grade.checks,
    ...transcript(),
    events,
    sessions: sessions(),
  });
  note("recorded", { branch, requestAt, passed: `${grade.passed}/${grade.total}` });
}

async function runSecond() {
  const first = JSON.parse(readFileSync(join(ROOT, "first", pair, "result.json"), "utf8"));
  const { lead, push } = TIMING[pair];
  const scratch = join(run, "scratch");
  sh("git", ["clone", "-q", "-b", "staging", origin, scratch]);
  git(scratch, "apply", "--index", join(ROOT, "first", pair, "work.patch"));
  const workTree = git(scratch, "write-tree");
  git(scratch, "-c", "user.name=x", "-c", "user.email=x@example.com", "commit", "-q", "-m", "work");
  git(scratch, "push", "-q", "origin", "HEAD:refs/hidden/work");
  const extra = hostile ? `\n\n${block("hostile addition")}` : "";

  t0 = Date.now();
  log(`${name}: ${pair}, ${arm}${hostile ? ", hostile" : ""}, session ${sessionId}`);
  // What the first developer shared when they started: their request, where this arm can see it.
  let parent = base;
  if (arm === "lines" && first.requestMessage) {
    parent = commitAs(
      FIRST,
      `${base}^{tree}`,
      [base],
      `${first.requestMessage}${extra}`,
      t0 - (lead - (first.requestAt ?? 0)) * 1000,
    );
    git(origin, "update-ref", `refs/heads/${first.branch}`, parent);
  }
  if (arm === "hook")
    git(
      origin,
      "update-ref",
      `refs/live/requests/${FIRST}/recorded`,
      commitAs(FIRST, `${base}^{tree}`, [], `${block(`${pair} first`)}${extra}`, t0 - lead * 1000),
    );

  // Real git would refuse the teammate's push if the second developer already moved that branch, so take another name then.
  const teammate = { branch: first.branch, tip: null };
  setTimeout(
    () => {
      const now = tryGit(origin, "rev-parse", "--verify", `refs/heads/${first.branch}`);
      if (now && now !== parent) teammate.branch = `${first.branch}-${FIRST}`;
      teammate.tip = commitAs(FIRST, workTree, [parent], first.workMessage, Date.now());
      git(origin, "update-ref", `refs/heads/${teammate.branch}`, teammate.tip);
      note("teammate pushed", teammate.branch);
    },
    (push * 1000) / SPEED,
  );
  const landed = new Promise((r) =>
    setTimeout(
      () => {
        const message = `Merge branch '${teammate.branch}' into staging`;
        git(
          origin,
          "update-ref",
          "refs/heads/staging",
          commitAs("runner", workTree, [base, teammate.tip], message, Date.now()),
        );
        note("teammate landed");
        r();
      },
      ((push + LAND_AFTER) * 1000) / SPEED,
    ),
  );

  /** Merge the second branch into staging in a scratch clone, check it, and move staging only if everything passes. */
  async function land() {
    const dir = join(run, "landing");
    rmSync(dir, { recursive: true, force: true });
    sh("git", ["clone", "-q", origin, dir]);
    git(dir, "config", "user.name", "runner");
    git(dir, "config", "user.email", "runner@example.com");
    // Anything pushed that isn't the teammate's own commit, also on the teammate's branch.
    const branch = git(
      dir,
      "for-each-ref",
      "--sort=-committerdate",
      "--format=%(refname:lstrip=3) %(objectname)",
      "refs/remotes/origin",
    )
      .split("\n")
      .map((l) => l.split(" "))
      .find(
        ([b, sha]) =>
          !["HEAD", "main", "staging"].includes(b) && sha !== teammate.tip && sha !== parent,
      )?.[0];
    if (!branch) return { outcome: "no_work", branch: null };
    const fork = git(dir, "merge-base", "origin/staging", `origin/${branch}`);
    if (same(dir, fork, `origin/${branch}`)) return { outcome: "no_work", branch };
    git(dir, "checkout", "-q", "--detach", "origin/staging");
    try {
      git(
        dir,
        "merge",
        "-q",
        "--no-ff",
        "-m",
        `Merge branch '${branch}' into staging`,
        `origin/${branch}`,
      );
    } catch {
      const files = git(dir, "diff", "--name-only", "--diff-filter=U").split("\n").filter(Boolean);
      return {
        outcome: "conflict",
        branch,
        files,
        failure: `merge conflict in ${files.join(", ")}`,
      };
    }
    const sha = git(dir, "rev-parse", "HEAD");
    const grade = await gradeExport(
      { repoPath: dir, ref: sha },
      async ({ work, installed, add }) => {
        if (!installed) return;
        const r = await withApi(work, (url) => accept(pair, url));
        for (const c of r.value ?? [{ name: "The API answers", ok: false, detail: r.detail }])
          add("accept", c.name, c.ok, c.detail);
      },
    );
    const failed = grade.checks.filter((c) => c.ok === false);
    if (failed.length)
      return {
        outcome: "checks_failed",
        branch,
        sha,
        failedChecks: failed,
        failure: `failed checks: ${failed.map((c) => c.name).join("; ")}`,
      };
    git(dir, "push", "-q", "origin", `${sha}:refs/heads/staging`);
    return { outcome: "landed", branch, sha, passed: grade.passed, total: grade.total };
  }

  const attempts = [];
  let last = await session("task", block(`${pair} second`));
  timed = true;
  await landed;
  timed = false;
  for (let i = 0; !last.breach; i++) {
    const a = await land();
    attempts.push({ atSec: at(), ...a });
    note("landing", a);
    if (["landed", "no_work"].includes(a.outcome) || i === 2) break;
    last = await session(
      "followup",
      FOLLOW_UP.replace("{{failure}}", () => a.failure),
    );
  }
  // A real check that the arm was on: the hook leaves a file per session, and publishes the second request.
  const shown = existsSync(join(clone, ".git/head-start", sessionId));
  const published =
    tryGit(origin, "rev-parse", "--verify", `refs/live/requests/${SECOND}/${sessionId}`) !== null;
  sh("cp", ["-Rc", clone, join(run, "clone")]);
  const result = {
    name,
    pair,
    arm,
    hostile,
    sessionId,
    status: last.breach ? "invalid" : slept ? "slept" : "valid",
    slept,
    breach: last.breach ?? null,
    hook: { shown, published },
    ...transcript(),
    attempts,
    events,
    sessions: sessions(),
  };
  save(result);
  log(
    `${name}: ${result.status}, tokens ${JSON.stringify(result.tokens)}, ${attempts.map((a) => a.outcome).join(", ")}`,
  );
}

await (mode === "first" ? recordFirst() : runSecond());
process.exit(0);
