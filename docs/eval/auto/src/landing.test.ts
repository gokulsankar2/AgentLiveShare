import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, type Limits } from "./config.ts";
import type { LandOutcome, LandResult } from "./land-branch.ts";
import { fillFailure, type LandingDeps, runLanding, spentUsd } from "./landing.ts";
import type { Breach } from "./limits.ts";
import type { LaunchRequest, Role, SessionOutcome } from "./orchestrate.ts";
import { emptyPlanUsage } from "./stream.ts";

const prompts = { first: "P1", second: "P2", followUp: "FU {{failure}}" };

const landResult = (outcome: LandOutcome): LandResult => ({
  outcome,
  branch: "b",
  sha: null,
  files: [],
  failedChecks: [],
  grade: null,
  failure: outcome === "conflict" ? "merge conflict in $& a.ts" : null,
});

interface Script {
  /** Tick at which each session ends, by `role/phase`. */
  ends?: Partial<Record<string, number>>;
  outcomes: Partial<Record<Role, (LandOutcome | "throw")[]>>;
  limits?: Partial<Limits>;
  breachAt?: { key: string; breach: Breach };
  /** Ticks a landing takes. */
  landTicks?: number;
  interruptAt?: number;
}

/** A clock that moves one tick per sleep; sessions end and landings finish at scripted ticks. */
async function run(s: Script) {
  let tick = 0;
  const events: string[] = [];
  const launches: LaunchRequest[] = [];
  const stopped: string[] = [];
  const due: { at: number; fn: () => void }[] = [];
  const at = (when: number, fn: () => void) => due.push({ at: when, fn });
  const deps: LandingDeps = {
    clock: () => tick * 1000,
    sleep: async () => {
      tick++;
      if (tick > 500) throw new Error("never finished");
      for (const d of due.splice(0))
        if (d.at <= tick) d.fn();
        else due.push(d);
    },
    sessionId: (role) => `sid-${role}`,
    log: () => {},
    interrupted: () =>
      s.interruptAt !== undefined && tick >= s.interruptAt
        ? { kind: "exit_error", detail: "interrupted by SIGINT" }
        : null,
    launch: (req) => {
      launches.push(req);
      const key = `${req.role}/${req.phase}`;
      events.push(`start ${key}`);
      let resolve!: (o: SessionOutcome) => void;
      const done = new Promise<SessionOutcome>((r) => {
        resolve = r;
      });
      let over = false;
      const end = (breach: Breach | null) => {
        if (over) return;
        over = true;
        events.push(`end ${key}`);
        resolve({
          role: req.role,
          phase: req.phase,
          sessionId: req.sessionId,
          startedAt: 0,
          endedAt: tick * 1000,
          turns: 1,
          costUsd: 1,
          exitCode: 0,
          result: null,
          planUsage: emptyPlanUsage(),
          breach,
        });
      };
      const when = s.ends?.[key] ?? (req.role === "first" ? 2 : 3);
      at(req.phase === "followup" ? tick + 2 : when, () =>
        end(s.breachAt?.key === key ? s.breachAt.breach : null),
      );
      return {
        done,
        stop: (b) => {
          stopped.push(key);
          end(b);
        },
      };
    },
    land: (role) =>
      new Promise((resolve, reject) => {
        events.push(`land ${role}`);
        const next = s.outcomes[role]?.shift() ?? "landed";
        let over = false;
        const settle = () => {
          if (over) return;
          over = true;
          if (next === "throw") reject(new Error("boom"));
          else resolve(landResult(next));
        };
        at(tick + (s.landTicks ?? 1), settle);
        // A runner that is finishing waits for the landing without sleeping, so no more ticks come.
        setTimeout(settle, 200);
      }),
  };
  const result = await runLanding(
    { prompts, limits: { ...DEFAULT_LIMITS, ...s.limits }, pollMs: 1000 },
    deps,
  );
  return { result, events, launches, stopped };
}

