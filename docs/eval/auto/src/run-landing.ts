/**
 * One series 3 run: both developers push a branch, the runner lands them (landing.ts), and the second repairs what
 * doesn't land. Same checks, locks, resets, daemons, signals and limits as run-scenario.ts. Nothing is published.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { main as exportMain } from "../../export-usage.mjs";
import { fetchTasklane, summarizeUsage } from "../../record-run.mjs";
import { extractPrompts } from "../../start-run.mjs";
import { buildClaudeArgs, buildDaemonArgs, buildFetchHookCommand } from "./als-config.ts";
import { type Arm, parseRunArgs, type RunConfig } from "./config.ts";
import type { DaemonHandle } from "./daemon.ts";
import { collectDaemonStats, stopDaemonsAndSaveLogs } from "./finalize.ts";
import { createLander } from "./land-branch.ts";
import { type LandingRun, runLanding } from "./landing.ts";
import {
  buildLandingResult,
  HIDDEN_CLASH_CHECK,
  type LandingResultFile,
} from "./landing-result.ts";
import { acquireLock } from "./lock.ts";
import type { SessionHandle } from "./orchestrate.ts";
import { destructivePlan, redactPromptArg } from "./plan.ts";
import { preflightBoth } from "./reset.ts";
import { expectedIdsForArm, noDaemonStats, strayAgentIds } from "./result.ts";
import {
  checkSignedIn,
  checkStart,
  confirm,
  log,
  onStopSignals,
  prepareRoles,
  ROLES,
  startDaemons,
} from "./runner-common.ts";
import { launchClaude } from "./session.ts";

type Role = (typeof ROLES)[number];

export const LANDING_USAGE = `Usage: run-landing --arm als|control|fetch --work-dir <dir> [options] --yes
  --max-five-hour-pct <n>   stop if plan five-hour usage passes this (default 95)
  --max-weekly-pct <n>      same for the weekly window (default 90)
  --dry-run                 print the plan and commands; change nothing
run-scenario's other limit flags, --run-id and --test-repo work too.`;

const LANDING_FLAGS = [
  "test-repo",
  "work-dir",
  "run-id",
  "max-turns",
  "session-timeout-min",
  "session-budget-usd",
  "total-budget-usd",
  "run-timeout-min",
  "max-five-hour-pct",
  "max-weekly-pct",
] as const;

/** run-scenario's parsing and limits, with the three arms and without the flags that mean nothing here. */
export function parseLandingArgs(
  argv: string[],
  opts: { home: string; now: number },
): { ok: true; config: RunConfig } | { ok: false; error: string } {
  let values: Record<string, string | boolean | undefined>;
  try {
    values = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        ...Object.fromEntries(LANDING_FLAGS.map((f) => [f, { type: "string" as const }])),
        arm: { type: "string" },
        "dry-run": { type: "boolean" },
        yes: { type: "boolean" },
        help: { type: "boolean" },
      },
    }).values as Record<string, string | boolean | undefined>;
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  if (values.help) return { ok: false, error: "help requested" };
  const arm = values.arm;
  if (arm !== "als" && arm !== "control" && arm !== "fetch")
    return { ok: false, error: `--arm must be als, control or fetch (got ${arm ?? "none"})` };
  if (!values["work-dir"]) return { ok: false, error: "--work-dir is required" };
  const rest = [
    ...LANDING_FLAGS.flatMap((f) => (values[f] === undefined ? [] : [`--${f}=${values[f]}`])),
    ...(values["dry-run"] ? ["--dry-run"] : []),
    ...(values.yes ? ["--yes"] : []),
  ];
  const parsed = parseRunArgs(rest, opts);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  return { ok: true, config: { ...parsed.config, arm: arm as Arm, publish: false } };
}

async function writeLandingResult(runDir: string, result: LandingResultFile) {
  await mkdir(runDir, { recursive: true });
  const path = join(runDir, "result.json");
  await writeFile(path, `${JSON.stringify(result, null, 2)}\n`);
  log(`status: ${result.status}${result.reason ? ` (${result.reason})` : ""}`);
  log(`result: ${path}`);
}

