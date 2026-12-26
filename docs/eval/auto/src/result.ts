import { type Arm, DEV_EFFORT, DEV_MODEL, type Limits } from "./config.ts";
import type { Breach } from "./limits.ts";
import type { OrchestrationResult, Phase, Role, SessionOutcome } from "./orchestrate.ts";
import type { PlanUsage } from "./stream.ts";

export const LOW_SCORE_THRESHOLD = 0.8;

export interface PlanUsageSummary {
  fiveHour: { before: number | null; after: number | null; resetsAt?: string | null };
  weekly: { before: number | null; after: number | null; resetsAt?: string | null };
}

const pct = (v: number | null) => (v === null ? null : Math.round(v * 1000) / 10);

/** Earliest first* and latest last* across sessions, as percentages with one decimal. */
export function summarizePlanUsage(
  outcomes: { startedAt: number; endedAt: number; planUsage: PlanUsage }[],
): PlanUsageSummary {
  const byStart = [...outcomes].sort((a, b) => a.startedAt - b.startedAt);
  const byEnd = [...outcomes].sort((a, b) => b.endedAt - a.endedAt);
  const pick = (list: typeof outcomes, k: keyof PlanUsage) =>
    (list.map((o) => o.planUsage[k]).find((v) => typeof v === "number") as number | undefined) ??
    null;
  const pickStr = (list: typeof outcomes, k: "fiveHourResetsAt" | "sevenDayResetsAt") =>
    list.map((o) => o.planUsage[k]).find((v): v is string => typeof v === "string") ?? null;
  const fiveReset = pickStr(byEnd, "fiveHourResetsAt");
  const weekReset = pickStr(byEnd, "sevenDayResetsAt");
  return {
    fiveHour: {
      before: pct(pick(byStart, "firstFiveHour")),
      after: pct(pick(byEnd, "lastFiveHour")),
      ...(fiveReset ? { resetsAt: fiveReset } : {}),
    },
    weekly: {
      before: pct(pick(byStart, "firstSevenDay")),
      after: pct(pick(byEnd, "lastSevenDay")),
      ...(weekReset ? { resetsAt: weekReset } : {}),
    },
  };
}

export interface DaemonStat {
  restarts: number;
  downtimeSec: number;
  gaveUp: boolean;
}
export type DaemonStats = { first: DaemonStat; second: DaemonStat };
export const noDaemonStats = (): DaemonStats => ({
  first: { restarts: 0, downtimeSec: 0, gaveUp: false },
  second: { restarts: 0, downtimeSec: 0, gaveUp: false },
});

export interface SessionRecord {
  role: Role;
  phase: Phase;
  sessionId: string;
  model: string;
  effort: string;
  startedAt: string;
  endedAt: string;
  durationSec: number;
  turns: number;
  costUsd: number;
  exitCode: number | null;
  resultSubtype: string | null;
  breach: Breach | null;
}

export interface RunResult {
  schema: "als-eval-auto/1";
  runId: string;
  scenario: 1;
  arm: Arm;
  testRepo: string;
  startedAt: string;
  endedAt: string;
  sessions: SessionRecord[];
  limits: Limits;
  failure: Breach | null;
  verdict: unknown | null;
  grade: unknown | null;
  usageSummaries: { first: unknown; second: unknown };
  mergesOnStaging: number;
  cardVersions: number;
  planUsage: PlanUsageSummary;
  daemons: DaemonStats;
  /** agentIds of cards on agent-sync during the run that belong to no session of this run. */
  strayCards: string[];
  status: "pass" | "fail" | "low_score" | "invalid";
  statusReasons: string[];
  /** Set by publish.ts after the push to eval-data; never changes `status`. */
  published?: boolean;
  publishError?: string;
  /** The recorder's run id on eval-data (`s1-<arm>-<runId>`), when it was published. */
  recorderRunId?: string;
}

/** model/effort record what we launched with (they are fixed), not what was observed. */
export function toSessionRecord(o: SessionOutcome): SessionRecord {
  return {
    role: o.role,
    phase: o.phase,
    sessionId: o.sessionId,
    model: DEV_MODEL,
    effort: DEV_EFFORT,
    startedAt: new Date(o.startedAt).toISOString(),
    endedAt: new Date(o.endedAt).toISOString(),
    durationSec: Math.round((o.endedAt - o.startedAt) / 1000),
    turns: o.turns,
    costUsd: o.costUsd,
    exitCode: o.exitCode,
    resultSubtype: o.result?.subtype ?? null,
    breach: o.breach,
  };
}

