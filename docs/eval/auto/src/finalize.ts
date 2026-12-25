import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { main as exportMain } from "../../export-usage.mjs";
import { gradeRun } from "../../grade-run.mjs";
import {
  computeVerdict,
  fetchTasklane,
  git,
  landedMerges,
  sanitizeLog,
  summarizeUsage,
} from "../../record-run.mjs";
import type { RunConfig } from "./config.ts";
import type { DaemonHandle } from "./daemon.ts";
import {
  type DaemonActivity,
  extractConsumerPhases,
  parseDaemonLogSummary,
  summarizeCards,
} from "./metrics.ts";
import type { OrchestrationResult } from "./orchestrate.ts";
import {
  buildResult,
  consumerLanding,
  consumerMergeSha,
  type DaemonStats,
  expectedIdsForArm,
  gradeLanding,
  noDaemonStats,
  type RunResult,
  strayAgentIds,
} from "./result.ts";

type Role = "first" | "second";

export interface FinalizeInput {
  config: RunConfig;
  runDir: string;
  clones: Record<Role, string>;
  daemons: Partial<Record<Role, DaemonHandle>>;
  orchestration: OrchestrationResult;
  startIso: string;
  workStartedAt: string | null;
  sessionIds: Record<Role, string>;
  settleMs?: number;
  log: (m: string) => void;
}

export async function stopDaemonsAndSaveLogs(
  daemons: Partial<Record<Role, DaemonHandle>>,
  runDir: string,
) {
  await mkdir(runDir, { recursive: true });
  for (const role of ["first", "second"] as const) {
    const d = daemons[role];
    if (!d) continue;
    await d.stop().catch(() => {});
    await writeFile(join(runDir, `${role}-daemon.log`), sanitizeLog(d.log()));
  }
}

/** Read after the daemons are stopped, so downtime that never ended is counted up to stop(). */
export function collectDaemonStats(daemons: Partial<Record<Role, DaemonHandle>>): DaemonStats {
  const stats = noDaemonStats();
  for (const role of ["first", "second"] as const) {
    const d = daemons[role];
    if (d) {
      stats[role] = {
        restarts: d.restarts(),
        downtimeSec: Math.round(d.downtimeMs() / 1000),
        gaveUp: d.gaveUp(),
      };
    }
  }
  return stats;
}

