/** `node compare-handoff.ts <workDir>`: every handoff run, the figures per arm, and the design's keep rule. */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { median, table } from "./compare-landing.ts";
import { HANDOFF_SCHEMA, type HandoffResultFile } from "./handoff.ts";

/** The pilot's arms are "control" and "als"; the follow-ups in DESIGN-handoff.md add what they changed. */
export const armOf = (r: HandoffResultFile) =>
  [
    r.arm,
    r.clone === "fetched" && "fetched",
    r.prompt === "brief" && "brief",
    r.claudeMd === "line" && "line in CLAUDE.md",
  ]
    .filter(Boolean)
    .join(", ");

/** The main loop plus subagents; null when either is unknown. */
export function totalOutputTokens(r: HandoffResultFile): number | null {
  const s = r.session;
  return s?.outputTokens == null || s.subagentOutputTokens == null
    ? null
    : s.outputTokens + s.subagentOutputTokens;
}

const medianOf = (
  runs: HandoffResultFile[],
  f: (r: HandoffResultFile) => number | null | undefined,
) => median(runs.flatMap((r) => f(r) ?? []));

export function summarizeArms(runs: HandoffResultFile[]) {
  const seconds = runs.filter((r) => r.step === "second");
  return [...new Set(["control", "als", ...seconds.map(armOf)])].map((arm) => {
    const v = seconds.filter((r) => armOf(r) === arm && r.status === "valid");
    return {
      arm,
      valid: v.length,
      total: medianOf(v, totalOutputTokens),
      firstTokens: medianOf(v, (r) => r.firstChange?.outputTokens),
      firstTools: medianOf(v, (r) => r.firstChange?.toolCalls),
      firstSec: medianOf(v, (r) => r.firstChange?.sec),
      passed: medianOf(v, (r) => r.grade?.passed),
      thrownAway: medianOf(v, (r) => r.thrownAwayShare),
      sessionSec: medianOf(v, (r) => r.session?.durationSec),
    };
  });
}

/** DESIGN-handoff.md: total at least 10% lower with no fewer checks, and tokens to the first change 25% lower. */
export function keepRule(runs: HandoffResultFile[]): string {
  const arms = summarizeArms(runs);
  const [control, als] = [arms[0], arms[1]] as [(typeof arms)[number], (typeof arms)[number]];
  if (!control.valid || !als.valid) return "not decided: every arm needs a valid run";
  const handoffs = new Set(
    runs.filter((r) => r.step === "second" && r.status === "valid").map((r) => r.handoffRunId),
  );
  if (handoffs.size > 1) return "not decided: the runs come from different first halves";
  const { total: ct, firstTokens: cf, passed: cp } = control;
  const { total: at, firstTokens: af, passed: ap } = als;
  if (ct === null || at === null || cf === null || af === null || cp === null || ap === null)
    return "not decided: an arm is missing tokens, a first change or a grade";
  // In whole numbers, so that exactly 10% and 25% lower count.
  return at * 10 <= ct * 9 && ap >= cp && af * 4 <= cf * 3 ? "keep" : "don't keep";
}

const percent = (v: number | null) => (v === null ? null : `${Math.round(v * 100)}%`);

export function renderComparison(runs: HandoffResultFile[]): string {
  const sorted = [...runs].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  return [
    table(
      [
        "Run",
        "Step",
        "Arm",
        "Handoff",
        "Status",
        "Merged",
        "Checks",
        "Output tokens",
        "Tokens to first change",
        "Tool calls to first change",
        "Seconds to first change",
        "Thrown away",
        "Session seconds",
        "Reason",
      ],
      sorted.map((r) => [
        r.runId,
        r.step,
        armOf(r),
        r.handoffRunId,
        r.status,
        r.step === "first" ? null : r.merged ? "yes" : "no",
        r.grade ? `${r.grade.passed}/${r.grade.total}` : null,
        totalOutputTokens(r),
        r.firstChange?.outputTokens,
        r.firstChange?.toolCalls,
        r.firstChange?.sec,
        percent(r.thrownAwayShare),
        r.session?.durationSec,
        r.reason,
      ]),
    ),
    table(
      [
        "Arm",
        "Valid runs",
        "Median output tokens",
        "Median tokens to first change",
        "Median tool calls to first change",
        "Median seconds to first change",
        "Median checks passed",
        "Median thrown away",
        "Median session seconds",
      ],
      summarizeArms(runs).map((a) => [
        a.arm,
        a.valid,
        a.total,
        a.firstTokens,
        a.firstTools,
        a.firstSec,
        a.passed,
        percent(a.thrownAway),
        a.sessionSec,
      ]),
    ),
    `Rule (ALS's median output tokens at least 10% lower with no fewer checks passed, and tokens to the first change at least 25% lower): ${keepRule(runs)}.`,
  ].join("\n\n");
}

export async function loadRuns(workDir: string): Promise<HandoffResultFile[]> {
  const runs: HandoffResultFile[] = [];
  for (const id of (await readdir(join(workDir, "runs"))).sort()) {
    const text = await readFile(join(workDir, "runs", id, "result.json"), "utf8").catch(() => null);
    if (text === null) continue;
    const r = JSON.parse(text) as HandoffResultFile;
    if (r.schema !== HANDOFF_SCHEMA) continue;
    // A later grade with a corrected grader replaces the run's own, which stays in result.json.
    const regrade = await readFile(join(workDir, "runs", id, "regrade.json"), "utf8").catch(
      () => null,
    );
    runs.push(regrade ? { ...r, grade: JSON.parse(regrade) } : r);
  }
  return runs;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("Usage: compare-handoff <workDir>");
    process.exit(2);
  }
  console.log(renderComparison(await loadRuns(dir)));
}
