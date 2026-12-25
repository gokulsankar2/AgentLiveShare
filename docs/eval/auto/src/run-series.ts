#!/usr/bin/env node
// Automated eval-loop orchestrator:
// Runs scenario 1 under --start-rule together (alternating arms) until both ALS and control
// reach the target count of valid runs, refreshing als-lab and printing compare.ts after each run.
//
//   node docs/eval/auto/src/run-series.ts [--target 5] [--max-runs 12] [--als-lab-url http://127.0.0.1:4780] [--dry-run]
import { spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { compare, isValid, type RunLike } from "./compare.ts";
import { type Arm, DEFAULT_LIMITS } from "./config.ts";

export interface SeriesRunSummary extends RunLike {
  planUsage?: {
    fiveHour?: { after?: number | null; resetsAt?: string | null };
    weekly?: { after?: number | null; resetsAt?: string | null };
  };
}

/** A full scenario-1 run uses ~13% of the 5h window; don't launch if >= 84% unless the window has reset. */
export const DEFAULT_FIVE_HOUR_START_CEILING = 84;

export function countValidByArm(
  runs: RunLike[],
  startRule: "together" | "work" = "together",
): { als: number; control: number; alsIds: string[]; controlIds: string[] } {
  const c = compare(runs, startRule);
  return {
    als: c.runs.als.length,
    control: c.runs.control.length,
    alsIds: c.runs.als,
    controlIds: c.runs.control,
  };
}

/**
 * Pick the next arm to run so valid counts stay balanced and arms interleave when tied.
 * Returns null once both arms reach `target`.
 */
export function nextArmToRun(o: {
  counts: { als: number; control: number };
  target: number;
  lastArm?: Arm | null;
}): Arm | null {
  const { counts, target, lastArm } = o;
  if (counts.als >= target && counts.control >= target) return null;
  if (counts.als < counts.control) return "als";
  if (counts.control < counts.als) return "control";
  return lastArm === "als" ? "control" : "als";
}

export function planLimitReached(
  latest: SeriesRunSummary | undefined,
  maxFiveHourPct = DEFAULT_FIVE_HOUR_START_CEILING,
  maxWeeklyPct = DEFAULT_LIMITS.maxWeekly * 100,
  nowMs = Date.now(),
): string | null {
  const five = latest?.planUsage?.fiveHour?.after;
  const fiveReset = latest?.planUsage?.fiveHour?.resetsAt;
  const fiveStillActive =
    !fiveReset || !Number.isFinite(Date.parse(fiveReset)) || nowMs < Date.parse(fiveReset);
  if (typeof five === "number" && five >= maxFiveHourPct && fiveStillActive) {
    return `5-hour plan usage at ${five}% (>= ${maxFiveHourPct}%${fiveReset ? `, resets at ${fiveReset}` : ""})`;
  }
  const week = latest?.planUsage?.weekly?.after;
  const weekReset = latest?.planUsage?.weekly?.resetsAt;
  const weekStillActive =
    !weekReset || !Number.isFinite(Date.parse(weekReset)) || nowMs < Date.parse(weekReset);
  if (typeof week === "number" && week >= maxWeeklyPct && weekStillActive) {
    return `weekly plan usage at ${week}% (>= ${maxWeeklyPct}%)`;
  }
  return null;
}

async function readRuns(workDir: string): Promise<SeriesRunSummary[]> {
  const dir = join(workDir, "runs");
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const out: SeriesRunSummary[] = [];
  for (const name of names.filter((n) => n.startsWith("auto-")).sort()) {
    try {
      out.push(JSON.parse(await readFile(join(dir, name, "result.json"), "utf8")));
    } catch {
      /* incomplete run */
    }
  }
  return out;
}

function runScenarioChild(repoRoot: string, arm: Arm, workDir: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        join(repoRoot, "docs", "eval", "auto", "src", "run-scenario.ts"),
        "--arm",
        arm,
        "--start-rule",
        "together",
        "--work-dir",
        workDir,
        "--yes",
      ],
      { cwd: repoRoot, stdio: "inherit" },
    );
    child.on("close", (code) => resolve(code ?? 1));
    child.on("error", () => resolve(1));
  });
}

async function syncAlsLab(baseUrl: string): Promise<void> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/api/import/eval-sim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    if (res.ok) {
      const body = (await res.json()) as { text?: string };
      console.log(`[series] als-lab synced: ${body.text ?? "ok"}`);
    }
  } catch {
    /* als-lab may not be running */
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      target: { type: "string", default: "5" },
      "max-runs": { type: "string", default: "12" },
      "work-dir": { type: "string", default: join(homedir(), ".als-eval-auto") },
      "als-lab-url": { type: "string", default: "http://127.0.0.1:4780" },
      "dry-run": { type: "boolean", default: false },
    },
  });
  const target = Number(values.target);
  const maxRuns = Number(values["max-runs"]);
  const workDir = values["work-dir"];
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

  for (let attempt = 1; attempt <= maxRuns; attempt++) {
    const runs = await readRuns(workDir);
    const counts = countValidByArm(runs, "together");
    const lastSeries = [...runs].filter((r) => (r.startRule ?? "work") === "together").at(-1);
    const arm = nextArmToRun({
      counts,
      target,
      lastArm: (lastSeries?.arm as Arm | undefined) ?? null,
    });
    console.log(
      `[series] valid together runs: ALS ${counts.als}/${target}, control ${counts.control}/${target}`,
    );
    if (!arm) {
      console.log("[series] target reached for both arms.");
      return 0;
    }
    const block = planLimitReached(runs.at(-1));
    if (block) {
      console.error(`[series] stopping before launch: ${block}`);
      return 1;
    }
    console.log(`[series] next run #${attempt}: arm=${arm}`);
    if (values["dry-run"]) return 0;

    const code = await runScenarioChild(repoRoot, arm, workDir);
    const updated = await readRuns(workDir);
    const newest = updated.at(-1);
    console.log(
      `[series] finished ${newest?.runId ?? "?"} (exit ${code}, status=${newest?.status ?? "?"}, valid=${newest ? isValid(newest) : false})`,
    );
    await syncAlsLab(values["als-lab-url"]);
  }
  console.error(
    `[series] reached --max-runs (${maxRuns}) before hitting target ${target}/${target}`,
  );
  return 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = await main();
}