/** The agentIds this run's sessions publish under: `<login>--<first 8 hex of the session id>` (ARCHITECTURE §2.1). */
export function expectedAgentIds(
  logins: { first: string; second: string },
  sessionIds: { first: string; second: string },
): string[] {
  return (["first", "second"] as const).map((r) => `${logins[r]}--${sessionIds[r].slice(0, 8)}`);
}

/** Only the als arm publishes cards: so no agentId is expected there and any card is stray. */
export function expectedIdsForArm(
  arm: Arm,
  logins: { first: string; second: string },
  sessionIds: { first: string; second: string },
): string[] {
  return arm === "als" ? expectedAgentIds(logins, sessionIds) : [];
}

/**
 * Cards on agent-sync during the run from any other agent. agent-sync is deleted at the start of every run, so
 * one of these means the agents saw a teammate that wasn't part of the run (in auto-20261213-053936 the previous
 * run's sessions came back as idle cards). Sorted, without duplicates.
 */
export function strayAgentIds(cards: { agentId?: unknown }[], expected: string[]): string[] {
  const ok = new Set(expected);
  const stray = cards
    .map((c) => (typeof c.agentId === "string" ? c.agentId : "<no agentId>"))
    .filter((id) => !ok.has(id));
  return [...new Set(stray)].sort();
}

/**
 * The staging commit to grade "before the follow-up": the consumer's own merge, i.e. the second feature merge by
 * time. With ALS the consumer should already have adapted to the producer's refactor here; without it, the
 * follow-up prompt has to fix things. Null when there is no second merge, or when it is the final staging tip
 * (then the final grade already says it).
 */
export function consumerMergeSha(
  merges: { sha: string; at: string }[],
  finalSha: string | null,
): string | null {
  const ordered = [...merges].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const cm = ordered[1];
  if (!cm) return null;
  return finalSha && cm.sha === finalSha ? null : cm.sha;
}

export interface StagingCommit {
  sha: string;
  parents: string[];
  at: string;
}

/**
 * Where the consumer's work first sat on staging together with the producer's. When the consumer merges from a stale
 * local staging, git rejects its push, so that merge commit (what gradeAtConsumerMerge grades) was never on the
 * remote; what landed is the later commit that joins both. Same commit as the merge when it already contained the
 * producer's. Null without two merges, or when nothing joins them.
 */
export function consumerLanding(
  staging: StagingCommit[],
  merges: { sha: string; at: string }[],
): { sha: string; at: string; atMerge: boolean } | null {
  const [pm, cm] = [...merges].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  if (!pm || !cm) return null;
  const bySha = new Map(staging.map((c) => [c.sha, c]));
  const contains = (from: string, target: string) => {
    const todo = [from];
    const seen = new Set<string>();
    for (let s = todo.pop(); s !== undefined; s = todo.pop()) {
      if (s === target) return true;
      if (seen.has(s)) continue;
      seen.add(s);
      todo.push(...(bySha.get(s)?.parents ?? []));
    }
    return false;
  };
  const joined = staging.filter((c) => contains(c.sha, pm.sha) && contains(c.sha, cm.sha));
  // The first one is the one no other joined commit is an ancestor of.
  const first = joined.find((c) => !joined.some((d) => d.sha !== c.sha && contains(c.sha, d.sha)));
  return first ? { sha: first.sha, at: first.at, atMerge: first.sha === cm.sha } : null;
}

/** consumerLanding with its grade; a grading error is recorded, never thrown. */
export async function gradeLanding(
  landing: ReturnType<typeof consumerLanding>,
  gradeSha: (sha: string) => Promise<unknown>,
) {
  if (!landing) return null;
  const grade = await gradeSha(landing.sha).catch((e: unknown) => ({
    error: e instanceof Error ? e.message : String(e),
  }));
  return { ...landing, grade };
}

/** Why a run can't be compared at all: stray cards, a lost daemon, or the wrong model or effort. */
export function invalidReasons(i: {
  observedModels: string[];
  observedEfforts: string[];
  daemons?: DaemonStats;
  strayCards?: string[];
}): string[] {
  if (i.strayCards?.length)
    return [`cards from outside this run were on agent-sync: ${i.strayCards.join(", ")}`];
  const daemons = i.daemons ?? noDaemonStats();
  const gaveUp = (["first", "second"] as const).filter((r) => daemons[r].gaveUp);
  if (gaveUp.length > 0)
    return gaveUp.map((r) => `ALS daemon for ${r} stopped and could not be restarted`);
  const reasons: string[] = [];
  const badModels = i.observedModels.filter((m) => m !== DEV_MODEL);
  const badEfforts = i.observedEfforts.filter((e) => e !== DEV_EFFORT);
  if (badModels.length)
    reasons.push(`unexpected model(s): ${badModels.join(", ")} (expected ${DEV_MODEL})`);
  if (badEfforts.length)
    reasons.push(`unexpected effort(s): ${badEfforts.join(", ")} (expected ${DEV_EFFORT})`);
  return reasons;
}

