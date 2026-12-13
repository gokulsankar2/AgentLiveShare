import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, DEV_EFFORT, DEV_MODEL } from "./config.ts";
import type { OrchestrationResult, SessionOutcome } from "./orchestrate.ts";
import { buildResult, classify, toSessionRecord } from "./result.ts";

const okVerdict = { ok: true, complete: true, problems: [] as string[] };
const base = {
  failure: null,
  verdict: okVerdict,
  grade: { passed: 9, total: 10 },
  observedModels: [DEV_MODEL],
  observedEfforts: [DEV_EFFORT],
};

describe("classify", () => {
  it("pass", () => expect(classify(base)).toEqual({ status: "pass", reasons: [] }));
  it("failure wins", () => {
    const r = classify({ ...base, failure: { kind: "turns", detail: "d" }, observedModels: ["x"] });
    expect(r).toEqual({ status: "fail", reasons: ["d"] });
  });
  it("invalid on wrong model or effort", () => {
    expect(classify({ ...base, observedModels: [DEV_MODEL, "claude-opus"] }).status).toBe(
      "invalid",
    );
    expect(classify({ ...base, observedEfforts: ["high"] }).status).toBe("invalid");
  });
  it("empty efforts adds a note but stays valid", () => {
    const r = classify({ ...base, observedEfforts: [] });
    expect(r.status).toBe("pass");
    expect(r.reasons).toEqual(["effort not recorded in transcripts"]);
  });
  it("fail on missing, incomplete or not-ok verdict", () => {
    expect(classify({ ...base, verdict: null }).status).toBe("fail");
    expect(
      classify({ ...base, verdict: { ok: true, complete: false, problems: ["p"] } }),
    ).toMatchObject({ status: "fail", reasons: ["p"] });
    expect(
      classify({ ...base, verdict: { ok: false, complete: true, problems: ["q"] } }).reasons,
    ).toEqual(["q"]);
  });
  it("fail on missing or errored grade", () => {
    expect(classify({ ...base, grade: null }).status).toBe("fail");
    expect(classify({ ...base, grade: { passed: 0, total: 0, error: "e" } }).status).toBe("fail");
  });
  it("low_score below 0.8 only", () => {
    expect(classify({ ...base, grade: { passed: 7, total: 10 } }).status).toBe("low_score");
    expect(classify({ ...base, grade: { passed: 8, total: 10 } }).status).toBe("pass");
  });
});

describe("toSessionRecord / buildResult", () => {
  const outcome: SessionOutcome = {
    role: "first",
    phase: "task",
    sessionId: "s",
    startedAt: 1_000_000,
    endedAt: 1_065_000,
    turns: 4,
    costUsd: 2,
    exitCode: 0,
    result: {
      subtype: "success",
      isError: false,
      numTurns: 4,
      costUsd: 2,
      durationMs: 1,
      terminalReason: null,
    },
    planUsage: { firstFiveHour: 0.1, firstSevenDay: 0.2, lastFiveHour: 0.123, lastSevenDay: 0.25 },
    breach: null,
  };
  it("sets model/effort and duration", () => {
    expect(toSessionRecord(outcome)).toMatchObject({
      model: DEV_MODEL,
      effort: DEV_EFFORT,
      durationSec: 65,
      resultSubtype: "success",
    });
  });
  it("assembles a result", () => {
    const orchestration: OrchestrationResult = {
      ok: true,
      failure: null,
      outcomes: [outcome],
      goAt: 1,
      goReason: "work",
      followUpSentAt: 2,
      startedAt: 1_000_000,
      endedAt: 1_100_000,
    };
    const r = buildResult({
      runId: "r1",
      testRepo: "gokulsankar2/tasklane-auto",
      limits: DEFAULT_LIMITS,
      orchestration,
      ...base,
      usageSummaries: { first: {}, second: {} },
      mergesOnStaging: 2,
      cardVersions: 5,
    });
    expect(r).toMatchObject({
      schema: "als-eval-auto/1",
      runId: "r1",
      status: "pass",
      mergesOnStaging: 2,
    });
    expect(r.sessions).toHaveLength(1);
    expect(r.planUsage).toEqual({
      fiveHour: { before: 10, after: 12.3 },
      weekly: { before: 20, after: 25 },
    });
  });
});
