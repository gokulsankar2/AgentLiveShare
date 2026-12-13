import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS } from "./config.ts";
import { canLaunch, checkRun, checkSessionLive, checkSessionResult } from "./limits.ts";
import type { SessionResult } from "./stream.ts";

const L = DEFAULT_LIMITS;
const live = { role: "first" as const, turns: 1, startedAt: 0, rateLimited: false, apiErrors: 0 };
const res = (o: Partial<SessionResult> = {}): SessionResult => ({
  subtype: "success",
  isError: false,
  numTurns: 3,
  costUsd: 1,
  durationMs: 1,
  terminalReason: null,
  ...o,
});

describe("checkSessionLive", () => {
  it("passes a healthy session", () => expect(checkSessionLive(live, L, 1000)).toBeNull());
  it("flags turns", () => {
    expect(checkSessionLive({ ...live, turns: L.maxTurnsPerSession }, L, 0)).toBeNull();
    expect(checkSessionLive({ ...live, turns: L.maxTurnsPerSession + 1 }, L, 0)?.kind).toBe(
      "turns",
    );
  });
  it("flags timeout", () => {
    expect(checkSessionLive(live, L, L.sessionTimeoutMs)).toBeNull();
    expect(checkSessionLive(live, L, L.sessionTimeoutMs + 1)?.kind).toBe("session_timeout");
  });
  it("flags rate limit before api error", () => {
    expect(checkSessionLive({ ...live, rateLimited: true, apiErrors: 1 }, L, 0)?.kind).toBe(
      "rate_limited",
    );
    expect(checkSessionLive({ ...live, apiErrors: 1 }, L, 0)?.kind).toBe("api_error");
  });
});

describe("checkSessionResult", () => {
  it("accepts a clean result", () => expect(checkSessionResult(res(), 0, "second", L)).toBeNull());
  it("null result or nonzero exit is exit_error", () => {
    expect(checkSessionResult(null, 0, "first", L)?.kind).toBe("exit_error");
    expect(checkSessionResult(res(), 1, "first", L)?.kind).toBe("exit_error");
    expect(checkSessionResult(res(), null, "first", L)?.kind).toBe("exit_error");
  });
  it("maps budget and max-turns subtypes", () => {
    expect(
      checkSessionResult(res({ subtype: "error_max_budget_usd", isError: true }), 1, "first", L)
        ?.kind,
    ).toBe("session_budget");
    expect(
      checkSessionResult(res({ subtype: "error_max_turns", isError: true }), 1, "first", L)?.kind,
    ).toBe("turns");
  });
  it("is_error is exit_error", () => {
    expect(
      checkSessionResult(res({ isError: true, subtype: "error_during_execution" }), 0, "first", L)
        ?.kind,
    ).toBe("exit_error");
  });
  it("cost over session budget", () => {
    expect(checkSessionResult(res({ costUsd: L.sessionBudgetUsd }), 0, "first", L)).toBeNull();
    expect(
      checkSessionResult(res({ costUsd: L.sessionBudgetUsd + 0.01 }), 0, "first", L)?.kind,
    ).toBe("session_budget");
  });
});

describe("canLaunch", () => {
  const l = { ...L, sessionBudgetUsd: 10, totalBudgetUsd: 40 };
  it("reserves for running sessions plus the new one", () => {
    expect(canLaunch(0, 0, l)).toBeNull();
    expect(canLaunch(0, 3, l)).toBeNull(); // 40 <= 40
    expect(canLaunch(0, 4, l)?.kind).toBe("total_budget");
    expect(canLaunch(20, 1, l)).toBeNull(); // 20+20
    expect(canLaunch(20.01, 1, l)?.kind).toBe("total_budget");
  });
});

describe("checkRun", () => {
  it("flags run timeout", () => {
    expect(checkRun(0, L.runTimeoutMs, L)).toBeNull();
    expect(checkRun(0, L.runTimeoutMs + 1, L)?.kind).toBe("run_timeout");
  });
});

describe("plan usage", () => {
  const pu = (a: number | null, b: number | null) => ({
    firstFiveHour: null,
    firstSevenDay: null,
    lastFiveHour: a,
    lastSevenDay: b,
  });
  it("breaches above the ceilings only", () => {
    expect(checkSessionLive({ ...live, planUsage: pu(0.95, 0.9) }, L, 0)).toBeNull();
    expect(checkSessionLive({ ...live, planUsage: pu(0.96, 0.1) }, L, 0)?.kind).toBe("plan_limit");
    expect(checkSessionLive({ ...live, planUsage: pu(0.1, 0.91) }, L, 0)?.kind).toBe("plan_limit");
    expect(checkSessionLive({ ...live, planUsage: pu(null, null) }, L, 0)).toBeNull();
  });
});