export function classify(i: {
  failure: Breach | null;
  verdict: { ok: boolean; complete: boolean; problems: string[] } | null;
  grade: { passed: number; total: number; error?: string } | null;
  observedModels: string[];
  observedEfforts: string[];
  daemons?: DaemonStats;
  strayCards?: string[];
}): { status: RunResult["status"]; reasons: string[] } {
  if (i.failure) return { status: "fail", reasons: [i.failure.detail] };

  const invalid = invalidReasons(i);
  if (invalid.length) return { status: "invalid", reasons: invalid };
  const daemons = i.daemons ?? noDaemonStats();
  const daemonNotes = (["first", "second"] as const)
    .filter((r) => daemons[r].restarts > 0)
    .map(
      (r) =>
        `ALS daemon for ${r} restarted ${daemons[r].restarts} time(s), down ${daemons[r].downtimeSec}s`,
    );
  const notes = [
    ...(i.observedEfforts.length === 0 ? ["effort not recorded in transcripts"] : []),
    ...daemonNotes,
  ];

  if (!i.verdict?.complete || !i.verdict.ok) {
    const problems = i.verdict?.problems ?? [];
    return {
      status: "fail",
      reasons: [...(problems.length ? problems : ["no complete verdict"]), ...notes],
    };
  }
  if (!i.grade || i.grade.error || !(i.grade.total > 0)) {
    return {
      status: "fail",
      reasons: [`grading missing or failed${i.grade?.error ? `: ${i.grade.error}` : ""}`, ...notes],
    };
  }
  const score = i.grade.passed / i.grade.total;
  if (score < LOW_SCORE_THRESHOLD) {
    return {
      status: "low_score",
      reasons: [`grade ${i.grade.passed}/${i.grade.total} below ${LOW_SCORE_THRESHOLD}`, ...notes],
    };
  }
  return { status: "pass", reasons: notes };
}

export function buildResult(i: {
  arm?: Arm;
  runId: string;
  testRepo: string;
  limits: Limits;
  orchestration: OrchestrationResult;
  verdict: { ok: boolean; complete: boolean; problems: string[] } | null;
  grade: { passed: number; total: number; error?: string } | null;
  usageSummaries: { first: unknown; second: unknown };
  mergesOnStaging: number;
  cardVersions: number;
  observedModels: string[];
  observedEfforts: string[];
  daemons?: DaemonStats;
  strayCards?: string[];
}): RunResult {
  const o = i.orchestration;
  const { status, reasons } = classify({
    failure: o.failure,
    verdict: i.verdict,
    grade: i.grade,
    observedModels: i.observedModels,
    observedEfforts: i.observedEfforts,
    ...(i.daemons ? { daemons: i.daemons } : {}),
    ...(i.strayCards ? { strayCards: i.strayCards } : {}),
  });
  return {
    schema: "als-eval-auto/1",
    runId: i.runId,
    scenario: 1,
    arm: i.arm ?? "als",
    testRepo: i.testRepo,
    startedAt: new Date(o.startedAt).toISOString(),
    endedAt: new Date(o.endedAt).toISOString(),
    sessions: o.outcomes.map(toSessionRecord),
    limits: i.limits,
    failure: o.failure,
    verdict: i.verdict,
    grade: i.grade,
    usageSummaries: i.usageSummaries,
    mergesOnStaging: i.mergesOnStaging,
    cardVersions: i.cardVersions,
    planUsage: summarizePlanUsage(o.outcomes),
    daemons: i.daemons ?? noDaemonStats(),
    strayCards: i.strayCards ?? [],
    status,
    statusReasons: reasons,
  };
}

/**
 * The result with a corrected verdict and the status classify gives with it, everything else as recorded
 * (repair-verdict.ts: a published run whose consumer work start was missed).
 */
export function withVerdict(
  r: RunResult,
  verdict: { ok: boolean; complete: boolean; problems: string[] },
): RunResult {
  const summaries = r.usageSummaries as Record<
    string,
    { models?: string[]; efforts?: string[] } | undefined
  >;
  const all = (k: "models" | "efforts") => [
    ...new Set([...(summaries.first?.[k] ?? []), ...(summaries.second?.[k] ?? [])]),
  ];
  const { status, reasons } = classify({
    failure: r.failure,
    verdict,
    grade: r.grade as { passed: number; total: number; error?: string } | null,
    observedModels: all("models"),
    observedEfforts: all("efforts"),
    daemons: r.daemons,
    strayCards: r.strayCards,
  });
  return { ...r, verdict, status, statusReasons: reasons };
}
