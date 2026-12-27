/** `node compare-landing.ts <workDir>...`: every landing run, the figures per arm, and the design's go rule. */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { LANDING_SCHEMA, type LandingResultFile } from "./landing-result.ts";

const ARMS = ["control", "fetch", "als"] as const;

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
}

/**
 * The second developer's task and repairs together. Repair tokens alone miss a merge made before the first landing.
 * Null when a session's count is unknown.
 */
export function secondTokens(r: Pick<LandingResultFile, "sessions">): number | null {
  const counts = r.sessions.filter((s) => s.role === "second").map((s) => s.outputTokens);
  return counts.length && counts.every((n) => n !== null)
    ? counts.reduce<number>((a, n) => a + (n ?? 0), 0)
    : null;
}

export function summarizeArms(runs: LandingResultFile[]) {
  const valid = runs.filter((r) => r.status === "valid");
  const highest = Math.max(0, ...valid.map((r) => r.repairOutputTokens ?? 0));
  return ARMS.map((arm) => {
    const v = valid.filter((r) => r.arm === arm);
    return {
      arm,
      valid: v.length,
      // An unsolved run costs as much as the worst repair seen anywhere.
      repair: median(v.map((r) => (r.solved ? (r.repairOutputTokens ?? 0) : highest))),
      firstTimeRight: v.filter((r) => r.firstTimeRight).length,
      clashCaught: v.filter((r) => r.hiddenClashFirst === false).length,
      clashReached: v.filter((r) => r.hiddenClashFirst !== null).length,
      solved: v.filter((r) => r.solved).length,
      second: median(
        v.flatMap((r) => {
          const n = secondTokens(r);
          return n === null ? [] : [n];
        }),
      ),
      total: median(v.flatMap((r) => (r.totalOutputTokens === null ? [] : [r.totalOutputTokens]))),
    };
  });
}

/** DESIGN-series3: at least 25% lower than control (off), and lower than fetch. */
export function goRule(arms: ReturnType<typeof summarizeArms>): string {
  const repair = (arm: string) => arms.find((a) => a.arm === arm)?.repair ?? null;
  const [als, control, fetch] = [repair("als"), repair("control"), repair("fetch")];
  if (als === null || control === null || fetch === null)
    return "not decided: every arm needs a valid run";
  if (control === 0) return "stop: the control arm had no repair cost, so there is nothing to save";
  return als <= control * 0.75 && als < fetch ? "go on" : "stop";
}

const cell = (v: unknown) =>
  v === null || v === undefined ? "–" : String(v).replace(/[|\r\n]+/g, " ");
export const table = (head: string[], rows: unknown[][]) =>
  [head, head.map(() => "---"), ...rows.map((r) => r.map(cell))]
    .map((r) => `| ${r.join(" | ")} |`)
    .join("\n");
const yesNo = (v: boolean) => (v ? "yes" : "no");

export function renderComparison(runs: LandingResultFile[]): string {
  const sorted = [...runs].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const arms = summarizeArms(runs);
  return [
    table(
      [
        "Run",
        "Arm",
        "Status",
        "First time right",
        "Hidden clash, first attempt",
        "Solved",
        "Follow-ups",
        "Repair tokens",
        "Second's tokens",
        "Total tokens",
        "Reason",
      ],
      sorted.map((r) => [
        r.runId,
        r.arm,
        r.status,
        yesNo(r.firstTimeRight),
        r.hiddenClashFirst === null ? null : r.hiddenClashFirst ? "passed" : "failed",
        yesNo(r.solved),
        r.followUps,
        r.repairOutputTokens,
        secondTokens(r),
        r.totalOutputTokens,
        r.reason,
      ]),
    ),
    table(
      [
        "Arm",
        "Valid runs",
        "Median repair tokens",
        "First time right",
        "Hidden clash caught at first",
        "Solved",
        "Median second's tokens",
        "Median total tokens",
      ],
      arms.map((a) => [
        a.arm,
        a.valid,
        a.repair,
        a.firstTimeRight,
        `${a.clashCaught} of ${a.clashReached} reached`,
        a.solved,
        a.second,
        a.total,
      ]),
    ),
    `Rule (ALS median repair cost at least 25% below control's, and below fetch's): ${goRule(arms)}.`,
  ].join("\n\n");
}

export async function loadRuns(workDirs: string[]): Promise<LandingResultFile[]> {
  const runs: LandingResultFile[] = [];
  for (const dir of workDirs) {
    for (const id of (await readdir(join(dir, "runs"))).sort()) {
      const text = await readFile(join(dir, "runs", id, "result.json"), "utf8").catch(() => null);
      if (text === null) continue;
      const r = JSON.parse(text) as LandingResultFile;
      if (r.schema === LANDING_SCHEMA) runs.push(r);
    }
  }
  return runs;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dirs = process.argv.slice(2);
  if (!dirs.length) {
    console.error("Usage: compare-landing <workDir>...");
    process.exit(2);
  }
  console.log(renderComparison(await loadRuns(dirs)));
}
