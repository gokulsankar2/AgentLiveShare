import type { Limits } from "./config.ts";
import { type Breach, canLaunch, checkRun } from "./limits.ts";
import { emptyPlanUsage, type PlanUsage, type SessionResult } from "./stream.ts";

export type Role = "first" | "second";
export type Phase = "task" | "followup";

export interface LaunchRequest {
  role: Role;
  phase: Phase;
  prompt: string;
  sessionId: string;
  resume: boolean;
}

export interface SessionOutcome {
  role: Role;
  phase: Phase;
  sessionId: string;
  startedAt: number;
  endedAt: number;
  turns: number;
  costUsd: number;
  exitCode: number | null;
  result: SessionResult | null;
  planUsage: PlanUsage;
  breach: Breach | null;
}

export interface SessionHandle {
  readonly done: Promise<SessionOutcome>;
  stop(reason: Breach): void;
}

export interface OrchestratorDeps {
  clock(): number;
  sleep(ms: number): Promise<void>;
  /** Fixed before the run, so each ALS daemon can be told exactly which transcript is its own. */
  sessionId(role: Role): string;
  log(msg: string): void;
  /** The session itself enforces turns/timeout/per-session budget and reports a breach in its outcome. */
  launch(req: LaunchRequest): SessionHandle;
  secondHasStarted(): Promise<boolean>;
  firstMergeOnStaging(): Promise<boolean>;
}

export interface OrchestratorConfig {
  prompts: { first: string; second: string; followUp: string };
  limits: Limits;
  goFallbackMs: number;
  /**
   * When the first developer starts. "work" is the human protocol: once the second agent has begun working (or the
   * fallback). "together" (the default for simulated runs since 2026-12-13) starts the first right after the second
   * is launched: with "work", the simulated pair finished so close together that 3 of 6 runs were timing misses.
   */
  startRule?: "together" | "work";
  pollMs: number;
}

export type GoReason = "together" | "work" | "fallback" | "second_ended";

export interface OrchestrationResult {
  ok: boolean;
  failure: Breach | null;
  outcomes: SessionOutcome[];
  goAt: number | null;
  goReason: GoReason | null;
  followUpSentAt: number | null;
  startedAt: number;
  endedAt: number;
}

const UNKNOWN: Breach = { kind: "total_budget", detail: "launch refused" };

interface Running {
  req: LaunchRequest;
  handle: SessionHandle;
  startedAt: number;
  outcome: SessionOutcome | null;
}

