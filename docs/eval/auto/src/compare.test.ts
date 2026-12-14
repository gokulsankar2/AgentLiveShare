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
});