/** After the run: stop the daemons, then read models, efforts and cards. */
async function finishRun(o: {
  config: RunConfig;
  runDir: string;
  clones: Record<Role, string>;
  daemons: Partial<Record<Role, DaemonHandle>>;
  sessionIds: Record<Role, string>;
  run: LandingRun;
}): Promise<LandingResultFile> {
  const { config, runDir, run } = o;
  const startIso = new Date(run.startedAt).toISOString();
  // Let the daemons publish their final cards before stopping them.
  if (config.arm === "als") await new Promise((r) => setTimeout(r, 20_000));
  await stopDaemonsAndSaveLogs(o.daemons, runDir);
  const summaries = [];
  for (const role of ROLES) {
    const out = join(runDir, `${role}-usage.json`);
    await exportMain(["--repo-path", o.clones[role], "--since", startIso, "--out", out], () => {});
    summaries.push(summarizeUsage(JSON.parse(await readFile(out, "utf8"))));
  }
  const { cards } = await fetchTasklane(o.clones.first, startIso);
  return buildLandingResult({
    arm: config.arm,
    runId: config.runId,
    testRepo: config.testRepo,
    limits: config.limits,
    run,
    daemons: config.arm === "als" ? collectDaemonStats(o.daemons) : noDaemonStats(),
    strayCards: strayAgentIds(cards, expectedIdsForArm(config.arm, config.logins, o.sessionIds)),
    cardVersions: cards.length,
    observedModels: [...new Set(summaries.flatMap((s) => s?.models ?? []))] as string[],
    observedEfforts: [...new Set(summaries.flatMap((s) => s?.efforts ?? []))] as string[],
  });
}

