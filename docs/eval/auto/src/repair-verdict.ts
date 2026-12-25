#!/usr/bin/env node
// Repair a published run from the data on eval-data and the commits still in the runner's clone. It recomputes the
// verdict, reclassifies the runner's status with it, and republishes. Works on older runs too (rejudge.ts only
// works on the newest).
//
//   --work-start <ISO> --source "<where it came from>"   the consumer's work start was missed
//   --rescan-merges                                      find the merges and their grades again from the run's tip
//   --dry-run                                            print the result, change nothing
//
//   node docs/eval/auto/src/repair-verdict.ts <auto-runId> [options]
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { gradeRun } from "../../grade-run.mjs";
import { computeVerdict, landedMerges, publish, stagingLog } from "../../record-run.mjs";
import {
  consumerLanding,
  consumerMergeSha,
  gradeLanding,
  type RunResult,
  withVerdict,
} from "./result.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    "work-start": { type: "string" },
    source: { type: "string" },
    "rescan-merges": { type: "boolean", default: false },
    "dry-run": { type: "boolean", default: false },
  },
});
const runId = positionals[0];
const start = values["work-start"];
if (
  !runId ||
  (!start && !values["rescan-merges"]) ||
  (start && (!Number.isFinite(Date.parse(start)) || !values.source))
) {
  console.error(
    'usage: repair-verdict.ts <auto-runId> [--work-start <ISO> --source "<text>"] [--rescan-merges] [--dry-run]',
  );
  process.exit(2);
}
const root = join(homedir(), ".als-eval-auto");
const resultPath = join(root, "runs", runId, "result.json");
const rj = async (p: string) => JSON.parse(await readFile(p, "utf8"));
const old: RunResult = await rj(resultPath);
const rid = old.recorderRunId ?? `s1-${old.arm}-${runId}`;
const data = join(root, "eval-data");
const dir = join(data, "runs", rid);
const second = await rj(join(dir, "second", "summary.json"));
const extra: Record<string, unknown> = {};
const why: string[] = [];
if (start) {
  second.workStartedAt = new Date(start).toISOString();
  extra.workStartedAt = second.workStartedAt;
  extra.workStartSource = values.source;
  why.push(`consumer work start: ${values.source}`);
}
const first = await rj(join(dir, "first", "summary.json"));
const gits = {
  first: await rj(join(dir, "first", "git.json")),
  second: await rj(join(dir, "second", "git.json")),
};
let { merges } = gits.first;
if (values["rescan-merges"]) {
  const repoPath = join(root, "clones", "first");
  const newest = [...(gits.first.staging ?? []), ...merges].sort(
    (a, b) => Date.parse(b.at) - Date.parse(a.at),
  )[0];
  if (!newest) throw new Error(`${rid}: no staging commit recorded, nothing to rescan`);
  const since = new Date(Date.parse(old.startedAt) - 10 * 60_000).toISOString();
  const staging = await stagingLog(repoPath, newest.sha, since);
  if (!staging.length) throw new Error(`${rid}: ${newest.sha} is no longer in ${repoPath}`);
  merges = landedMerges(staging);
  for (const g of Object.values(gits)) Object.assign(g, { staging, merges });
  const grades = new Map<string, Promise<unknown>>();
  const gradeSha = (sha: string) => {
    if (!grades.has(sha))
      grades.set(sha, gradeRun({ repoPath, ref: sha, log: (() => {}) as never }));
    return grades.get(sha) as Promise<unknown>;
  };
  const cm = consumerMergeSha(merges, null);
  extra.gradeAtConsumerMerge = cm
    ? await gradeSha(cm).catch((e: unknown) => ({
        error: e instanceof Error ? e.message : String(e),
      }))
    : null;
  extra.consumerLanding = await gradeLanding(consumerLanding(staging, merges), gradeSha);
  extra.mergesOnStaging = merges.length;
  why.push("merges found again from the full staging history");
}
const who = async (r: string) => rj(join(dir, r, "who.json"));
const verdict = computeVerdict({
  arm: (await who("first")).arm,
  first,
  second,
  merges,
  people: { first: (await who("first")).person, second: (await who("second")).person },
  priorRuns: [],
});
const show = (g: unknown) => {
  const x = g as { passed?: number; total?: number; error?: string } | null | undefined;
  return x ? (x.error ?? `${x.passed}/${x.total}`) : "-";
};
const fixed = { ...withVerdict(old, verdict), ...extra };
const landing = extra.consumerLanding as { grade: unknown; atMerge: boolean } | null | undefined;
console.log(
  `${rid}: ${old.status} -> ${fixed.status}; verdict ok ${verdict.ok} ${JSON.stringify(verdict.problems)}; gap ${verdict.facts.mergeGapSec}s; at merge ${show(extra.gradeAtConsumerMerge)}, landed ${show(landing?.grade)}${landing && !landing.atMerge ? " (later commit)" : ""}`,
);
if (values["dry-run"]) process.exit(0);

await writeFile(join(dir, "second", "summary.json"), JSON.stringify(second, null, 1));
if (values["rescan-merges"])
  for (const r of ["first", "second"] as const)
    await writeFile(join(dir, r, "git.json"), JSON.stringify(gits[r], null, 1));
const text = JSON.stringify(verdict, null, 1);
for (const f of [
  "first/verdict.json",
  "second/verdict.json",
  "verdict-seen-by-first.json",
  "verdict-seen-by-second.json",
])
  await writeFile(join(dir, f), text);
await writeFile(resultPath, `${JSON.stringify(fixed, null, 2)}\n`);
const auto = await rj(join(dir, "auto.json"));
const fixedAuto = withVerdict({ ...old, ...auto }, verdict);
await writeFile(
  join(dir, "auto.json"),
  `${JSON.stringify({ ...auto, ...extra, verdict, status: fixedAuto.status, statusReasons: fixedAuto.statusReasons }, null, 2)}\n`,
);
await publish(data, `eval-data: ${rid} verdict repaired (${why.join("; ")})`, true, console.log);
