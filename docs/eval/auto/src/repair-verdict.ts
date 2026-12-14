#!/usr/bin/env node
// Repair a published run whose consumer work start was missed (the agents write through Bash, so the recorder's
// replay can't see it): recompute the verdict from the data already on eval-data with the given work start,
// reclassify the runner's status with it, and republish. Needs no test-repo state, so it works on older runs too
// (rejudge.ts only works on the newest).
//
//   node docs/eval/auto/src/repair-verdict.ts <auto-runId> <work-start ISO> "<where the work start came from>"
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { computeVerdict, publish } from "../../record-run.mjs";
import { type RunResult, withVerdict } from "./result.ts";

const [runId, workStartedAt, source] = process.argv.slice(2);
if (!runId || !workStartedAt || !Number.isFinite(Date.parse(workStartedAt)) || !source) {
  console.error(
    'usage: repair-verdict.ts <auto-runId> <work-start ISO> "<source of the work start>"',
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
const iso = new Date(workStartedAt).toISOString();

const second = await rj(join(dir, "second", "summary.json"));
second.workStartedAt = iso;
await writeFile(join(dir, "second", "summary.json"), JSON.stringify(second, null, 1));
const first = await rj(join(dir, "first", "summary.json"));
const { merges } = await rj(join(dir, "first", "git.json"));
const who = async (r: string) => rj(join(dir, r, "who.json"));
const verdict = computeVerdict({
  arm: (await who("first")).arm,
  first,
  second,
  merges,
  people: { first: (await who("first")).person, second: (await who("second")).person },
  priorRuns: [],
});
const text = JSON.stringify(verdict, null, 1);
for (const f of [
  "first/verdict.json",
  "second/verdict.json",
  "verdict-seen-by-first.json",
  "verdict-seen-by-second.json",
])
  await writeFile(join(dir, f), text);

const fixed = { ...withVerdict(old, verdict), workStartedAt: iso, workStartSource: source };
await writeFile(resultPath, `${JSON.stringify(fixed, null, 2)}\n`);
const auto = await rj(join(dir, "auto.json"));
const fixedAuto = withVerdict({ ...old, ...auto }, verdict);
await writeFile(
  join(dir, "auto.json"),
  `${JSON.stringify({ ...auto, verdict, status: fixedAuto.status, statusReasons: fixedAuto.statusReasons, workStartedAt: iso, workStartSource: source }, null, 2)}\n`,
);
console.log(
  `${rid}: ${old.status} -> ${fixed.status}; verdict ok ${verdict.ok} ${JSON.stringify(verdict.problems)}`,
);
await publish(
  data,
  `eval-data: ${rid} verdict repaired (consumer work start: ${source})`,
  true,
  console.log,
);