export async function runLandingCommand(argv: string[]): Promise<number> {
  const parsed = parseLandingArgs(argv, { home: homedir(), now: Date.now() });
  if (!parsed.ok) {
    if (parsed.error === "help requested") {
      console.log(LANDING_USAGE);
      return 0;
    }
    console.error(`${parsed.error}\n\n${LANDING_USAGE}`);
    return 2;
  }
  const config = parsed.config;
  const bins = checkStart(config.testRepo);
  if (!bins) return 2;
  const evalDir = join(bins.repoRoot, "docs", "eval");
  const prompts = extractPrompts(
    await readFile(join(evalDir, "auto", "series3-prompts.md"), "utf8"),
  );
  if (!prompts.first || !prompts.second || !prompts.followUp?.includes("{{failure}}")) {
    console.error("could not extract all three prompts from docs/eval/auto/series3-prompts.md");
    return 2;
  }
  // Without the check, a run would spend plan usage and could never catch the clash it exists to measure.
  const hasCheck = (await readFile(join(evalDir, "grade-run.mjs"), "utf8")).includes(
    HIDDEN_CLASH_CHECK,
  );
  const noCheck = `docs/eval/grade-run.mjs has no ${HIDDEN_CLASH_CHECK} check yet`;

  const runDir = join(config.workDir, "runs", config.runId);
  const stateDir = (r: Role) => join(config.workDir, "state", r);
  const cloneDir = (r: Role) => join(config.workDir, "clones", r);
  const projectsDir = join(homedir(), ".claude", "projects");
  const sessionIds: Record<Role, string> = { first: randomUUID(), second: randomUUID() };

  console.log(
    `arm: ${config.arm}${config.arm === "als" ? "" : " (no ALS daemons, hooks or MCP server)"}`,
  );
  console.log(
    [
      "Destructive plan:",
      ...destructivePlan(config).map((l) => `  - ${l}`),
      `  - PUSH merges to staging from ${join(config.workDir, "clones", "landing")}`,
    ].join("\n"),
  );
  if (config.dryRun) {
    // No sign-in checks here: `claude auth status` would start a claude process.
    for (const role of ROLES) {
      const sample = {
        role,
        phase: "task" as const,
        prompt: prompts[role] as string,
        sessionId: "<session-id>",
        resume: false,
      };
      console.log(
        `claude ${redactPromptArg(buildClaudeArgs(sample, { settingsPath: join(runDir, `${role}-settings.json`), mcpPath: join(runDir, `${role}-mcp.json`), sessionBudgetUsd: config.limits.sessionBudgetUsd })).join(" ")}`,
      );
      if (config.arm === "als")
        console.log(
          `node ${buildDaemonArgs({ alsJs: bins.alsJs, testRepo: config.testRepo, login: config.logins[role], clone: cloneDir(role), stateDir: stateDir(role), projectsDir, sessionId: sessionIds[role] }).join(" ")}`,
        );
      if (config.arm === "fetch")
        console.log(
          `hook: ${buildFetchHookCommand(process.execPath, stateDir(role), cloneDir(role))}`,
        );
    }
    const existing = ROLES.map(cloneDir).filter((c) => existsSync(join(c, ".git")));
    if (existing.length && !(await preflightBoth(existing, log)))
      log(
        "(expected after a previous run: a real run resets the remote and both clones before its own preflight)",
      );
    if (!hasCheck) log(`warning: ${noCheck}; a real run would refuse to start`);
    console.log("dry run: nothing was changed");
    return 0;
  }
  if (!hasCheck) {
    console.error(`refusing: ${noCheck}`);
    return 2;
  }
  const token = await checkSignedIn();
  if (!token) return 1;
  if (!(await confirm(config))) {
    console.error("not confirmed; pass --yes to proceed");
    return 2;
  }

  await mkdir(config.workDir, { recursive: true });
  let release: (() => Promise<void>) | null = null;
  const daemons: Partial<Record<Role, DaemonHandle>> = {};
  const handles = new Set<SessionHandle>();
  const signals = onStopSignals(handles);
  const startedAt = Date.now();
  let run: LandingRun | null = null;
  let status = "invalid";
  try {
    release = await acquireLock(config.workDir, config.runId, Date.now());
    await mkdir(runDir, { recursive: true });
    const { clones, cfgPaths } = await prepareRoles({ config, runDir, bins, stateDir });
    const lander = await createLander({
      workDir: config.workDir,
      testRepo: config.testRepo,
      log,
    });
    await startDaemons({
      config,
      alsJs: bins.alsJs,
      clones,
      stateDir,
      projectsDir,
      sessionIds,
      token,
      daemons,
    });
    let followUps = 0;
    run = await runLanding(
      {
        prompts: { first: prompts.first, second: prompts.second, followUp: prompts.followUp },
        limits: config.limits,
        pollMs: config.pollMs,
      },
      {
        clock: Date.now,
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        sessionId: (role) => sessionIds[role],
        log,
        land: lander.land,
        interrupted: () => {
          const sig = signals.signal();
          return sig ? { kind: "exit_error", detail: `interrupted by ${sig}` } : null;
        },
        launch: (req) => {
          if (signals.signal()) throw new Error("interrupted before launch");
          // Its own folder per follow-up, so the second one doesn't overwrite the first one's stderr.
          const dir = req.phase === "followup" ? join(runDir, `followup-${++followUps}`) : runDir;
          const h = launchClaude(req, {
            cwd: clones[req.role],
            runDir: dir,
            ...cfgPaths[req.role],
            limits: config.limits,
            clock: Date.now,
          });
          handles.add(h);
          return h;
        },
      },
    );
    const result = await finishRun({ config, runDir, clones, daemons, sessionIds, run });
    status = result.status;
    await writeLandingResult(runDir, result);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    console.error(`run failed: ${detail}`);
    await stopDaemonsAndSaveLogs(daemons, runDir).catch(() => {});
    const failed: LandingRun = run ?? {
      status: "invalid",
      reason: null,
      failure: null,
      outcomes: [],
      attempts: [],
      followUps: 0,
      endedFirst: null,
      startedAt,
      endedAt: Date.now(),
    };
    await writeLandingResult(
      runDir,
      buildLandingResult({
        arm: config.arm,
        runId: config.runId,
        testRepo: config.testRepo,
        limits: config.limits,
        run: { ...failed, status: "invalid", reason: `run failed: ${detail}` },
      }),
    ).catch(() => {});
  } finally {
    for (const h of handles) h.stop({ kind: "exit_error", detail: "runner exiting" });
    await Promise.all([...handles].map((h) => h.done.catch(() => {})));
    for (const d of Object.values(daemons)) await d?.stop().catch(() => {});
    await release?.();
    signals.dispose();
  }
  return status === "valid" ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runLandingCommand(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e instanceof Error ? e.message : String(e));
      process.exit(1);
    },
  );
}
