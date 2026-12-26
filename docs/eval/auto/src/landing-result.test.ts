import { describe, expect, it } from "vitest";
import {
  goRule,
  median,
  renderComparison,
  secondTokens,
  summarizeArms,
} from "./compare-landing.ts";
import { DEFAULT_LIMITS } from "./config.ts";
import type { LandingRun } from "./landing.ts";
import { buildLandingResult, type LandingResultFile } from "./landing-result.ts";
import type { SessionOutcome } from "./orchestrate.ts";
import { emptyPlanUsage } from "./stream.ts";

const session = (
  role: "first" | "second",
  phase: "task" | "followup",
  outputTokens: number | null,
): SessionOutcome => ({
  role,
  phase,
  sessionId: `sid-${role}`,
  startedAt: 0,
  endedAt: 30_000,
  turns: 1,
  costUsd: 1,
  exitCode: 0,
  result: {
    subtype: "success",
    isError: false,
    numTurns: 1,
    costUsd: 1,
    durationMs: 1,
    terminalReason: null,
    ...(outputTokens === null ? {} : { outputTokens }),
  },
  planUsage: emptyPlanUsage(),
  breach: null,
});

const attempt = (outcome: "landed" | "checks_failed", clash: boolean | null) => ({
  role: "second" as const,
  startedAt: 0,
  endedAt: 2000,
  outcome,
  result: {
    outcome,
    branch: "b",
    sha: "s",
    files: [],
    failedChecks: [],
    failure: null,
    grade:
      clash === null
        ? null
        : {
            passed: 0,
            total: 1,
            checks: [{ id: "throughput-completed-at", name: "n", ok: clash }],
          },
  },
});

const landingRun = (over: Partial<LandingRun> = {}): LandingRun => ({
  status: "valid",
  reason: null,
  failure: null,
  outcomes: [
    session("first", "task", 100),
    session("second", "task", 200),
    session("second", "followup", 30),
    session("second", "followup", 20),
  ],
  attempts: [attempt("checks_failed", false), attempt("landed", true)],
  followUps: 2,
  endedFirst: "first",
  startedAt: 0,
  endedAt: 60_000,
  ...over,
});

const build = (over: Partial<LandingRun> = {}, extra = {}) =>
  buildLandingResult({
    arm: "als",
    runId: "r",
    testRepo: "o/r",
    limits: DEFAULT_LIMITS,
    run: landingRun(over),
    ...extra,
  });

describe("landing result", () => {
  it("derives the measures", () => {
    expect(build()).toMatchObject({
      schema: "als-eval-landing/1",
      status: "valid",
      firstTimeRight: false,
      hiddenClashFirst: false,
      solved: true,
      repairOutputTokens: 50,
      totalOutputTokens: 350,
      repairSec: 60,
    });
    expect(build().sessions[2]).toMatchObject({ phase: "followup", outputTokens: 30 });
    expect(build({ attempts: [attempt("checks_failed", null)] })).toMatchObject({
      hiddenClashFirst: null,
      solved: false,
    });
  });

  it("is invalid for a stray card, a wrong model or missing tokens", () => {
    expect(build({}, { strayCards: ["x--1"] }).reason).toContain("x--1");
    expect(build({}, { observedModels: ["other"] }).status).toBe("invalid");
    const r = build({ outcomes: [session("second", "followup", null)] });
    expect(r).toMatchObject({ status: "invalid", repairOutputTokens: null });
    expect(build({ reason: "staging_moved" }).reason).toBe("staging_moved");
  });
});

describe("comparison", () => {
  it("adds up all of the second developer's sessions, and says nothing when one is unknown", () => {
    const session = (role: "first" | "second", outputTokens: number | null) =>
      ({ role, outputTokens }) as LandingResultFile["sessions"][number];
    const all = [session("first", 900), session("second", 200), session("second", 30)];
    expect(secondTokens({ sessions: all })).toBe(230);
    expect(secondTokens({ sessions: [...all, session("second", null)] })).toBeNull();
    expect(secondTokens({ sessions: [session("first", 900)] })).toBeNull();
  });

  const compareLanding = (
    arm: "als" | "control" | "fetch",
    over: Partial<LandingResultFile>,
  ): LandingResultFile => ({ ...build(), arm, ...over });

  const runs = (als: number, control: number, fetch: number) => [
    compareLanding("als", { repairOutputTokens: als }),
    compareLanding("control", { repairOutputTokens: control }),
    compareLanding("fetch", { repairOutputTokens: fetch }),
  ];

  it("gives an unsolved valid run the highest cost of any arm, and drops invalid runs", () => {
    const arms = summarizeArms([
      compareLanding("als", { solved: false, repairOutputTokens: 10, hiddenClashFirst: true }),
      compareLanding("control", { repairOutputTokens: 900, hiddenClashFirst: false }),
      compareLanding("fetch", { status: "invalid", repairOutputTokens: 9999 }),
    ]);
    expect(arms.map((a) => [a.arm, a.valid, a.repair, a.clashCaught])).toEqual([
      ["control", 1, 900, 1],
      ["fetch", 0, null, 0],
      ["als", 1, 900, 0],
    ]);
    expect(goRule(arms)).toContain("not decided");
  });

  it("goes on only when ALS is 25% below control and below fetch", () => {
    expect(goRule(summarizeArms(runs(75, 100, 80)))).toBe("go on");
    expect(goRule(summarizeArms(runs(76, 100, 80)))).toBe("stop");
    expect(goRule(summarizeArms(runs(50, 100, 50)))).toBe("stop");
    expect(goRule(summarizeArms(runs(0, 0, 10)))).toContain("nothing to save");
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(renderComparison(runs(75, 100, 80))).toContain("| als | 1 | 75 |");
  });
});
