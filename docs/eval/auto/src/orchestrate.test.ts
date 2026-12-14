import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, type Limits } from "./config.ts";
import type { Breach } from "./limits.ts";
import {
  type LaunchRequest,
  type OrchestratorDeps,
  orchestrate,
  type SessionHandle,
  type SessionOutcome,
} from "./orchestrate.ts";
import { emptyPlanUsage } from "./stream.ts";

const prompts = { first: "P1", second: "P2", followUp: "FU" };

interface Fake {
  req: LaunchRequest;
  stopped: Breach | null;
  startedAt: number;
  end(over?: Partial<SessionOutcome>): void;
  handle: SessionHandle;
}

function harness(
  opts: {
    limits?: Partial<Limits>;
    goFallbackMs?: number;
    startRule?: "together" | "work";
    onTick?: (t: number) => void;
  } = {},
) {
  let now = 1_000_000;
  const launches: Fake[] = [];
  const probes = { started: async () => false, merged: async () => false };
  const deps: OrchestratorDeps = {
    clock: () => now,
    sleep: async (ms) => {
      now += ms;
      opts.onTick?.(now);
    },
    sessionId: (role) => `sid-${role}`,
    log: () => {},
    launch: (req) => {
      let resolve!: (o: SessionOutcome) => void;
      const done = new Promise<SessionOutcome>((r) => {
        resolve = r;
      });
      const f: Fake = {
        req,
        stopped: null,
        startedAt: now,
        handle: {
          done,
          stop: (b) => {
            f.stopped = b;
            f.end({ breach: b });
          },
        },
        end: (over = {}) =>
          resolve({
            role: req.role,
            phase: req.phase,
            sessionId: req.sessionId,
            startedAt: f.startedAt,
            endedAt: now,
            turns: 5,
            costUsd: 1,
            exitCode: 0,
            result: null,
            planUsage: emptyPlanUsage(),
            breach: null,
            ...over,
          }),
      };
      launches.push(f);
      return f.handle;
    },
    secondHasStarted: () => probes.started(),
    firstMergeOnStaging: () => probes.merged(),
  };
  const cfg = {
    prompts,
    limits: { ...DEFAULT_LIMITS, ...opts.limits },
    goFallbackMs: opts.goFallbackMs ?? 120_000,
    ...(opts.startRule ? { startRule: opts.startRule } : {}),
    pollMs: 1000,
  };
  const find = (role: string, phase: string) =>
    launches.find((l) => l.req.role === role && l.req.phase === phase);
  return { deps, cfg, launches, probes, find, now: () => now };
}