export async function orchestrate(
  cfg: OrchestratorConfig,
  deps: OrchestratorDeps,
): Promise<OrchestrationResult> {
  const startedAt = deps.clock();
  const outcomes: SessionOutcome[] = [];
  const sessions: Running[] = [];
  let failure: Breach | null = null;
  let goAt: number | null = null;
  let goReason: GoReason | null = null;
  let followUpSentAt: number | null = null;
  let seenOutcomes = 0;

  const spent = () => outcomes.reduce((a, o) => a + o.costUsd, 0);
  const running = () => sessions.filter((s) => s.outcome === null);

  const start = (req: LaunchRequest): boolean => {
    const b = canLaunch(spent(), running().length, cfg.limits);
    if (b) {
      failure ??= b;
      return false;
    }
    const handle = deps.launch(req);
    const s: Running = { req, handle, startedAt: deps.clock(), outcome: null };
    sessions.push(s);
    handle.done.then(
      (o) => {
        s.outcome = o;
        outcomes.push(o);
      },
      (e) => {
        const o: SessionOutcome = {
          role: req.role,
          phase: req.phase,
          sessionId: req.sessionId,
          startedAt: s.startedAt,
          endedAt: deps.clock(),
          turns: 0,
          costUsd: 0,
          exitCode: null,
          result: null,
          planUsage: emptyPlanUsage(),
          breach: { kind: "exit_error", role: req.role, detail: `session crashed: ${String(e)}` },
        };
        s.outcome = o;
        outcomes.push(o);
      },
    );
    deps.log(
      `launched ${req.role}/${req.phase} (session ${req.sessionId}${req.resume ? ", resume" : ""})`,
    );
    return true;
  };

  const probe = async (name: string, fn: () => Promise<boolean>): Promise<boolean> => {
    try {
      return await fn();
    } catch (e) {
      deps.log(`probe ${name} failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  };

  const stopAll = async (reason: Breach) => {
    const live = running();
    for (const s of live) s.handle.stop(reason);
    await Promise.all(live.map((s) => s.handle.done.catch(() => undefined)));
    // let the .then bookkeeping run
    await Promise.resolve();
  };

  const finish = (): OrchestrationResult => ({
    ok: failure === null,
    failure,
    outcomes,
    goAt,
    goReason,
    followUpSentAt,
    startedAt,
    endedAt: deps.clock(),
  });

  const find = (role: Role, phase: Phase) =>
    sessions.find((s) => s.req.role === role && s.req.phase === phase);

  // 1. second developer first.
  const secondId = deps.sessionId("second");
  if (
    !start({
      role: "second",
      phase: "task",
      prompt: cfg.prompts.second,
      sessionId: secondId,
      resume: false,
    })
  ) {
    return finish();
  }
  const secondStart = deps.clock();
  let merged = false;
  let firstEndedChecked = false;
  // Under "together" the GO doesn't wait for the second's work, but the probe also records when that work began
  // (the recorder's verdict needs it), so keep probing until it fires, once more after the second ends.
  let workSeen = false;
  let workProbedAfterEnd = false;

  for (;;) {
    // Let settled session promises run their bookkeeping.
    await Promise.resolve();
    await Promise.resolve();

    while (seenOutcomes < outcomes.length) {
      const o = outcomes[seenOutcomes++] as SessionOutcome;
      deps.log(
        `${o.role}/${o.phase} ended (turns ${o.turns}, $${o.costUsd.toFixed(2)}${o.breach ? `, breach ${o.breach.kind}` : ""})`,
      );
      if (o.breach && !failure) failure = o.breach;
    }
    if (!failure) failure = checkRun(startedAt, deps.clock(), cfg.limits);
    if (failure) {
      await stopAll(failure);
      return finish();
    }

    const second = find("second", "task") as Running;
    let first = find("first", "task");

    if (goAt === null) {
      if (cfg.startRule === "together") {
        goReason = "together";
      } else if (second.outcome) {
        goReason = "second_ended";
      } else if (await probe("secondHasStarted", deps.secondHasStarted)) {
        goReason = "work";
      } else if (deps.clock() - secondStart >= cfg.goFallbackMs) {
        goReason = "fallback";
      }
      if (goReason) {
        goAt = deps.clock();
        deps.log(`GO (${goReason})`);
        if (
          !start({
            role: "first",
            phase: "task",
            prompt: cfg.prompts.first,
            sessionId: deps.sessionId("first"),
            resume: false,
          })
        ) {
          await stopAll(failure ?? UNKNOWN);
          return finish();
        }
        first = find("first", "task");
      }
    } else if (first) {
      if (cfg.startRule === "together" && !workSeen && !workProbedAfterEnd) {
        if (second.outcome) workProbedAfterEnd = true;
        workSeen = await probe("secondHasStarted", deps.secondHasStarted);
      }
      if (first.outcome && !firstEndedChecked) {
        firstEndedChecked = true;
        if (!merged) merged = await probe("firstMergeOnStaging", deps.firstMergeOnStaging);
        if (!merged) {
          failure = {
            kind: "no_first_merge",
            role: "first",
            detail: "first session ended without its merge on staging; follow-up not sent",
          };
          await stopAll(failure);
          return finish();
        }
      }
      if (second.outcome && followUpSentAt === null) {
        if (!merged) merged = await probe("firstMergeOnStaging", deps.firstMergeOnStaging);
        if (merged) {
          const ok = start({
            role: "second",
            phase: "followup",
            prompt: cfg.prompts.followUp,
            sessionId: second.req.sessionId,
            resume: true,
          });
          if (!ok) {
            await stopAll(failure ?? UNKNOWN);
            return finish();
          }
          followUpSentAt = deps.clock();
        }
      }
      if (followUpSentAt !== null && running().length === 0) return finish();
    }

    await deps.sleep(cfg.pollMs);
  }
}
