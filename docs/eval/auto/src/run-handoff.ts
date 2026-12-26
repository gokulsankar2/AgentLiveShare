/**
 * One step of a handoff test (DESIGN-handoff.md). `--step first` runs the first developer and saves where they
 * stopped; `--step second` starts from that exact state and runs one second developer, with or without ALS. Same
 * checks, lock, guards, daemons, signals and limits as run-landing.ts. Nothing is published.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { claudeProjectSlug, loadView } from "@als/core";
import { buildExport, defaultProjectsDirs, loadSessions } from "../../export-usage.mjs";
import { fetchTasklane, git, summarizeUsage } from "../../record-run.mjs";
import { buildClaudeArgs, buildDaemonArgs } from "./als-config.ts";
import type { Arm, RunConfig } from "./config.ts";
import type { DaemonHandle } from "./daemon.ts";
import { collectDaemonStats, stopDaemonsAndSaveLogs } from "./finalize.ts";
import {
  buildHandoffResult,
  CARD_WAIT_MS,
  type ClaudeMd,
  type CloneState,
  extractHandoffPrompt,
  type GradeHandoffFn,
  graderCrash,
  HANDOFF_LIMIT_FLAGS,
  type HandoffResultFile,
  type HandoffResultInput,
  type HandoffState,
  halfPassed,
  isFinishedCard,
  type PromptKind,
  runSession,
  STATE_SCHEMA,
  type Step,
  stateProblem,
  type TranscriptEvent,
  VIEW_WAIT_MS,
  waitFor,
} from "./handoff.ts";
import {
  addClaudeLine,
  fetchRemote,
  gradingTarget,
  newestBranchBy,
  type RunnerClone,
  readBaseline,
  readCard,
  restoreState,
  saveState,
  thrownAwayShare,
  updateStaging,
} from "./handoff-git.ts";
import { acquireLock } from "./lock.ts";
import type { SessionHandle } from "./orchestrate.ts";
import { redactPromptArg } from "./plan.ts";
import { ensureClone, resetRemote, wipeState } from "./reset.ts";
import { expectedAgentIds, noDaemonStats, strayAgentIds } from "./result.ts";
import {
  checkSignedIn,
  checkStart,
  confirm,
  log,
  onStopSignals,
  parseRunnerArgs,
  prepareRoles,
  startDaemons,
} from "./runner-common.ts";
import { launchClaude } from "./session.ts";

export const HANDOFF_USAGE = `Usage: run-handoff --step first|second [--arm als|control] --work-dir <dir> [options] --yes
  --step second needs --arm; --step first always runs with ALS
  --clone stale|fetched      second only: whether its clone already has the handed-off branch (default stale)
  --prompt full|brief|note|plain
                             second: with (full) or without (brief) the spec; first: note asks for a handoff note in the
                             commit message, plain asks for neither a task list nor what's left (default full)
  --claude-md baseline|line  first only: line adds a point to the test repo's CLAUDE.md that asks for what's left in the
                             commit message; the second developer gets the same file (default baseline)
  --session-timeout-min <n>  default 45
  --run-timeout-min <n>      default 60
  --max-turns <n>            default 300
  --max-five-hour-pct <n>    stop if plan five-hour usage passes this (default 95)
  --max-weekly-pct <n>       same for the weekly window (default 90)
  --dry-run                  print the plan and commands; change nothing
run-scenario's budget flags, --run-id and --test-repo work too.`;

export function parseHandoffArgs(
  argv: string[],
  opts: { home: string; now: number },
):
  | {
      ok: true;
      step: Step;
      clone: CloneState;
      promptKind: PromptKind;
      claudeMd: ClaudeMd;
      config: RunConfig;
    }
  | { ok: false; error: string } {
  const args = parseRunnerArgs(
    argv,
    ["step", "arm", "clone", "prompt", "claude-md"],
    opts,
    HANDOFF_LIMIT_FLAGS,
  );
  if (!args.ok) return args;
  const { step, arm } = args.values;
  if (step !== "first" && step !== "second")
    return { ok: false, error: `--step must be first or second (got ${step ?? "none"})` };
  if (step === "second" && arm !== "als" && arm !== "control")
    return { ok: false, error: `--arm must be als or control (got ${arm ?? "none"})` };
  if (step === "first" && arm !== undefined && arm !== "als")
    return { ok: false, error: "--step first always runs with ALS" };
  const clone = args.values.clone ?? "stale";
  if (clone !== "stale" && clone !== "fetched")
    return { ok: false, error: `--clone must be stale or fetched (got ${clone})` };
  const promptKind = args.values.prompt ?? "full";
  const kinds: readonly string[] = step === "first" ? ["full", "note", "plain"] : ["full", "brief"];
  if (!kinds.includes(String(promptKind)))
    return {
      ok: false,
      error: `--prompt must be ${kinds.join(" or ")} for --step ${step} (got ${promptKind})`,
    };
  const claudeMd = args.values["claude-md"] ?? "baseline";
  if (claudeMd !== "baseline" && claudeMd !== "line")
    return { ok: false, error: `--claude-md must be baseline or line (got ${claudeMd})` };
  if (step === "second" && args.values["claude-md"] !== undefined)
    return { ok: false, error: "--claude-md is for --step first" };
  if (step === "first" && args.values.clone !== undefined)
    return { ok: false, error: "--clone is for --step second" };
  if (!args.values["work-dir"]) return { ok: false, error: "--work-dir is required" };
  const parsed = args.config();
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const chosen = step === "first" ? "als" : (arm as Arm);
  return {
    ok: true,
    step,
    clone,
    promptKind: promptKind as PromptKind,
    claudeMd,
    config: { ...parsed.config, arm: chosen, publish: false },
  };
}

async function readState(path: string): Promise<HandoffState | null> {
  const text = await readFile(path, "utf8").catch(() => null);
  return text === null ? null : (JSON.parse(text) as HandoffState);
}

const writeJson = (path: string, value: unknown) =>
  writeFile(path, `${JSON.stringify(value, null, 2)}\n`);

/**
 * Claude keeps a memory folder per checkout, so what one run's agent wrote down would reach the next one. Moved into
 * the run folder, not deleted.
 */
