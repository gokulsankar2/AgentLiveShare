/** `result.json` of a landing run (schema als-eval-landing/1). Pure. */
import type { Arm, Limits } from "./config.ts";
import type { LandingRun } from "./landing.ts";
import {
  type DaemonStats,
  invalidReasons,
  noDaemonStats,
  type PlanUsageSummary,
  type SessionRecord,
  summarizePlanUsage,
  toSessionRecord,
} from "./result.ts";

export const LANDING_SCHEMA = "als-eval-landing/1";
export const HIDDEN_CLASH_CHECK = "throughput-completed-at";

export interface LandingResultFile {
  schema: typeof LANDING_SCHEMA;
  runId: string;
  arm: Arm;
  testRepo: string;
  startedAt: string;
  endedAt: string;
  status: "valid" | "invalid";
  reason: string | null;
  sessions: (SessionRecord & { outputTokens: number | null })[];
  attempts: {
    role: string;
    at: string;
    durationSec: number;
    outcome: string;
    branch: string | null;
    sha: string | null;
    files: string[];
    failedChecks: { id: string; name: string }[];
    grade: unknown;
    failure: string | null;
  }[];
  followUps: number;
  firstTimeRight: boolean;
  /** Did the hidden clash check pass on the second branch's first attempt? Null if it wasn't reached. */
  hiddenClashFirst: boolean | null;
  solved: boolean;
  repairOutputTokens: number | null;
  totalOutputTokens: number | null;
  repairSec: number;
  endedFirst: string | null;
  limits: Limits;
  planUsage: PlanUsageSummary;
  daemons: DaemonStats;
  strayCards: string[];
  cardVersions: number;
}

/** Null when any of them is unknown: a partial sum would look like a cheap run. */
const sum = (values: (number | null)[]): number | null =>
  values.reduce<number | null>((a, v) => (a === null || v === null ? null : a + v), 0);

export function buildLandingResult(i: {
  arm: Arm;
  runId: string;
  testRepo: string;
  limits: Limits;
  run: LandingRun;
  daemons?: DaemonStats;
  strayCards?: string[];
  cardVersions?: number;
  observedModels?: string[];
  observedEfforts?: string[];
}): LandingResultFile {
  const { run } = i;
  const sessions = run.outcomes.map((o) => ({
    ...toSessionRecord(o),
    outputTokens: o.result?.outputTokens ?? null,
  }));
  const followUpSessions = sessions.filter((s) => s.phase === "followup");
  const second = run.attempts.filter((a) => a.role === "second");
  const first = second[0];
  const clash = first?.result?.grade?.checks.find((c) => c.id === HIDDEN_CLASH_CHECK)?.ok;
  const totalOutputTokens = sum(sessions.map((s) => s.outputTokens));

  const problems = [
    ...(run.reason ? [run.reason] : []),
    ...invalidReasons({
      observedModels: i.observedModels ?? [],
      observedEfforts: i.observedEfforts ?? [],
      ...(i.daemons ? { daemons: i.daemons } : {}),
      ...(i.strayCards ? { strayCards: i.strayCards } : {}),
    }),
  ];
  if (!problems.length && totalOutputTokens === null)
    problems.push("a session reported no output tokens");

  return {
    schema: LANDING_SCHEMA,
    runId: i.runId,
    arm: i.arm,
    testRepo: i.testRepo,
    startedAt: new Date(run.startedAt).toISOString(),
    endedAt: new Date(run.endedAt).toISOString(),
    status: problems.length ? "invalid" : "valid",
    reason: problems.length ? problems.join("; ") : null,
    sessions,
    attempts: run.attempts.map((a) => ({
      role: a.role,
      at: new Date(a.startedAt).toISOString(),
      durationSec: Math.round((a.endedAt - a.startedAt) / 1000),
      outcome: a.outcome,
      branch: a.result?.branch ?? null,
      sha: a.result?.sha ?? null,
      files: a.result?.files ?? [],
      failedChecks: a.result?.failedChecks ?? [],
      grade: a.result?.grade ?? null,
      failure: a.result?.failure ?? null,
    })),
    followUps: run.followUps,
    firstTimeRight: first?.outcome === "landed",
    hiddenClashFirst: clash ?? null,
    solved: second.some((a) => a.outcome === "landed"),
    repairOutputTokens: sum(followUpSessions.map((s) => s.outputTokens)),
    totalOutputTokens,
    repairSec: followUpSessions.reduce((a, s) => a + s.durationSec, 0),
    endedFirst: run.endedFirst,
    limits: i.limits,
    planUsage: summarizePlanUsage(run.outcomes),
    daemons: i.daemons ?? noDaemonStats(),
    strayCards: i.strayCards ?? [],
    cardVersions: i.cardVersions ?? 0,
  };
}