describe("landing protocol", () => {
  it("starts second then first, and lands in that order: first, then second", async () => {
    const { result, events } = await run({ outcomes: {} });
    expect(events).toEqual([
      "start second/task",
      "start first/task",
      "end first/task",
      "land first",
      "end second/task",
      "land second",
    ]);
    expect(result).toMatchObject({ status: "valid", followUps: 0, endedFirst: "first" });
    expect(result.attempts.map((a) => [a.role, a.outcome])).toEqual([
      ["first", "landed"],
      ["second", "landed"],
    ]);
    expect(result.attempts[0]).toMatchObject({ startedAt: 2000, endedAt: 3000 });
  });

  it("makes an earlier second wait for the first", async () => {
    const { result, events } = await run({ outcomes: {}, ends: { "first/task": 8 } });
    expect(result.endedFirst).toBe("second");
    expect(events.indexOf("land second")).toBeGreaterThan(events.indexOf("land first"));
  });

  it("follows up in the same session with the failure filled in, at most twice", async () => {
    const { result, launches } = await run({
      outcomes: { second: ["conflict", "checks_failed", "conflict", "landed"] },
    });
    const followUps = launches.filter((l) => l.phase === "followup");
    expect(followUps).toHaveLength(2);
    expect(followUps[0]).toMatchObject({
      resume: true,
      sessionId: "sid-second",
      prompt: "FU merge conflict in $& a.ts",
    });
    expect(result).toMatchObject({ status: "valid", followUps: 2 });
    expect(result.attempts).toHaveLength(4);
  });

  it("finishes, unsolved but valid, when the second pushed no branch", async () => {
    const { result, launches } = await run({ outcomes: { second: ["no_branch"] } });
    expect(result.status).toBe("valid");
    expect(launches).toHaveLength(2);
  });

  it("is invalid and stops the second when the first can't land", async () => {
    const { result, stopped } = await run({
      outcomes: { first: ["checks_failed"] },
      ends: { "second/task": 50 },
    });
    expect(result).toMatchObject({ status: "invalid", reason: "first_not_landable" });
    expect(stopped).toEqual(["second/task"]);
  });

  it("is invalid when staging moved or landing crashed", async () => {
    expect((await run({ outcomes: { second: ["staging_moved"] } })).result.reason).toBe(
      "staging_moved",
    );
    expect((await run({ outcomes: { first: ["staging_moved"] } })).result.reason).toBe(
      "staging_moved",
    );
    expect((await run({ outcomes: { second: ["throw"] } })).result.reason).toBe("land_error: boom");
  });

  it("stops everything on a breach, and waits for a running landing", async () => {
    const { result, stopped } = await run({
      outcomes: {},
      ends: { "second/task": 4 },
      landTicks: 10,
      breachAt: { key: "second/task", breach: { kind: "plan_limit", detail: "too much" } },
    });
    expect(result).toMatchObject({ status: "invalid", reason: "too much" });
    expect(result.attempts.map((a) => a.role)).toEqual(["first"]);
    expect(stopped).toEqual([]);
  });

  it("stops on the run limit and on an interrupt", async () => {
    const late = await run({
      outcomes: {},
      ends: { "second/task": 100 },
      limits: { runTimeoutMs: 10_000 },
    });
    expect(late.result.failure?.kind).toBe("run_timeout");
    expect(late.stopped).toEqual(["second/task"]);
    const cut = await run({ outcomes: {}, landTicks: 20, interruptAt: 5 });
    expect(cut.result.reason).toBe("interrupted by SIGINT");
  });

  it("never launches past the total budget", async () => {
    const { result } = await run({ outcomes: {}, limits: { totalBudgetUsd: 20 } });
    expect(result.status).toBe("invalid");
    expect(result.failure?.kind).toBe("total_budget");
  });

  it("counts a resumed session's cumulative cost once", () => {
    expect(
      spentUsd([
        { sessionId: "a", costUsd: 1 },
        { sessionId: "a", costUsd: 1.5 },
        { sessionId: "b", costUsd: 2 },
      ]),
    ).toBe(3.5);
    expect(fillFailure("x {{failure}} y", "$1")).toBe("x $1 y");
  });
});