describe("orchestrate", () => {
  it("(a) happy path follows second-first protocol", async () => {
    let tick = 0;
    const h = harness({
      onTick: () => {
        tick++;
        if (tick === 3) h.probes.started = async () => true;
        if (tick === 6) h.find("second", "task")?.end();
        if (tick === 8) h.probes.merged = async () => true;
        if (tick === 10) h.find("first", "task")?.end();
        if (tick === 12) h.find("second", "followup")?.end();
      },
    });
    const order: string[] = [];
    const origLaunch = h.deps.launch;
    h.deps.launch = (r) => {
      order.push(`${r.role}/${r.phase}@${tick}`);
      return origLaunch(r);
    };
    const res = await orchestrate(h.cfg, h.deps);
    expect(res.ok).toBe(true);
    expect(res.failure).toBeNull();
    expect(res.goReason).toBe("work");
    expect(order).toEqual(["second/task@0", "first/task@3", "second/followup@8"]);
    const second = h.find("second", "task") as Fake;
    const fu = h.find("second", "followup") as Fake;
    expect(fu.req).toMatchObject({ resume: true, sessionId: second.req.sessionId, prompt: "FU" });
    expect(h.find("first", "task")?.req).toMatchObject({ prompt: "P1", resume: false });
    expect(second.req).toMatchObject({ prompt: "P2", resume: false });
    expect(res.outcomes).toHaveLength(3);
    expect(res.followUpSentAt).not.toBeNull();
  });

  it("start rule together: the first starts right after the second, before any work is seen", async () => {
    let tick = 0;
    const h = harness({
      startRule: "together",
      onTick: () => {
        tick++;
        if (tick === 6) h.find("second", "task")?.end();
        if (tick === 8) h.probes.merged = async () => true;
        if (tick === 10) h.find("first", "task")?.end();
        if (tick === 12) h.find("second", "followup")?.end();
      },
    });
    const order: string[] = [];
    const origLaunch = h.deps.launch;
    h.deps.launch = (r) => {
      order.push(`${r.role}/${r.phase}@${tick}`);
      return origLaunch(r);
    };
    const res = await orchestrate(h.cfg, h.deps);
    expect(res.ok).toBe(true);
    expect(res.goReason).toBe("together");
    // The second is still launched (and so prompted) first.
    expect(order).toEqual(["second/task@0", "first/task@0", "second/followup@8"]);
  });

  it("start rule together still probes for the second's work after GO, and stops once it is seen", async () => {
    let tick = 0;
    let probeCalls = 0;
    let started = false;
    const h = harness({
      startRule: "together",
      onTick: () => {
        tick++;
        if (tick === 4) started = true;
        if (tick === 6) h.find("second", "task")?.end();
        if (tick === 8) h.probes.merged = async () => true;
        if (tick === 10) h.find("first", "task")?.end();
        if (tick === 12) h.find("second", "followup")?.end();
      },
    });
    h.probes.started = async () => {
      probeCalls++;
      return started;
    };
    const res = await orchestrate(h.cfg, h.deps);
    expect(res.ok).toBe(true);
    expect(started).toBe(true);
    // Probed on each tick until it fired (tick 4), never again after.
    expect(probeCalls).toBeGreaterThanOrEqual(2);
    expect(probeCalls).toBeLessThanOrEqual(6);
  });

  it("(b) GO by fallback after goFallbackMs", async () => {
    let tick = 0;
    const h = harness({
      goFallbackMs: 5000,
      onTick: () => {
        tick++;
        if (tick === 20) {
          h.find("first", "task")?.end();
          h.find("second", "task")?.end();
          h.probes.merged = async () => true;
        }
        if (tick === 22) h.find("second", "followup")?.end();
      },
    });
    const res = await orchestrate(h.cfg, h.deps);
    expect(res.goReason).toBe("fallback");
    expect((res.goAt ?? 0) - res.startedAt).toBeGreaterThanOrEqual(5000);
    expect((res.goAt ?? 0) - res.startedAt).toBeLessThan(7000);
    expect(res.ok).toBe(true);
  });

  it("GO immediately when the second ends first", async () => {
    let tick = 0;
    const h = harness({
      onTick: () => {
        tick++;
        if (tick === 1) h.find("second", "task")?.end();
        if (tick === 3) {
          h.probes.merged = async () => true;
          h.find("first", "task")?.end();
        }
        if (tick === 5) h.find("second", "followup")?.end();
      },
    });
    const res = await orchestrate(h.cfg, h.deps);
    expect(res.goReason).toBe("second_ended");
    expect(res.ok).toBe(true);
  });

  it("(c) first ends without merge: no follow-up, no_first_merge", async () => {
    let tick = 0;
    const h = harness({
      onTick: () => {
        tick++;
        if (tick === 1) h.probes.started = async () => true;
        if (tick === 3) h.find("second", "task")?.end();
        if (tick === 5) h.find("first", "task")?.end();
      },
    });
    const res = await orchestrate(h.cfg, h.deps);
    expect(res.ok).toBe(false);
    expect(res.failure?.kind).toBe("no_first_merge");
    expect(h.find("second", "followup")).toBeUndefined();
  });

  it("(c2) merge appearing right as the first ends still counts", async () => {
    let tick = 0;
    const h = harness({
      onTick: () => {
        tick++;
        if (tick === 1) h.probes.started = async () => true;
        if (tick === 3) h.find("second", "task")?.end();
        if (tick === 5) {
          h.probes.merged = async () => true;
          h.find("first", "task")?.end();
        }
        if (tick === 7) h.find("second", "followup")?.end();
      },
    });
    const res = await orchestrate(h.cfg, h.deps);
    expect(res.ok).toBe(true);
  });

  it("(d) a session breach stops the others and skips the follow-up", async () => {
    let tick = 0;
    const breach: Breach = { kind: "turns", role: "first", detail: "too many turns" };
    const h = harness({
      onTick: () => {
        tick++;
        if (tick === 1) h.probes.started = async () => true;
        if (tick === 4) h.find("first", "task")?.end({ breach });
      },
    });
    const res = await orchestrate(h.cfg, h.deps);
    expect(res.ok).toBe(false);
    expect(res.failure).toEqual(breach);
    expect(h.find("second", "task")?.stopped).toEqual(breach);
    expect(h.find("second", "followup")).toBeUndefined();
  });

  it("(d2) a breach by the second before GO stops it and never launches the first", async () => {
    const breach: Breach = { kind: "api_error", role: "second", detail: "boom" };
    let tick = 0;
    const h = harness({
      onTick: () => {
        if (++tick === 1) h.find("second", "task")?.end({ breach });
      },
    });
    const res = await orchestrate(h.cfg, h.deps);
    expect(res.failure).toEqual(breach);
    expect(h.find("first", "task")).toBeUndefined();
  });

  it("(e) total budget reservation prevents launching the follow-up", async () => {
    let tick = 0;
    // 2 sessions of $10 reserved fits in 25; after both finish at $10 each, spent 20 + 10 > 25.
    const h = harness({
      limits: { sessionBudgetUsd: 10, totalBudgetUsd: 25 },
      onTick: () => {
        tick++;
        if (tick === 1) h.probes.started = async () => true;
        if (tick === 3) {
          h.probes.merged = async () => true;
          h.find("second", "task")?.end({ costUsd: 10 });
          h.find("first", "task")?.end({ costUsd: 10 });
        }
      },
    });
    const res = await orchestrate(h.cfg, h.deps);
    expect(res.ok).toBe(false);
    expect(res.failure?.kind).toBe("total_budget");
    expect(h.find("second", "followup")).toBeUndefined();
  });

  it("(e2) total budget blocks the first launch while second is running", async () => {
    const h = harness({ limits: { sessionBudgetUsd: 10, totalBudgetUsd: 15 } });
    h.probes.started = async () => true;
    const res = await orchestrate(h.cfg, h.deps);
    expect(res.failure?.kind).toBe("total_budget");
    expect(h.find("first", "task")).toBeUndefined();
    expect(h.find("second", "task")?.stopped?.kind).toBe("total_budget");
  });

  it("(f) run timeout stops everything", async () => {
    const h = harness({ limits: { runTimeoutMs: 10_000 } });
    const res = await orchestrate(h.cfg, h.deps);
    expect(res.ok).toBe(false);
    expect(res.failure?.kind).toBe("run_timeout");
    for (const l of h.launches) expect(l.stopped?.kind).toBe("run_timeout");
    expect(h.launches.length).toBeGreaterThan(0);
  });

  it("(g) probes that throw do not crash the run", async () => {
    let tick = 0;
    const h = harness({
      onTick: () => {
        tick++;
        if (tick === 2) h.find("second", "task")?.end();
        if (tick === 4) {
          h.probes.merged = async () => true;
          h.find("first", "task")?.end();
        }
        if (tick === 6) h.find("second", "followup")?.end();
      },
    });
    let calls = 0;
    h.probes.started = async () => {
      throw new Error("gh down");
    };
    const real = h.deps.firstMergeOnStaging;
    h.deps.firstMergeOnStaging = async () => {
      if (calls++ < 1) throw new Error("gh down");
      return real();
    };
    const res = await orchestrate(h.cfg, h.deps);
    expect(res.ok).toBe(true);
  });
});