export async function setAsideMemory(projectsDir: string, clone: string, runDir: string) {
  const dir = join(projectsDir, claudeProjectSlug(clone), "memory");
  if (!(await readdir(dir).catch(() => [])).length) return false;
  await rename(dir, join(runDir, "previous-memory"));
  return true;
}

export async function runHandoffCommand(argv: string[]): Promise<number> {
  const parsed = parseHandoffArgs(argv, { home: homedir(), now: Date.now() });
  if (!parsed.ok) {
    if (parsed.error === "help requested") {
      console.log(HANDOFF_USAGE);
      return 0;
    }
    console.error(`${parsed.error}\n\n${HANDOFF_USAGE}`);
    return 2;
  }
  const { config, step, clone, promptKind, claudeMd } = parsed;
  const role = step;
  const bins = checkStart(config.testRepo);
  if (!bins) return 2;
  const evalDir = join(bins.repoRoot, "docs", "eval");
  const promptsPath = join(evalDir, "auto", "handoff-prompts.md");
  const promptsText = await readFile(promptsPath, "utf8");
  const prompt = extractHandoffPrompt(
    promptsText,
    promptKind === "brief"
      ? "second, brief"
      : promptKind === "full"
        ? role
        : (`first, ${promptKind}` as const),
  );
  const line = extractHandoffPrompt(promptsText, "line");
  if (!prompt || !line) {
    console.error(`could not extract the ${role} prompt from docs/eval/auto/handoff-prompts.md`);
    return 2;
  }
  const graderPath = join(evalDir, "grade-handoff.mjs");
  const noGrader = existsSync(graderPath) ? null : "docs/eval/grade-handoff.mjs is missing";

  const runDir = join(config.workDir, "runs", config.runId);
  const statePath = join(config.workDir, "handoff.json");
  const stateDir = (r: Step) => join(config.workDir, "state", r);
  const cloneDir = join(config.workDir, "clones", role);
  const projectsDir = join(homedir(), ".claude", "projects");
  const sessionIds = { first: randomUUID(), second: randomUUID() };
  const sessionId = sessionIds[role];
  const state = step === "second" ? await readState(statePath) : null;
  const unusable = () =>
    step === "second"
      ? stateProblem(state, { arm: config.arm, testRepo: config.testRepo, now: Date.now() })
      : null;

  console.log(
    `step: ${step}, arm: ${config.arm}${state ? `, clone: ${clone}` : ""}, prompt: ${promptKind}, CLAUDE.md: ${state ? (state.stagingSha ? "line" : "baseline") : claudeMd}`,
  );
  console.log(
    [
      "Destructive plan:",
      `  - Archive every branch of ${config.testRepo} that differs from the baseline under refs/archive/before-${config.runId}/`,
      `  - FORCE-PUSH staging and main of ${config.testRepo} back to the v0-baseline commit`,
      `  - DELETE every other branch of ${config.testRepo}, including agent-sync`,
      `  - delete and re-clone ${cloneDir}, and wipe its ALS state dir`,
      step === "first"
        ? `  - push where the first developer stops to refs/handoff/${config.runId}/ and write ${statePath}`
        : `  - PUSH the saved branch${config.arm === "als" ? " and agent-sync" : ""} of handoff ${state?.runId ?? "<none>"} back`,
    ].join("\n"),
  );
  if (config.dryRun) {
    // No sign-in checks here: `claude auth status` would start a claude process.
    const req = { role, phase: "task" as const, prompt, sessionId: "<session-id>", resume: false };
    console.log(
      `claude ${redactPromptArg(buildClaudeArgs(req, { settingsPath: join(runDir, `${role}-settings.json`), mcpPath: join(runDir, `${role}-mcp.json`), sessionBudgetUsd: config.limits.sessionBudgetUsd })).join(" ")}`,
    );
    if (config.arm === "als")
      console.log(
        `node ${buildDaemonArgs({ alsJs: bins.alsJs, testRepo: config.testRepo, login: config.logins[role], clone: cloneDir, stateDir: stateDir(role), projectsDir, sessionId }).join(" ")}`,
      );
    console.log(
      `limits: session ${config.limits.sessionTimeoutMs / 60_000} min, run ${config.limits.runTimeoutMs / 60_000} min, ${config.limits.maxTurnsPerSession} turns`,
    );
    const problem = unusable();
    if (problem) log(`warning: ${problem}; a real run would refuse to start`);
    if (noGrader) log(`warning: ${noGrader}; a real run would refuse to start`);
    console.log("dry run: nothing was changed");
    return 0;
  }
  const refusal = noGrader ?? unusable();
  if (refusal) {
    console.error(`refusing: ${refusal}`);
    return 2;
  }
  const grade = ((await import(pathToFileURL(graderPath).href)) as { gradeHandoff: GradeHandoffFn })
    .gradeHandoff;
  if (typeof grade !== "function") {
    console.error("refusing: grade-handoff.mjs exports no gradeHandoff");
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
  const daemons: Partial<Record<Step, DaemonHandle>> = {};
  const handles = new Set<SessionHandle>();
  const signals = onStopSignals(handles);
  const startedAt = Date.now();
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  // Filled in as the run goes, so a run that fails partway still records what it saw.
  const seen: HandoffResultInput = {
    runId: config.runId,
    step,
    arm: config.arm,
    clone,
    prompt: promptKind,
    claudeMd: state ? (state.stagingSha ? "line" : "baseline") : claudeMd,
    handoffRunId: state?.runId ?? config.runId,
    testRepo: config.testRepo,
    limits: config.limits,
    startedAt,
    endedAt: startedAt,
    cardUpdatedAt: state?.cardUpdatedAt ?? null,
  };
  let result: HandoffResultFile | null = null;
  try {
    release = await acquireLock(config.workDir, config.runId, Date.now());
    await mkdir(runDir, { recursive: true });
    const runner: RunnerClone = {
      clone: await ensureClone({
        role: "landing",
        workDir: config.workDir,
        testRepo: config.testRepo,
        log,
      }),
      workDir: config.workDir,
      testRepo: config.testRepo,
    };
    // Reset the remote first, so that the fresh clone never sees an earlier run's branches.
    await resetRemote({ ...runner, runId: config.runId, dryRun: false, log });
    await wipeState(cloneDir, config.workDir);
    const { clones, cfgPaths } = await prepareRoles({
      config,
      runDir,
      bins,
      stateDir,
      roles: [role],
    });
    if (await setAsideMemory(projectsDir, clones[role], runDir))
      log("moved an earlier run's Claude memory for this clone into the run folder");
    const baselineSha = await readBaseline(runner.clone);
    if (state) {
      if (state.baselineSha !== baselineSha)
        throw new Error("the v0-baseline tag moved since the first half was saved");
      await restoreState(runner, { ...state, arm: config.arm });
      log(`restored handoff ${state.runId}: ${state.branch}`);
      // Only the remote refs: what a developer who fetched this morning has. Nothing is checked out.
      if (clone === "fetched") await fetchRemote(clones[role]);
    }
    const stagingSha =
      state?.stagingSha ??
      (claudeMd === "line" ? await addClaudeLine(runner, { baselineSha, line }) : undefined);
    if (stagingSha) {
      await updateStaging(clones[role], stagingSha);
      log(`staging has the extra line in CLAUDE.md: ${stagingSha.slice(0, 7)}`);
    }
    /** Where staging stood when this developer started. */
    const startSha = stagingSha ?? baselineSha;
    await startDaemons({
      config,
      alsJs: bins.alsJs,
      clones,
      stateDir,
      projectsDir,
      sessionIds,
      token,
      daemons,
      roles: [role],
    });
    if (state && config.arm === "als") {
      const view = join(stateDir(role), "view.json");
      const found = await waitFor(
        async () => {
          const v = await loadView(view, Date.now());
          return v.ok && v.agents.some((a) => a.card.agentId === state.cardAgentId) ? v : null;
        },
        { clock: Date.now, sleep, timeoutMs: VIEW_WAIT_MS, pollMs: 1000 },
      );
      if (!found) throw new Error("the daemon's view never held the first developer's card");
    }
    // Preparing takes minutes, so the card's age is checked again.
    const late = unusable();
    if (late) throw new Error(late);

    const session = await runSession(
      { role, phase: "task", prompt, sessionId, resume: false },
      config.limits,
      {
        clock: Date.now,
        sleep,
        log,
        launch: (req) => {
          if (signals.signal()) throw new Error("interrupted before launch");
          const h = launchClaude(req, {
            cwd: clones[role],
            runDir,
            ...cfgPaths[role],
            limits: config.limits,
            clock: Date.now,
          });
          handles.add(h);
          return h;
        },
        changed: async () =>
          String(
            await git(clones[role], ["--no-optional-locks", "status", "--porcelain"]),
          ).trim() !== "",
        interrupted: () => {
          const sig = signals.signal();
          return sig ? { kind: "exit_error", detail: `interrupted by ${sig}` } : null;
        },
      },
    );
    seen.outcome = session.outcome;
    seen.firstChangeAt = session.firstChangeAt;
    if (signals.signal()) throw new Error(`interrupted by ${signals.signal()}`);

    const [firstId] = expectedAgentIds(config.logins, sessionIds);
    const author = `als-sim-${role}`;
    if (step === "first") {
      // The daemon keeps running until the card has caught up with the last push.
      await waitFor(
        async () => {
          await fetchRemote(runner.clone);
          const b = await newestBranchBy(runner.clone, author);
          const c = b && (await readCard(runner.clone, firstId as string));
          return c && isFinishedCard(c.card, b.sha) ? c : null;
        },
        { clock: Date.now, sleep, timeoutMs: CARD_WAIT_MS },
      );
    }
    await stopDaemonsAndSaveLogs(daemons, runDir);
    seen.daemons = config.arm === "als" ? collectDaemonStats(daemons) : noDaemonStats();

    const since = new Date(startedAt).toISOString();
    const { sessions } = await loadSessions({
      projectsDirs: defaultProjectsDirs(),
      repoPath: clones[role],
      since,
    });
    const own = sessions.filter((s: { sessionId: string }) => s.sessionId === sessionId);
    seen.events = (own[0]?.events as TranscriptEvent[] | undefined) ?? null;
    const usage = summarizeUsage(buildExport(own, since));
    await writeJson(join(runDir, `${role}-usage.json`), buildExport(own, since));
    seen.observedModels = usage.models as string[];
    seen.observedEfforts = usage.efforts as string[];
    seen.alsBytes = usage.alsBytes.total;

    await fetchRemote(runner.clone);
    const { cards } = await fetchTasklane(runner.clone, since);
    const expected =
      config.arm !== "als"
        ? []
        : state
          ? [state.cardAgentId, expectedAgentIds(config.logins, sessionIds)[1] as string]
          : [firstId as string];
    seen.strayCards = strayAgentIds(cards, expected);

    if (state) {
      const target = await gradingTarget(runner.clone, {
        ...state,
        baselineSha: startSha,
        author,
      });
      seen.merged = target?.merged ?? false;
      seen.gradedRef = target?.ref ?? null;
      seen.grade = target
        ? await grade({ repoPath: runner.clone, ref: target.sha, phase: "full", log })
        : { passed: 0, total: 0, checks: [] };
      if (target)
        seen.thrownAwayShare = await thrownAwayShare(runner.clone, {
          baselineSha: startSha,
          branchSha: state.branchSha,
          finalSha: target.sha,
          author: "als-sim-first",
        });
    } else {
      const branch = await newestBranchBy(runner.clone, author);
      if (!branch) throw new Error("the first developer pushed no branch");
      seen.gradedRef = branch.branch;
      seen.grade = await grade({ repoPath: runner.clone, ref: branch.sha, phase: "half", log });
      const card = await readCard(runner.clone, firstId as string);
      if (!card) throw new Error("the first developer's card is not on agent-sync");
      seen.cardUpdatedAt = card.card.updatedAt ?? null;
      await saveState(runner, {
        runId: config.runId,
        branchSha: branch.sha,
        agentSyncSha: card.agentSyncSha,
        ...(stagingSha ? { stagingSha } : {}),
      });
      seen.problems = [
        ...(isFinishedCard(card.card, branch.sha)
          ? []
          : [`the card is not finished at the branch's head (${card.card.status ?? "no status"})`]),
        ...(halfPassed(seen.grade) || graderCrash(seen.grade)
          ? []
          : [
              `half checks failed: ${seen.grade.checks
                .filter((c) => c.ok === false)
                .map((c) => c.id)
                .join(", ")}`,
            ]),
      ];
      seen.endedAt = Date.now();
      result = buildHandoffResult(seen);
      const next: HandoffState = {
        schema: STATE_SCHEMA,
        runId: config.runId,
        testRepo: config.testRepo,
        branch: branch.branch,
        branchSha: branch.sha,
        agentSyncSha: card.agentSyncSha,
        baselineSha,
        ...(stagingSha ? { stagingSha } : {}),
        cardAgentId: firstId as string,
        cardUpdatedAt: card.card.updatedAt ?? "",
        cardBytes: card.bytes,
        grade: seen.grade,
        usable: result.status === "valid",
        reason: result.reason,
      };
      await writeJson(join(runDir, "handoff.json"), next);
      // A failed attempt must not replace an earlier first half that can still be used.
      if (next.usable || !(await readState(statePath))?.usable) await writeJson(statePath, next);
      else log(`kept the earlier ${statePath}; this attempt's is in ${runDir}`);
    }
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    console.error(`run failed: ${detail}`);
    await stopDaemonsAndSaveLogs(daemons, runDir).catch(() => {});
    seen.problems = [...(seen.problems ?? []), `run failed: ${detail}`];
    result = null;
  } finally {
    for (const h of handles) h.stop({ kind: "exit_error", detail: "runner exiting" });
    await Promise.all([...handles].map((h) => h.done.catch(() => {})));
    for (const d of Object.values(daemons)) await d?.stop().catch(() => {});
    if (release) {
      seen.endedAt = Date.now();
      result ??= buildHandoffResult(seen);
      await writeJson(join(runDir, "result.json"), result).catch((e) => console.error(String(e)));
      log(`status: ${result.status}${result.reason ? ` (${result.reason})` : ""}`);
      log(`result: ${join(runDir, "result.json")}`);
    }
    await release?.();
    signals.dispose();
  }
  return result?.status === "valid" ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runHandoffCommand(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e instanceof Error ? e.message : String(e));
      process.exit(1);
    },
  );
}
