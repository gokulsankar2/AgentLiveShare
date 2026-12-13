import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { extractPrompts, nodeVersionOk } from "../../start-run.mjs";
import {
  buildClaudeArgs,
  buildDaemonArgs,
  missingBinaries,
  resolveBinaries,
  writeRoleConfigs,
} from "./als-config.ts";
import { parseRunArgs, type RunConfig } from "./config.ts";
import { type DaemonHandle, startDaemon } from "./daemon.ts";
import { finalize, stopDaemonsAndSaveLogs, writeResult } from "./finalize.ts";
import { checkTestRepo } from "./guard.ts";
import { acquireLock } from "./lock.ts";
import { type OrchestrationResult, orchestrate, type SessionHandle } from "./orchestrate.ts";
import { destructivePlan, NOT_SIGNED_IN, parseAuthStatus, redactPromptArg } from "./plan.ts";
import { createProbes } from "./probes.ts";
import { publishRun, realPublishDeps, withPublishOutcome } from "./publish.ts";
import { ensureClone, preflightBoth, resetClone, resetRemote, wipeState } from "./reset.ts";
import { buildResult } from "./result.ts";
import { cleanSessionEnv, launchClaude } from "./session.ts";

const execFileP = promisify(execFile);
const ROLES = ["first", "second"] as const;
type Role = (typeof ROLES)[number];

const stamp = () => new Date().toLocaleTimeString("en-GB");
const log = (m: string) => console.log(`[${stamp()}] ${m}`);

async function confirm(c: RunConfig): Promise<boolean> {
  if (c.yes) return true;
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question('Type "yes" to continue: ');
  rl.close();
  return answer.trim() === "yes";
}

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
  const repoCheck = checkTestRepo(config.testRepo);
  if (!repoCheck.ok) {
    console.error(`refusing: ${repoCheck.reason}`);
    return 2;
  }
  if (!nodeVersionOk(process.versions.node)) {
    console.error(`Node ${process.versions.node} is too old; need >= 22.12`);
    return 2;
  }
  const bins = resolveBinaries();
  if (missingBinaries(bins).length) {
    console.error(`missing ${missingBinaries(bins).join(", ")}: run pnpm typecheck first`);
    return 2;
  }
  const prompts = extractPrompts(
    await readFile(join(bins.repoRoot, "docs", "eval", "scenario1-runbook.md"), "utf8"),
  );
  if (!prompts.first || !prompts.second || !prompts.followUp) {
    console.error("could not extract all three prompts from docs/eval/scenario1-runbook.md");
    return 2;
  }

  // Auth. The claude CLI is checked with the cleaned env so an API key cannot mask a missing login.
  const auth = await execFileP("claude", ["auth", "status"], {
    env: cleanSessionEnv(process.env),
  }).then(
    (r) => r.stdout,
    (e: { stdout?: string }) => e.stdout ?? "",
  );
  if (!parseAuthStatus(auth)) {
    console.error(NOT_SIGNED_IN);
    return 1;
  }
  const token =
    (await execFileP("gh", ["auth", "token"]).then(
      (r) => r.stdout.trim(),
      () => "",
    )) || "";
  if (!token) {
    console.error("gh is not signed in: run `gh auth login`");
    return 1;
  }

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
  // Sessions run in their own process groups (detached), so a Ctrl-C in this terminal would leave them running and
  // spending. The first SIGINT/SIGTERM stops every session (the orchestrator then fails closed and finalize stops the
  // daemons); a second one exits at once.
  let interrupted = false;
  const onSignal = (sig: NodeJS.Signals) => {
    if (interrupted) process.exit(130);
    interrupted = true;
    log(`${sig}: stopping every session (send it again to exit at once)`);
    for (const h of handles) h.stop({ kind: "exit_error", detail: `interrupted by ${sig}` });
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    release = await acquireLock(config.workDir, config.runId, Date.now());
    await mkdir(runDir, { recursive: true });
    const clones = {} as Record<Role, string>;
    for (const r of ROLES)
      clones[r] = await ensureClone({
        role: r,
        workDir: config.workDir,
        testRepo: config.testRepo,
        log,
      });
    await resetRemote({
      clone: clones.first,
      workDir: config.workDir,
      testRepo: config.testRepo,
      runId: config.runId,
      dryRun: false,
      log,
    });
    const cfgPaths = {} as Record<Role, { settingsPath: string; mcpPath: string }>;
    for (const r of ROLES) {
      await resetClone(clones[r], false, log);
      await wipeState(stateDir(r), config.workDir);
      cfgPaths[r] = await writeRoleConfigs({
        arm: config.arm,
        runDir,
        role: r,
        node: process.execPath,
        alsJs: bins.alsJs,
        mcpJs: bins.mcpJs,
        planToolJs: bins.planToolJs,
        stateDir: stateDir(r),
        clone: clones[r],
      });
    }
    if (
      !(await preflightBoth(
        ROLES.map((r) => clones[r]),
        log,
      ))
    )
      throw new Error("recorder preflight failed after reset");

    for (const r of config.arm === "als" ? ROLES : []) {
      daemons[r] = await startDaemon({
        args: buildDaemonArgs({
          alsJs: bins.alsJs,
          testRepo: config.testRepo,
          login: config.logins[r],
          clone: clones[r],
          stateDir: stateDir(r),
          projectsDir,
          sessionId: sessionIds[r],
        }),
        token,
      });
      log(`${r} daemon is syncing`);
    }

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
          if (interrupted) throw new Error("interrupted before launch");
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
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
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
