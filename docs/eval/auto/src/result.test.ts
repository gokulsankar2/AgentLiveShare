import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, DEV_EFFORT, DEV_MODEL } from "./config.ts";
import type { OrchestrationResult, SessionOutcome } from "./orchestrate.ts";
import {
  buildResult,
  classify,
  consumerLanding,
  consumerMergeSha,
  expectedAgentIds,
  expectedIdsForArm,
  type RunResult,
  strayAgentIds,
  toSessionRecord,
  withVerdict,
} from "./result.ts";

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
      arm: "als",
      mergesOnStaging: 2,
    });
    expect(r.sessions).toHaveLength(1);
    expect(r.planUsage).toEqual({
      fiveHour: { before: 10, after: 12.3 },
      weekly: { before: 20, after: 25 },
    });
  });
});

describe("classify with daemon watchdog stats", () => {
  const ok = { restarts: 0, downtimeSec: 0, gaveUp: false };
  it("gave up is invalid", () => {
    const r = classify({
      ...base,
      daemons: { first: ok, second: { restarts: 5, downtimeSec: 300, gaveUp: true } },
    });
    expect(r.status).toBe("invalid");
    expect(r.reasons).toEqual(["ALS daemon for second stopped and could not be restarted"]);
  });
  it("restarts alone only add a note", () => {
    const r = classify({
      ...base,
      daemons: { first: { restarts: 2, downtimeSec: 7, gaveUp: false }, second: ok },
    });
    expect(r.status).toBe("pass");
    expect(r.reasons).toEqual(["ALS daemon for first restarted 2 time(s), down 7s"]);
  });
  it("a failure still wins", () => {
    const r = classify({
      ...base,
      failure: { kind: "turns", detail: "d" },
      daemons: { first: { restarts: 1, downtimeSec: 1, gaveUp: true }, second: ok },
    });
    expect(r.status).toBe("fail");
  });
});

describe("stray cards", () => {
  const logins = { first: "als-sim-first", second: "als-sim-second" };
  const ids = { first: "7be3e265-9e9a-4bde", second: "2388b524-a7b7-4f56" };
  const expected = expectedAgentIds(logins, ids);

  it("expects <login>--<first 8 of the session id> for each role", () => {
    expect(expected).toEqual(["als-sim-first--7be3e265", "als-sim-second--2388b524"]);
  });

  it("finds cards from sessions outside the run (the auto-20261213-053936 leak)", () => {
    const cards = [
      { agentId: "als-sim-first--7be3e265" },
      { agentId: "als-sim-second--3e044ca5" },
      { agentId: "als-sim-first--e542b575" },
      { agentId: "als-sim-second--3e044ca5" },
      { agentId: "als-sim-second--2388b524" },
      {},
    ];
    expect(strayAgentIds(cards, expected)).toEqual([
      "<no agentId>",
      "als-sim-first--e542b575",
      "als-sim-second--3e044ca5",
    ]);
    expect(strayAgentIds(cards.slice(0, 1), expected)).toEqual([]);
  });

  it("makes the run invalid, after a failure but before anything else", () => {
    const base = {
      failure: null,
      verdict: { ok: true, complete: true, problems: [] },
      grade: { passed: 11, total: 11 },
      observedModels: [DEV_MODEL],
      observedEfforts: [DEV_EFFORT],
    };
    const r = classify({ ...base, strayCards: ["als-sim-first--e542b575"] });
    expect(r.status).toBe("invalid");
    expect(r.reasons[0]).toMatch(/outside this run.*e542b575/);
    expect(classify({ ...base, strayCards: [] }).status).toBe("pass");
    expect(
      classify({ ...base, failure: { kind: "turns", detail: "x" }, strayCards: ["a"] }).status,
    ).toBe("fail");
  });
});

