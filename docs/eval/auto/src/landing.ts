/**
 * The landing protocol: both developers push a branch and stop, the runner lands them in order (first, then
 * second), and the second repairs what doesn't land, at most twice. Pure logic with injected deps.
 */

import type { Limits } from "./config.ts";
import type { LandOutcome, LandResult } from "./land-branch.ts";
import { type Breach, checkRun } from "./limits.ts";
import type { LaunchRequest, Role, SessionHandle, SessionOutcome } from "./orchestrate.ts";
import { createSessionPool } from "./session-pool.ts";

export const MAX_FOLLOW_UPS = 2;

export interface LandingConfig {
  prompts: { first: string; second: string; followUp: string };
  limits: Limits;
  pollMs: number;
}

export interface LandingDeps {
  clock(): number;
  sleep(ms: number): Promise<void>;
  sessionId(role: Role): string;
  log(msg: string): void;
  launch(req: LaunchRequest): SessionHandle;
  land(role: Role): Promise<LandResult>;
  /** Set when the run was told to stop (Ctrl-C), which may happen while no session is running. */
  interrupted?(): Breach | null;
}

export interface Attempt {
  role: Role;
  startedAt: number;
  endedAt: number;
  outcome: LandOutcome | "error";
  result: LandResult | null;
}

export interface LandingRun {
  status: "valid" | "invalid";
  reason: string | null;
  failure: Breach | null;
  outcomes: SessionOutcome[];
  attempts: Attempt[];
  followUps: number;
  endedFirst: Role | null;
  startedAt: number;
  endedAt: number;
}

export const fillFailure = (followUp: string, failure: string) =>
  followUp.replaceAll("{{failure}}", () => failure);

/** total_cost_usd of a resumed session includes the earlier spend, so each session counts once, at its highest. */
export function spentUsd(outcomes: { sessionId: string; costUsd: number }[]): number {
  const by = new Map<string, number>();
  for (const o of outcomes) by.set(o.sessionId, Math.max(by.get(o.sessionId) ?? 0, o.costUsd));
  return [...by.values()].reduce((a, b) => a + b, 0);
}

export async function runLanding(cfg: LandingConfig, deps: LandingDeps): Promise<LandingRun> {
  const startedAt = deps.clock();
  const pool = createSessionPool(cfg.limits, deps, spentUsd);
  const attempts: Attempt[] = [];
  let followUps = 0;
  let firstLanded = false;
  let seen = 0;
  let endedFirst: Role | null = null;
  let landing: { done: Attempt | null; error: string | null; promise: Promise<void> } | null = null;

  const startLanding = (role: Role) => {
    const at = deps.clock();
    const current: NonNullable<typeof landing> = {
      done: null,
      error: null,
      promise: Promise.resolve(),
    };
    deps.log(`landing ${role}`);
    current.promise = (async () => {
      try {
        const result = await deps.land(role);
        current.done = {
          role,
          startedAt: at,
          endedAt: deps.clock(),
          outcome: result.outcome,
          result,
        };
      } catch (e) {
        current.error = e instanceof Error ? e.message : String(e);
        current.done = {
          role,
          startedAt: at,
          endedAt: deps.clock(),
          outcome: "error",
          result: null,
        };
      }
    })();
    landing = current;
  };

  const finish = async (reason: string | null, failure: Breach | null): Promise<LandingRun> => {
    await pool.stopAll(failure ?? { kind: "exit_error", detail: reason ?? "run over" });
    // Never leave a landing running: it could push after the run is over.
    if (landing) {
      await landing.promise;
      if (landing.done) attempts.push(landing.done);
    }
    return {
      status: reason === null ? "valid" : "invalid",
      reason,
      failure,
      outcomes: pool.outcomes,
      attempts,
      followUps,
      endedFirst,
      startedAt,
      endedAt: deps.clock(),
    };
  };

  const start = (req: LaunchRequest): Breach | null => {
    try {
      return pool.start(req);
    } catch (e) {
      return {
        kind: "exit_error",
        role: req.role,
        detail: e instanceof Error ? e.message : String(e),
      };
    }
  };

  for (const role of ["second", "first"] as const) {
    const b = start({
      role,
      phase: "task",
      prompt: cfg.prompts[role],
      sessionId: deps.sessionId(role),
      resume: false,
    });
    if (b) return finish(b.detail, b);
  }

  for (;;) {
    // Let settled session and landing promises run their bookkeeping.
    await Promise.resolve();
    await Promise.resolve();

    let failure: Breach | null = null;
    while (seen < pool.outcomes.length) {
      const o = pool.outcomes[seen++] as SessionOutcome;
      deps.log(
        `${o.role}/${o.phase} ended (turns ${o.turns}${o.breach ? `, breach ${o.breach.kind}` : ""})`,
      );
      if (o.phase === "task") endedFirst ??= o.role;
      failure ??= o.breach;
    }
    failure ??= deps.interrupted?.() ?? checkRun(startedAt, deps.clock(), cfg.limits);
    if (failure) return finish(failure.detail, failure);

    const current = landing as { done: Attempt | null; error: string | null } | null;
    if (current?.done) {
      const a = current.done;
      attempts.push(a);
      landing = null;
      deps.log(
        `landing ${a.role}: ${a.outcome}${a.result?.failure ? ` (${a.result.failure})` : ""}`,
      );
      if (a.outcome === "error") return finish(`land_error: ${current.error}`, null);
      if (a.outcome === "staging_moved") return finish("staging_moved", null);
      if (a.role === "first") {
        if (a.outcome !== "landed") return finish("first_not_landable", null);
        firstLanded = true;
      } else if (
        a.outcome === "landed" ||
        a.outcome === "no_branch" ||
        followUps >= MAX_FOLLOW_UPS
      ) {
        return finish(null, null);
      } else {
        const b = start({
          role: "second",
          phase: "followup",
          prompt: fillFailure(cfg.prompts.followUp, a.result?.failure ?? a.outcome),
          sessionId: deps.sessionId("second"),
          resume: true,
        });
        if (b) return finish(b.detail, b);
        followUps++;
      }
    }

    if (!landing) {
      const ended = (role: Role) => pool.outcomes.filter((o) => o.role === role).length;
      const secondBusy = pool.running().some((s) => s.req.role === "second");
      if (!firstLanded) {
        if (ended("first")) startLanding("first");
      } else if (
        !secondBusy &&
        ended("second") > attempts.filter((a) => a.role === "second").length
      ) {
        startLanding("second");
      }
    }

    await deps.sleep(cfg.pollMs);
  }
}
