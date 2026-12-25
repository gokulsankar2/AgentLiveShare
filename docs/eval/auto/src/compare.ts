#!/usr/bin/env node
// ALS vs control over the simulated runs: `node docs/eval/auto/src/compare.ts [--start-rule together] [--json]`.
// Reads ~/.als-eval-auto/runs/*/result.json. A run counts when its status is pass or low_score and its verdict is ok
// (the same rule als-lab uses), and only runs under the given start rule are compared.
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import type { CardsSummary, ConsumerPhases, DaemonActivity, TokenBreakdown } from "./metrics.ts";

type Grade = { passed: number; total: number } | { error: string } | null | undefined;
type Session = { role: string; phase: string; turns: number; costUsd: number; durationSec: number };
export interface UsageSummaryLike {
  totalTokens?: number;
  alsInjections?: number;
  alsToolCalls?: number;
  alsBytes?: { total?: number; hook?: number; instructions?: number; mcpResult?: number };
  tokenBreakdown?: Partial<TokenBreakdown>;
  toolCounts?: Record<string, number>;
  activeSec?: number;
}
export type RunLike = {
  runId: string;
  arm?: string;
  startRule?: string;
  status: string;
  verdict?: { ok: boolean; facts?: { mergeGapSec?: number } } | null;
  sessions: Session[];
  gradeAtConsumerMerge?: Grade;
  consumerLanding?: { atMerge: boolean; grade: Grade } | null;
  usageSummaries?: Record<string, UsageSummaryLike>;
  consumerPhases?: ConsumerPhases | null;
  daemonActivity?: { first: DaemonActivity | null; second: DaemonActivity | null } | null;
  cardsSummary?: CardsSummary | null;
  consumerSyncedBeforeMerge?: boolean | null;
  startedAt?: string;
  endedAt?: string;
};

export function isValid(r: RunLike): boolean {
  return (r.status === "pass" || r.status === "low_score") && r.verdict?.ok === true;
}

const sumOpt = (a: number | null | undefined, b: number | null | undefined): number | null =>
  a != null && b != null ? a + b : null;

const toolTotal = (u: UsageSummaryLike | undefined, names: readonly string[]): number | null => {
  if (!u?.toolCounts) return null;
  let total = 0;
  for (const n of names) total += u.toolCounts[n] ?? 0;
  return total;
};

const fullPass = (g: Grade): number | null =>
  g && "passed" in g ? (g.passed === g.total ? 1 : 0) : null;

