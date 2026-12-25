#!/usr/bin/env node
// Re-judge a finished run from its saved result.json and the test repo's current state, then republish it.
//
// For when the judging was wrong but the run itself was fine: in auto-20261213-060039 the recorder's fetch failed on
// the missing agent-sync branch of a control run and judged a stale staging. A re-run costs about 15% of a Pro 5-hour
// window, so re-judging is worth it, but only while the remote still holds that run: the next run resets staging.
// So it refuses unless this is the newest run in the work dir.
//
// Usage: node docs/eval/auto/src/rejudge.ts <runId> [--work-dir <dir>] [--no-publish]

import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { main as exportMain } from "../../export-usage.mjs";
import { gradeRun } from "../../grade-run.mjs";
import { computeVerdict, fetchTasklane, landedMerges, summarizeUsage } from "../../record-run.mjs";
import { DEFAULT_TEST_REPO } from "./config.ts";
import { publishRun, realPublishDeps, withPublishOutcome } from "./publish.ts";
import {
  classify,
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
const ROLES: Role[] = ["first", "second"];
const LOGINS = { first: "als-sim-first", second: "als-sim-second" };

/** Run ids sort by time (auto-YYYYMMDD-HHMMSS). Only the newest run's state is still on the remote. */
export function isNewestRun(runId: string, allRunIds: string[]): boolean {
  return [...allRunIds].sort().at(-1) === runId;
}

export async function main(argv: string[], log = (m: string) => console.log(m)): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      "work-dir": { type: "string" },
      "no-publish": { type: "boolean", default: false },
    },
  });
  const runId = positionals[0];
  if (!runId || !/^auto-\d{8}-\d{6}$/.test(runId)) {
    log("usage: rejudge.ts <auto-YYYYMMDD-HHMMSS> [--work-dir <dir>] [--no-publish]");
    return 2;
  }
  const workDir = values["work-dir"] ?? join(homedir(), ".als-eval-auto");
  const runDir = join(workDir, "runs", runId);
  const resultPath = join(runDir, "result.json");
  if (!existsSync(resultPath)) {
    log(`no result.json in ${runDir}`);
    return 1;
  }
  const others = (await readdir(join(workDir, "runs"))).filter((d) => /^auto-\d{8}-\d{6}$/.test(d));
  if (!isNewestRun(runId, others)) {
    log(
      `${runId} is not the newest run: the test repo has been reset since, so it can't be re-judged`,
    );
    return 1;
  }
  const old = JSON.parse(await readFile(resultPath, "utf8")) as RunResult & {
    arm: "als" | "control";
    sessions: { role: Role; sessionId: string }[];
    daemons?: DaemonStats;
  };
  const arm = old.arm;
  const startIso = old.startedAt;
  const clones = {
    first: join(workDir, "clones", "first"),
    second: join(workDir, "clones", "second"),
  };

  const summaries: Record<Role, ReturnType<typeof summarizeUsage>> = {} as never;
  for (const role of ROLES) {
    const out = join(runDir, `${role}-usage.json`);
    await exportMain(["--repo-path", clones[role], "--since", startIso, "--out", out], () => {});
    summaries[role] = summarizeUsage(JSON.parse(await readFile(out, "utf8")));
  }
  // The second agent's work start as the runner's probe saw it live; a re-judge can't see it again.
  const workStartedAt = (old as { workStartedAt?: string | null }).workStartedAt ?? null;
  (summaries.second as { workStartedAt?: string | null }).workStartedAt = workStartedAt;
  const { staging, cards } = await fetchTasklane(clones.first, startIso);
  const merges = landedMerges(staging);
  const verdict = computeVerdict({
    arm,
    first: summaries.first,
    second: summaries.second,
    merges,
    people: LOGINS,
    priorRuns: [],
  });
  let grade: { passed: number; total: number; error?: string } | null = null;
  if (merges.length > 0) {
    try {
      grade = await gradeRun({
        repoPath: clones.first,
        ref: "refs/als-recorder/staging",
        log: (() => {}) as never,
      });
      await writeFile(join(runDir, "grade.json"), `${JSON.stringify(grade, null, 1)}\n`);
    } catch (e) {
      grade = { passed: 0, total: 0, error: e instanceof Error ? e.message : String(e) };
    }
  }
  let gradeAtConsumerMerge: unknown = null;
  if (grade && !grade.error) {
    const sha = consumerMergeSha(merges, (grade as { sha?: string }).sha ?? null);
    gradeAtConsumerMerge = sha
      ? await gradeRun({ repoPath: clones.first, ref: sha, log: (() => {}) as never }).catch(
          (e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }),
        )
      : grade;
  }
  const landing = await gradeLanding(
    consumerLanding(staging, merges),
    async (sha) =>
      // The final and at-merge grades often cover the same commit; don't grade it twice.
      [grade, gradeAtConsumerMerge].find((g) => (g as { sha?: string } | null)?.sha === sha) ??
      gradeRun({ repoPath: clones.first, ref: sha, log: (() => {}) as never }),
  );
  const sessionIds = Object.fromEntries(
    ROLES.map((r) => [r, old.sessions.find((s) => s.role === r)?.sessionId ?? ""]),
  ) as Record<Role, string>;
  const strayCards = strayAgentIds(cards, expectedIdsForArm(arm, LOGINS, sessionIds));
  const daemons = old.daemons ?? noDaemonStats();
  const models = [
    ...new Set([...(summaries.first.models ?? []), ...(summaries.second.models ?? [])]),
  ];
  const efforts = [
    ...new Set([...(summaries.first.efforts ?? []), ...(summaries.second.efforts ?? [])]),
  ];
  const { status, reasons } = classify({
    failure: old.failure,
    verdict,
    grade,
    observedModels: models as string[],
    observedEfforts: efforts as string[],
    daemons,
    strayCards,
  });
  const result: RunResult = {
    ...old,
    verdict,
    grade,
    usageSummaries: { first: summaries.first, second: summaries.second },
    mergesOnStaging: merges.length,
    cardVersions: cards.length,
    strayCards,
    status,
    statusReasons: reasons,
    gradeAtConsumerMerge,
    consumerLanding: landing,
    rejudgedAt: new Date().toISOString(),
  } as RunResult;
  log(`${runId}: ${old.status} -> ${status}${reasons.length ? ` (${reasons.join("; ")})` : ""}`);
  log(
    `grade: ${grade ? `${grade.passed}/${grade.total}` : "none"}; merges on staging: ${merges.length}`,
  );
  await writeFile(resultPath, `${JSON.stringify(result, null, 2)}\n`);
  if (values["no-publish"]) return 0;
  const outcome = await publishRun(
    {
      arm,
      runId,
      runDir,
      startIso,
      logins: LOGINS,
      clones,
      dataDir: join(workDir, "eval-data"),
      dataRemote: `https://github.com/${old.testRepo ?? DEFAULT_TEST_REPO}.git`,
      result,
    },
    realPublishDeps(log),
  );
  await writeFile(resultPath, `${JSON.stringify(withPublishOutcome(result, outcome), null, 2)}\n`);
  return outcome.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
