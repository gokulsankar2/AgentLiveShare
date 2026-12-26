import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { extractPrompts } from "../../start-run.mjs";
import { buildClaudeArgs, buildDaemonArgs } from "./als-config.ts";
import { parseRunArgs } from "./config.ts";
import type { DaemonHandle } from "./daemon.ts";
import { finalize, stopDaemonsAndSaveLogs, writeResult } from "./finalize.ts";
import { acquireLock } from "./lock.ts";
import { type OrchestrationResult, orchestrate, type SessionHandle } from "./orchestrate.ts";
import { destructivePlan, redactPromptArg } from "./plan.ts";
import { createProbes } from "./probes.ts";
import { publishRun, realPublishDeps, withPublishOutcome } from "./publish.ts";
import { preflightBoth } from "./reset.ts";
import { buildResult } from "./result.ts";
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

export async function runScenario(argv: string[]): Promise<number> {
  const parsed = parseRunArgs(argv, { home: homedir(), now: Date.now() });
  if (!parsed.ok) {
    if (parsed.error === "help requested") {
      console.log(parsed.usage);
      return 0;
    }
    console.error(`${parsed.error}\n\n${parsed.usage}`);
    return 2;
  }
  const config = parsed.config;
  const bins = checkStart(config.testRepo);
  if (!bins) return 2;
  const prompts = extractPrompts(
    await readFile(join(bins.repoRoot, "docs", "eval", "scenario1-runbook.md"), "utf8"),
  );
  if (!prompts.first || !prompts.second || !prompts.followUp) {
    console.error("could not extract all three prompts from docs/eval/scenario1-runbook.md");
    return 2;
  }

  const token = await checkSignedIn();
  if (!token) return 1;

  const runDir = join(config.workDir, "runs", config.runId);
  const stateDir = (r: Role) => join(config.workDir, "state", r);
  const cloneDir = (r: Role) => join(config.workDir, "clones", r);
  const projectsDir = join(homedir(), ".claude", "projects");
  // Fixed up front so each daemon tracks exactly its own session's transcript (see daemonCliArgs).
  const sessionIds: Record<Role, string> = { first: randomUUID(), second: randomUUID() };

  console.log(
    `arm: ${config.arm}${config.arm === "control" ? " (no ALS daemons, hooks or MCP server)" : ""}`,
  );
  console.log(["Destructive plan:", ...destructivePlan(config).map((l) => `  - ${l}`)].join("\n"));
  if (config.dryRun) {
    const sample = {
      role: "first" as const,
      phase: "task" as const,
      prompt: prompts.first,
      sessionId: "<session-id>",
      resume: false,
    };
    console.log(
      `claude ${redactPromptArg(buildClaudeArgs(sample, { settingsPath: join(runDir, "first-settings.json"), mcpPath: join(runDir, "first-mcp.json"), sessionBudgetUsd: config.limits.sessionBudgetUsd })).join(" ")}`,
    );
    for (const r of config.arm === "als" ? ROLES : []) {
      console.log(
        `node ${buildDaemonArgs({ alsJs: bins.alsJs, testRepo: config.testRepo, login: config.logins[r], clone: cloneDir(r), stateDir: stateDir(r), projectsDir, sessionId: sessionIds[r] }).join(" ")}`,
      );
    }
    const existing = ROLES.map(cloneDir).filter((c) => existsSync(join(c, ".git")));
    if (existing.length && !(await preflightBoth(existing, log)))
      log(
        "(expected after a previous run: a real run resets the remote and both clones before its own preflight)",
      );
    console.log("dry run: nothing was changed");
    return 0;
  }
  if (!(await confirm(config))) {
    console.error("not confirmed; pass --yes to proceed");
    return 2;
  }

  await mkdir(config.workDir, { recursive: true });
  let release: (() => Promise<void>) | null = null;
  const daemons: Partial<Record<Role, DaemonHandle>> = {};
  const handles = new Set<SessionHandle>();
  let status: string = "fail";
  const signals = onStopSignals(handles);
  try {
    release = await acquireLock(config.workDir, config.runId, Date.now());
    await mkdir(runDir, { recursive: true });
    const { clones, cfgPaths } = await prepareRoles({ config, runDir, bins, stateDir });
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

    const startIso = new Date().toISOString();
    const probes = createProbes({
      cloneFirst: clones.first,
      cloneSecond: clones.second,
      runDir,
      startIso,
      firstAuthor: `als-sim-first`,
    });
    const orchestration: OrchestrationResult = await orchestrate(
      {
        prompts: { first: prompts.first, second: prompts.second, followUp: prompts.followUp },
        limits: config.limits,
        goFallbackMs: config.goFallbackMs,
        startRule: config.startRule,
        pollMs: config.pollMs,
      },
      {
        clock: Date.now,
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        sessionId: (role) => sessionIds[role],
        log,
        launch: (req) => {
          if (signals.signal()) throw new Error("interrupted before launch");
          const h = launchClaude(req, {
            cwd: clones[req.role],
            runDir,
            ...cfgPaths[req.role],
            limits: config.limits,
            clock: Date.now,
          });
          handles.add(h);
          return h;
        },
        secondHasStarted: probes.secondHasStarted,
        firstMergeOnStaging: probes.firstMergeOnStaging,
      },
    );
    const result = await finalize({
      config,
      runDir,
      clones,
      daemons,
      orchestration,
      startIso,
      workStartedAt: probes.workStartedAt,
      sessionIds,
      log,
    });
    status = result.status;
    if (config.publish) {
      const outcome = await publishRun(
        {
          arm: config.arm,
          runId: config.runId,
          runDir,
          startIso,
          logins: config.logins,
          clones,
          dataDir: join(config.workDir, "eval-data"),
          dataRemote: `https://github.com/${config.testRepo}.git`,
          result,
        },
        realPublishDeps(log),
      );
      await writeResult(runDir, withPublishOutcome(result, outcome), log).catch(() => {});
    }
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    console.error(`run failed: ${detail}`);
    await stopDaemonsAndSaveLogs(daemons, runDir).catch(() => {});
    const now = Date.now();
    const orchestration: OrchestrationResult = {
      ok: false,
      failure: { kind: "exit_error", detail },
      outcomes: [],
      goAt: null,
      goReason: null,
      followUpSentAt: null,
      startedAt: now,
      endedAt: now,
    };
    await writeResult(
      runDir,
      buildResult({
        arm: config.arm,
        runId: config.runId,
        testRepo: config.testRepo,
        limits: config.limits,
        orchestration,
        verdict: null,
        grade: null,
        usageSummaries: { first: null, second: null },
        mergesOnStaging: 0,
        cardVersions: 0,
        observedModels: [],
        observedEfforts: [],
      }),
      log,
    ).catch(() => {});
  } finally {
    for (const h of handles) h.stop({ kind: "exit_error", detail: "runner exiting" });
    await Promise.all([...handles].map((h) => h.done.catch(() => {})));
    for (const d of Object.values(daemons)) await d?.stop().catch(() => {});
    await release?.();
    signals.dispose();
  }
  return status === "pass" ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runScenario(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e instanceof Error ? e.message : String(e));
      process.exit(1);
    },
  );
}
