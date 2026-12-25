import { describe, expect, it } from "vitest";
import { countValidByArm, nextArmToRun, planLimitReached } from "./run-series.ts";

describe("run-series helpers", () => {
  it("balances arms and alternates when tied", () => {
    expect(nextArmToRun({ counts: { als: 2, control: 2 }, target: 5, lastArm: "als" })).toBe(
      "control",
    );
    expect(nextArmToRun({ counts: { als: 2, control: 2 }, target: 5, lastArm: "control" })).toBe(
      "als",
    );
    expect(nextArmToRun({ counts: { als: 2, control: 3 }, target: 5, lastArm: "control" })).toBe(
      "als",
    );
    expect(nextArmToRun({ counts: { als: 3, control: 2 }, target: 5, lastArm: "als" })).toBe(
      "control",
    );
    expect(nextArmToRun({ counts: { als: 5, control: 5 }, target: 5, lastArm: "als" })).toBeNull();
  });

  it("counts only valid runs under the given startRule", () => {
    const counts = countValidByArm(
      [
        {
          runId: "1",
          arm: "als",
          startRule: "together",
          status: "pass",
          verdict: { ok: true },
          sessions: [],
        },
        {
          runId: "2",
          arm: "als",
          startRule: "together",
          status: "fail",
          verdict: { ok: false },
          sessions: [],
        },
        {
          runId: "3",
          arm: "control",
          startRule: "together",
          status: "pass",
          verdict: { ok: true },
          sessions: [],
        },
        {
          runId: "4",
          arm: "control",
          startRule: "work",
          status: "pass",
          verdict: { ok: true },
          sessions: [],
        },
      ],
      "together",
    );
    expect(counts).toEqual({ als: 1, control: 1, alsIds: ["1"], controlIds: ["3"] });
  });

  it("stops when plan usage approaches ceilings", () => {
    expect(planLimitReached(undefined)).toBeNull();
    expect(
      planLimitReached({
        runId: "1",
        status: "pass",
        sessions: [],
        planUsage: { fiveHour: { after: 80 }, weekly: { after: 70 } },
      }),
    ).toBeNull();
    expect(
      planLimitReached({
        runId: "1",
        status: "pass",
        sessions: [],
        planUsage: { fiveHour: { after: 95 }, weekly: { after: 70 } },
      }),
    ).toMatch(/5-hour/);
    expect(
      planLimitReached(
        {
          runId: "1",
          status: "pass",
          sessions: [],
          planUsage: {
            fiveHour: { after: 95, resetsAt: "2026-12-14T06:00:00Z" },
            weekly: { after: 70 },
          },
        },
        84,
        90,
        Date.parse("2026-12-14T06:01:00Z"),
      ),
    ).toBeNull();
    expect(
      planLimitReached({
        runId: "1",
        status: "pass",
        sessions: [],
        planUsage: { fiveHour: { after: 20 }, weekly: { after: 90 } },
      }),
    ).toMatch(/weekly/);
  });
});