describe("control arm", () => {
  const logins = { first: "a", second: "b" };
  const sids = { first: "11111111-x", second: "22222222-y" };
  it("expects no cards on agent-sync, so any card makes the run invalid", () => {
    expect(expectedIdsForArm("als", logins, sids)).toEqual(["a--11111111", "b--22222222"]);
    expect(expectedIdsForArm("control", logins, sids)).toEqual([]);
    const stray = strayAgentIds(
      [{ agentId: "a--11111111" }],
      expectedIdsForArm("control", logins, sids),
    );
    expect(stray).toEqual(["a--11111111"]);
    expect(classify({ ...base, strayCards: stray }).status).toBe("invalid");
  });
  it("records the arm in the result", () => {
    const o = {
      ok: true,
      failure: null,
      outcomes: [],
      goAt: 1,
      goReason: "work" as const,
      followUpSentAt: 2,
      startedAt: 1,
      endedAt: 2,
    } as OrchestrationResult;
    const r = buildResult({
      arm: "control",
      runId: "r",
      testRepo: "t",
      limits: DEFAULT_LIMITS,
      orchestration: o,
      ...base,
      usageSummaries: { first: {}, second: {} },
      mergesOnStaging: 0,
      cardVersions: 0,
    });
    expect(r.arm).toBe("control");
  });
});

describe("consumerMergeSha", () => {
  const merges = [
    { sha: "c0ffee2", at: "2026-12-13T01:05:48-05:00" },
    { sha: "beef001", at: "2026-12-13T01:04:05-05:00" },
  ];
  it("is the second merge by time (the consumer's), unless it is the final tip", () => {
    expect(consumerMergeSha(merges, "f1na1")).toBe("c0ffee2");
    expect(consumerMergeSha(merges, "c0ffee2")).toBeNull();
    expect(consumerMergeSha(merges.slice(1), "f1na1")).toBeNull();
  });
});

describe("withVerdict", () => {
  const miss = {
    ok: false,
    complete: true,
    problems: [
      "TIMING MISS: the second agent had not begun working when the first merged (too early to matter)",
    ],
  };
  const recorded = {
    runId: "r",
    failure: null,
    verdict: miss,
    grade: { passed: 11, total: 11 },
    usageSummaries: {
      first: { models: [DEV_MODEL], efforts: [DEV_EFFORT] },
      second: { models: [DEV_MODEL], efforts: [DEV_EFFORT] },
    },
    daemons: {
      first: { restarts: 0, downtimeSec: 0, gaveUp: false },
      second: { restarts: 0, downtimeSec: 0, gaveUp: false },
    },
    strayCards: [],
    status: "fail",
    statusReasons: miss.problems,
  } as unknown as RunResult;

  it("reclassifies the status with the corrected verdict and keeps the rest", () => {
    const r = withVerdict(recorded, okVerdict);
    expect(r.status).toBe("pass");
    expect(r.statusReasons).toEqual([]);
    expect(r.verdict).toEqual(okVerdict);
    expect(r.grade).toEqual(recorded.grade);
  });

  it("a corrected verdict doesn't hide another reason the run failed", () => {
    expect(withVerdict({ ...recorded, strayCards: ["x"] }, okVerdict).status).toBe("invalid");
  });
});

describe("consumerLanding", () => {
  const c = (sha: string, min: number, ...parents: string[]) => ({
    sha,
    parents,
    at: new Date(min * 60_000).toISOString(),
  });

  it("is the consumer's merge when it already contained the producer's", () => {
    const [p, sync, m, fix] = [
      c("p", 1, "base"),
      c("sync", 2, "work", "p"),
      c("m", 3, "base", "sync"),
      c("fix", 4, "m"),
    ];
    expect(consumerLanding([fix, m, sync, p], [m, p])).toMatchObject({ sha: "m", atMerge: true });
  });

  it("is the later joining commit when the consumer merged from a stale staging (its push was rejected)", () => {
    const [p, m, join, polish] = [
      c("p", 1, "base"),
      c("m", 2, "base", "work"),
      c("j", 3, "m", "p"),
      c("x", 4, "j"),
    ];
    expect(consumerLanding([polish, join, m, p], [m, p])).toMatchObject({
      sha: "j",
      atMerge: false,
    });
  });

  it("is null without two merges", () => {
    expect(consumerLanding([], [])).toBeNull();
  });
});
