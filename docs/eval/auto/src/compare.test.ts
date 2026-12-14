import { describe, expect, it } from "vitest";
import { compare, isValid, type RunLike } from "./compare.ts";

const run = (o: Partial<RunLike> & { runId: string; cost?: number }): RunLike => ({
  arm: "als",
  startRule: "together",
  status: "pass",
  verdict: { ok: true, facts: { mergeGapSec: 100 } },
  gradeAtConsumerMerge: { passed: 11, total: 11 },
  sessions: [
    { role: "first", phase: "task", turns: 10, costUsd: o.cost ?? 1, durationSec: 100 },
    { role: "second", phase: "task", turns: 20, costUsd: 1, durationSec: 200 },
    { role: "second", phase: "followup", turns: 5, costUsd: 1, durationSec: 50 },
  ],
  ...o,
});

describe("compare", () => {
  it("counts only valid runs: pass or low_score, with an ok verdict", () => {
    expect(isValid(run({ runId: "a" }))).toBe(true);
    expect(isValid(run({ runId: "b", status: "low_score" }))).toBe(true);
    expect(isValid(run({ runId: "c", status: "fail" }))).toBe(false);
    expect(isValid(run({ runId: "d", verdict: { ok: false } }))).toBe(false);
  });

  it("splits by arm, keeps one start rule, and averages per metric", () => {
    const out = compare(
      [
        run({ runId: "a1", cost: 1 }),
        run({ runId: "a2", cost: 3 }),
        run({ runId: "c1", arm: "control", gradeAtConsumerMerge: { passed: 4, total: 7 } }),
        run({ runId: "w1", startRule: "work" }),
        run({ runId: "x1", arm: "control", status: "invalid" }),
      ],
      "together",
    );
    expect(out.runs).toEqual({ als: ["a1", "a2"], control: ["c1"] });
    const row = (m: string) => out.rows.find((r) => r.metric === m);
    expect(row("cost producer $")?.als).toEqual({ mean: 2, median: 2, n: 2 });
    expect(row("adapted at consumer merge (1/0)")?.control.mean).toBe(0);
    expect(row("adapted at consumer merge (1/0)")?.als.mean).toBe(1);
  });

  it("a run without a recorded start rule used the human one", () => {
    const out = compare([run({ runId: "old", startRule: undefined })], "work");
    expect(out.runs.als).toEqual(["old"]);
  });

  it("includes token breakdown, consumer phase split, tool counts and pre-merge sync", () => {
    const out = compare(
      [
        run({
          runId: "a1",
          usageSummaries: {
            first: {
              totalTokens: 1000,
              alsInjections: 1,
              alsToolCalls: 0,
              tokenBreakdown: { input: 10, output: 100, cacheWrite: 200, cacheRead: 690 },
              toolCounts: { Bash: 15, mcp__ccd_turn__update_plan: 2 },
            },
            second: {
              totalTokens: 2000,
              alsInjections: 3,
              alsToolCalls: 1,
              alsBytes: { total: 900, hook: 600, instructions: 100, mcpResult: 200 },
              tokenBreakdown: { input: 20, output: 300, cacheWrite: 400, cacheRead: 1280 },
              toolCounts: { Bash: 30, Edit: 2, mcp__ccd_turn__update_plan: 3 },
            },
          },
          consumerPhases: {
            splitAt: "2026-12-14T01:05:00Z",
            task: {
              turns: 10,
              totalTokens: 1500,
              tokenBreakdown: {
                input: 15,
                output: 200,
                cacheWrite: 300,
                cacheWrite1h: 0,
                cacheRead: 985,
              },
              alsInjections: 3,
              alsBytes: 900,
              alsToolCalls: 1,
              toolCounts: {},
            },
            followup: {
              turns: 3,
              totalTokens: 500,
              tokenBreakdown: {
                input: 5,
                output: 100,
                cacheWrite: 100,
                cacheWrite1h: 0,
                cacheRead: 295,
              },
              alsInjections: 0,
              alsBytes: 0,
              alsToolCalls: 0,
              toolCounts: {},
            },
          },
          consumerSyncedBeforeMerge: true,
        }),
      ],
      "together",
    );
    const row = (m: string) => out.rows.find((r) => r.metric === m)?.als.mean;
    expect(row("tokens total")).toBe(3000);
    expect(row("tokens consumer task")).toBe(1500);
    expect(row("tokens consumer follow-up")).toBe(500);
    expect(row("tokens output total")).toBe(400);
    expect(row("synced staging pre-merge (1/0)")).toBe(1);
    expect(row("ALS injected bytes consumer")).toBe(900);
    expect(row("Bash calls total")).toBe(45);
    expect(row("Edit/Write calls total")).toBe(2);
    expect(row("plan tool calls total")).toBe(5);
  });
});
