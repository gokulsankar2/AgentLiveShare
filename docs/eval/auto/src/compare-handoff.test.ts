import { describe, expect, it } from "vitest";
import { keepRule, renderComparison, summarizeArms } from "./compare-handoff.ts";
import type { HandoffResultFile } from "./handoff.ts";

let n = 0;
const run = (
  arm: "als" | "control",
  total: number,
  first: number,
  passed = 8,
  over: Partial<HandoffResultFile> = {},
) =>
  ({
    schema: "als-eval-handoff/1",
    runId: `r${++n}`,
    step: "second",
    arm,
    handoffRunId: "h1",
    status: "valid",
    reason: null,
    startedAt: `2026-12-26T0${n % 10}:00:00Z`,
    session: { outputTokens: total - 100, subagentOutputTokens: 100, durationSec: 60 },
    firstChange: { outputTokens: first, toolCalls: 3, sec: 9 },
    merged: true,
    grade: { passed, total: 10, checks: [] },
    thrownAwayShare: 0.1,
    ...over,
  }) as unknown as HandoffResultFile;

describe("the keep rule", () => {
  const control = run("control", 1000, 100);
  it("keeps at exactly 10% and 25% lower with as many checks", () => {
    expect(keepRule([control, run("als", 900, 75)])).toBe("keep");
  });
  it.each([
    [901, 75, 8],
    [900, 76, 8],
    [900, 75, 7],
  ])("does not keep at %i total, %i to first change, %i checks", (total, first, passed) => {
    expect(keepRule([control, run("als", total, first, passed)])).toBe("don't keep");
  });
  it("is not decided without a valid run in each arm, or across two first halves", () => {
    expect(keepRule([control, run("als", 1, 1, 8, { status: "invalid" })])).toMatch(/not decided/);
    expect(keepRule([control, run("als", 1, 1, 8, { handoffRunId: "h2" })])).toMatch(/different/);
    expect(keepRule([control, run("als", 1, 1, 8, { firstChange: null })])).toMatch(/missing/);
  });
});

it("takes medians of valid second runs only, and lists every run", () => {
  const runs = [
    run("control", 1000, 100),
    run("control", 3000, 300),
    run("control", 9999, 1, 1, { status: "invalid", reason: "a | limit" }),
    run("als", 500, 50, 9, { step: "first", merged: false }),
  ];
  expect(summarizeArms(runs)).toMatchObject([
    { arm: "control", valid: 2, total: 2000, firstTokens: 200, passed: 8 },
    { arm: "als", valid: 0, total: null },
    { arm: "control, fetched", valid: 0, total: null },
  ]);
  const text = renderComparison(runs);
  for (const r of runs) expect(text).toContain(`| ${r.runId} |`);
  expect(text).toContain("a   limit");
  expect(text).toContain("not decided");
});

it("keeps runs with an up-to-date clone out of the rule, in an arm of their own", () => {
  const runs = [run("control", 1000, 100), run("als", 900, 75)];
  const fetched = run("control", 10, 1, 9, { clone: "fetched" });
  expect(keepRule([...runs, fetched])).toBe("keep");
  expect(summarizeArms([...runs, fetched])[2]).toMatchObject({ valid: 1, total: 10 });
  expect(renderComparison([...runs, fetched])).toContain("| control, fetched |");
});
