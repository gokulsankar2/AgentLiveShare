/** The sessions of one run: launching within the budget, crash handling, stopping. Shared by both state machines. */

import type { Limits } from "./config.ts";
import { type Breach, canLaunch } from "./limits.ts";
import type { LaunchRequest, Phase, Role, SessionHandle, SessionOutcome } from "./orchestrate.ts";
import { emptyPlanUsage } from "./stream.ts";

export interface PooledSession {
  req: LaunchRequest;
  handle: SessionHandle;
  startedAt: number;
  outcome: SessionOutcome | null;
}

export function createSessionPool(
  limits: Limits,
  deps: {
    clock(): number;
    launch(req: LaunchRequest): SessionHandle;
    log(msg: string): void;
  },
  spentUsd: (outcomes: SessionOutcome[]) => number = (os) => os.reduce((a, o) => a + o.costUsd, 0),
) {
  const outcomes: SessionOutcome[] = [];
  const sessions: PooledSession[] = [];
  const running = () => sessions.filter((s) => s.outcome === null);

  /** Null when the session was launched, otherwise why it may not be. */
  const start = (req: LaunchRequest): Breach | null => {
    const b = canLaunch(spentUsd(outcomes), running().length, limits);
    if (b) return b;
    const handle = deps.launch(req);
    const s: PooledSession = { req, handle, startedAt: deps.clock(), outcome: null };
    sessions.push(s);
    handle.done.then(
      (o) => {
        s.outcome = o;
        outcomes.push(o);
      },
      (e) => {
        const o: SessionOutcome = {
          role: req.role,
          phase: req.phase,
          sessionId: req.sessionId,
          startedAt: s.startedAt,
          endedAt: deps.clock(),
          turns: 0,
          costUsd: 0,
          exitCode: null,
          result: null,
          planUsage: emptyPlanUsage(),
          breach: { kind: "exit_error", role: req.role, detail: `session crashed: ${String(e)}` },
        };
        s.outcome = o;
        outcomes.push(o);
      },
    );
    deps.log(
      `launched ${req.role}/${req.phase} (session ${req.sessionId}${req.resume ? ", resume" : ""})`,
    );
    return null;
  };

  const stopAll = async (reason: Breach) => {
    const live = running();
    for (const s of live) s.handle.stop(reason);
    await Promise.all(live.map((s) => s.handle.done.catch(() => undefined)));
    // let the .then bookkeeping run
    await Promise.resolve();
  };

  const find = (role: Role, phase: Phase) =>
    sessions.find((s) => s.req.role === role && s.req.phase === phase);

  return { outcomes, sessions, running, start, stopAll, find };
}