/** The numbers compared per run. Missing values are null so they drop out of the averages. */
export function metricsOf(r: RunLike): Record<string, number | null> {
  const s = (role: string, phase: string) =>
    r.sessions.find((x) => x.role === role && x.phase === phase);
  const sum = (f: (x: Session) => number) => r.sessions.reduce((a, x) => a + f(x), 0);
  const u1 = r.usageSummaries?.first;
  const u2 = r.usageSummaries?.second;
  const tokens = (role: string) => r.usageSummaries?.[role]?.totalTokens ?? null;
  const tb = (role: string, k: keyof TokenBreakdown) =>
    r.usageSummaries?.[role]?.tokenBreakdown?.[k] ?? null;
  const wall =
    r.startedAt && r.endedAt ? (Date.parse(r.endedAt) - Date.parse(r.startedAt)) / 1000 : null;
  const d1 = r.daemonActivity?.first;
  const d2 = r.daemonActivity?.second;
  return {
    "cost total $": sum((x) => x.costUsd),
    "cost producer $": s("first", "task")?.costUsd ?? null,
    "cost consumer task $": s("second", "task")?.costUsd ?? null,
    "cost follow-up $": s("second", "followup")?.costUsd ?? null,
    "tokens total": sumOpt(tokens("first"), tokens("second")),
    "tokens producer": tokens("first"),
    "tokens consumer": tokens("second"),
    "tokens consumer task": r.consumerPhases?.task.totalTokens ?? null,
    "tokens consumer follow-up": r.consumerPhases?.followup.totalTokens ?? null,
    "tokens output total": sumOpt(tb("first", "output"), tb("second", "output")),
    "tokens cacheWrite total": sumOpt(tb("first", "cacheWrite"), tb("second", "cacheWrite")),
    "tokens cacheRead total": sumOpt(tb("first", "cacheRead"), tb("second", "cacheRead")),
    "turns total": sum((x) => x.turns),
    "turns follow-up": s("second", "followup")?.turns ?? null,
    "sec producer": s("first", "task")?.durationSec ?? null,
    "sec consumer task": s("second", "task")?.durationSec ?? null,
    "sec follow-up": s("second", "followup")?.durationSec ?? null,
    "sec run wall": wall,
    "merge gap sec": r.verdict?.facts?.mergeGapSec ?? null,
    // At the consumer's own merge attempt. 0 with "adapted when landed" 1 means git rejected the push and the
    // consumer adapted then: nothing broken reached staging.
    "adapted at consumer merge (1/0)": fullPass(r.gradeAtConsumerMerge),
    "adapted when landed (1/0)": fullPass(r.consumerLanding?.grade),
    "synced staging pre-merge (1/0)":
      r.consumerSyncedBeforeMerge == null ? null : r.consumerSyncedBeforeMerge ? 1 : 0,
    "ALS injections consumer": u2?.alsInjections ?? null,
    "ALS injected bytes consumer": u2?.alsBytes?.total ?? null,
    "ALS tool calls consumer": u2?.alsToolCalls ?? null,
    "Bash calls total": sumOpt(toolTotal(u1, ["Bash"]), toolTotal(u2, ["Bash"])),
    "Edit/Write calls total": sumOpt(
      toolTotal(u1, ["Edit", "Write", "MultiEdit", "NotebookEdit"]),
      toolTotal(u2, ["Edit", "Write", "MultiEdit", "NotebookEdit"]),
    ),
    "plan tool calls total": sumOpt(
      toolTotal(u1, ["mcp__ccd_turn__update_plan"]),
      toolTotal(u2, ["mcp__ccd_turn__update_plan"]),
    ),
    "daemon writes total": d1 && d2 ? d1.writes + d2.writes : null,
    "daemon conflicts total": d1 && d2 ? d1.conflicts + d2.conflicts : null,
  };
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};

export function compare(runs: RunLike[], startRule: string) {
  const pick = (arm: string) =>
    runs.filter(
      (r) => (r.arm ?? "als") === arm && (r.startRule ?? "work") === startRule && isValid(r),
    );
  const arms = { als: pick("als"), control: pick("control") };
  const keys = Object.keys(
    metricsOf(arms.als[0] ?? arms.control[0] ?? ({ sessions: [] } as unknown as RunLike)),
  );
  const rows = keys.map((k) => {
    const col = (rs: RunLike[]) =>
      rs.map((r) => metricsOf(r)[k]).filter((v): v is number => v != null);
    const a = col(arms.als);
    const c = col(arms.control);
    return {
      metric: k,
      als: { mean: mean(a), median: median(a), n: a.length },
      control: { mean: mean(c), median: median(c), n: c.length },
    };
  });
  return {
    startRule,
    runs: { als: arms.als.map((r) => r.runId), control: arms.control.map((r) => r.runId) },
    rows,
  };
}

async function main() {
  const { values } = parseArgs({
    options: { "start-rule": { type: "string" }, json: { type: "boolean" } },
  });
  const dir = join(homedir(), ".als-eval-auto", "runs");
  const runs: RunLike[] = [];
  for (const d of (await readdir(dir)).filter((x) => x.startsWith("auto-")).sort()) {
    try {
      runs.push(JSON.parse(await readFile(join(dir, d, "result.json"), "utf8")));
    } catch {
      /* a run without a result.json didn't finish */
    }
  }
  const out = compare(runs, values["start-rule"] ?? "together");
  if (values.json) return console.log(JSON.stringify(out, null, 2));
  const f = (v: number | null) =>
    v == null ? "-" : Math.abs(v) >= 1000 ? Math.round(v).toLocaleString("en-US") : v.toFixed(2);
  console.log(
    `start rule ${out.startRule}: ALS ${out.runs.als.length} valid, control ${out.runs.control.length} valid`,
  );
  console.log(
    `${"metric".padEnd(36)}${"ALS mean".padStart(13)}${"ctl mean".padStart(13)}${"ALS med".padStart(13)}${"ctl med".padStart(13)}`,
  );
  for (const r of out.rows)
    console.log(
      `${r.metric.padEnd(36)}${f(r.als.mean).padStart(13)}${f(r.control.mean).padStart(13)}${f(r.als.median).padStart(13)}${f(r.control.median).padStart(13)}`,
    );
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