export async function finalize(i: FinalizeInput): Promise<RunResult> {
  const { config, runDir, log } = i;
  // Let the daemons publish their final cards before stopping them.
  await new Promise((r) => setTimeout(r, i.settleMs ?? 20_000));
  await stopDaemonsAndSaveLogs(i.daemons, runDir);
  // Control: no daemons ran, so there are no stats to collect.
  const daemonStats = config.arm === "control" ? noDaemonStats() : collectDaemonStats(i.daemons);

  const summaries: Record<
    string,
    ReturnType<typeof summarizeUsage> & { workStartedAt?: string | null }
  > = {};
  const exportedByRole: Record<string, unknown> = {};
  for (const role of ["first", "second"] as const) {
    const out = join(runDir, `${role}-usage.json`);
    await exportMain(
      ["--repo-path", i.clones[role], "--since", i.startIso, "--out", out],
      () => {},
    );
    const exp = JSON.parse(await readFile(out, "utf8"));
    exportedByRole[role] = exp;
    summaries[role] = summarizeUsage(exp);
  }
  (summaries.second as { workStartedAt?: string | null }).workStartedAt = i.workStartedAt;
  const followUpSentAt = i.orchestration.followUpSentAt
    ? new Date(i.orchestration.followUpSentAt).toISOString()
    : null;
  const consumerPhases = extractConsumerPhases(
    (exportedByRole.second as Parameters<typeof extractConsumerPhases>[0]) ?? {},
    followUpSentAt,
  );
  const daemonActivity: { first: DaemonActivity | null; second: DaemonActivity | null } = {
    first: i.daemons.first ? parseDaemonLogSummary(sanitizeLog(i.daemons.first.log())) : null,
    second: i.daemons.second ? parseDaemonLogSummary(sanitizeLog(i.daemons.second.log())) : null,
  };

  const { staging, cards } = await fetchTasklane(i.clones.first, i.startIso);
  const merges = landedMerges(staging);
  const verdict = computeVerdict({
    arm: config.arm,
    first: summaries.first,
    second: summaries.second,
    merges,
    people: { first: config.logins.first, second: config.logins.second },
    priorRuns: [],
  });

  let grade: { passed: number; total: number; error?: string } | null = null;
  if (config.grade && merges.length > 0) {
    try {
      grade = await gradeRun({
        repoPath: i.clones.first,
        ref: "refs/als-recorder/staging",
        log: log as unknown as () => void,
      });
    } catch (e) {
      grade = { passed: 0, total: 0, error: e instanceof Error ? e.message : String(e) };
    }
  }

  // The grade at the consumer's own merge, before the follow-up fixed anything (see consumerMergeSha).
  let gradeAtConsumerMerge: unknown = null;
  if (config.grade && grade && !grade.error) {
    const sha = consumerMergeSha(merges, (grade as { sha?: string }).sha ?? null);
    if (sha) {
      try {
        gradeAtConsumerMerge = await gradeRun({
          repoPath: i.clones.first,
          ref: sha,
          log: (() => {}) as never,
        });
      } catch (e) {
        gradeAtConsumerMerge = { error: e instanceof Error ? e.message : String(e) };
      }
    } else gradeAtConsumerMerge = grade;
  }

  const consumerLandingGrade = await gradeLanding(
    consumerLanding(staging, merges),
    async (sha) =>
      // The final and at-merge grades often cover the same commit; don't grade it twice.
      [grade, gradeAtConsumerMerge].find((g) => (g as { sha?: string } | null)?.sha === sha) ??
      gradeRun({ repoPath: i.clones.first, ref: sha, log: (() => {}) as never }),
  );

  // Did the consumer pull/merge the producer's staging commit into their feature branch before merging into staging?
  let consumerSyncedBeforeMerge: boolean | null = null;
  const orderedMerges = [...merges].sort(
    (a: { at: string }, b: { at: string }) => Date.parse(a.at) - Date.parse(b.at),
  );
  if (orderedMerges.length >= 2) {
    const pm = orderedMerges[0] as { sha: string };
    const cm = orderedMerges[1] as { parents?: string[] };
    const featureTip = cm.parents?.[1];
    if (pm.sha && featureTip) {
      consumerSyncedBeforeMerge = await git(i.clones.first, [
        "merge-base",
        "--is-ancestor",
        pm.sha,
        featureTip,
      ]).then(
        () => true,
        () => false,
      );
    }
  }

  // agent-sync stays empty in the control arm, so any card there is stray.
  const expectedIds = expectedIdsForArm(config.arm, config.logins, i.sessionIds);
  const first = summaries.first;
  const second = summaries.second;
  const result = buildResult({
    arm: config.arm,
    runId: config.runId,
    testRepo: config.testRepo,
    limits: config.limits,
    orchestration: i.orchestration,
    verdict,
    grade,
    usageSummaries: { first, second },
    mergesOnStaging: merges.length,
    cardVersions: cards.length,
    daemons: daemonStats,
    strayCards: strayAgentIds(cards, expectedIds),
    observedModels: [...new Set([...(first?.models ?? []), ...(second?.models ?? [])])] as string[],
    observedEfforts: [
      ...new Set([...(first?.efforts ?? []), ...(second?.efforts ?? [])]),
    ] as string[],
  });
  (result as RunResult & { gradeAtConsumerMerge?: unknown }).gradeAtConsumerMerge =
    gradeAtConsumerMerge;
  (result as RunResult & { consumerLanding?: unknown }).consumerLanding = consumerLandingGrade;
  (result as RunResult & { consumerPhases?: unknown }).consumerPhases = consumerPhases;
  (result as RunResult & { daemonActivity?: unknown }).daemonActivity = daemonActivity;
  (result as RunResult & { cardsSummary?: unknown }).cardsSummary = summarizeCards(cards);
  (result as RunResult & { consumerSyncedBeforeMerge?: boolean | null }).consumerSyncedBeforeMerge =
    consumerSyncedBeforeMerge;
  (result as RunResult & { followUpSentAt?: string | null }).followUpSentAt = followUpSentAt;
  // When the second agent began working, as the runner's probe saw it: the recorder's replay needs it (publish.ts).
  (result as RunResult & { workStartedAt?: string | null }).workStartedAt = i.workStartedAt;
  // Which start rule the run used: runs are only comparable under the same rule (orchestrate.ts startRule).
  (result as RunResult & { startRule?: string }).startRule = config.startRule;
  // The recorder reads this precomputed grade (record-run.mjs --grade-file) instead of grading again.
  if (grade) await writeFile(join(runDir, "grade.json"), `${JSON.stringify(grade, null, 1)}\n`);
  await writeResult(runDir, result, log);
  return result;
}

export async function writeResult(runDir: string, result: RunResult, log: (m: string) => void) {
  await mkdir(runDir, { recursive: true });
  const path = join(runDir, "result.json");
  await writeFile(path, `${JSON.stringify(result, null, 2)}\n`);
  log(
    `status: ${result.status}${result.statusReasons.length ? ` (${result.statusReasons.join("; ")})` : ""}`,
  );
  log(`result: ${path}`);
}
