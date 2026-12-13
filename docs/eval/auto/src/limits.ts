import type { Limits } from "./config.ts";
import type { PlanUsage, SessionResult } from "./stream.ts";

export type BreachKind =
  | "turns"
  | "session_timeout"
  | "session_budget"
  | "total_budget"
  | "run_timeout"
  | "api_error"
  | "rate_limited"
  | "plan_limit"
  | "exit_error"
  | "no_first_merge";

export interface Breach {
  kind: BreachKind;
  role?: "first" | "second";
  detail: string;
}

type Role = "first" | "second";

export function checkSessionLive(
  s: {
    role: Role;
    turns: number;
    startedAt: number;
    rateLimited: boolean;
    apiErrors: number;
    planUsage?: PlanUsage | null;
  },
  limits: Limits,
  now: number,
): Breach | null {
  if (s.turns > limits.maxTurnsPerSession) {
    return {
      kind: "turns",
      role: s.role,
      detail: `${s.role} exceeded ${limits.maxTurnsPerSession} turns (${s.turns})`,
    };
  }
  if (now - s.startedAt > limits.sessionTimeoutMs) {
    return {
      kind: "session_timeout",
      role: s.role,
      detail: `${s.role} exceeded the ${Math.round(limits.sessionTimeoutMs / 60_000)} min session timeout`,
    };
  }
  const pu = s.planUsage;
  if (pu?.lastFiveHour != null && pu.lastFiveHour > limits.maxFiveHour) {
    return {
      kind: "plan_limit",
      role: s.role,
      detail: `five-hour plan usage ${(pu.lastFiveHour * 100).toFixed(1)}% passed ${limits.maxFiveHour * 100}%`,
    };
  }
  if (pu?.lastSevenDay != null && pu.lastSevenDay > limits.maxWeekly) {
    return {
      kind: "plan_limit",
      role: s.role,
      detail: `weekly plan usage ${(pu.lastSevenDay * 100).toFixed(1)}% passed ${limits.maxWeekly * 100}%`,
    };
  }
  if (s.rateLimited)
    return { kind: "rate_limited", role: s.role, detail: `${s.role} hit a rate or usage limit` };
  if (s.apiErrors > 0)
    return { kind: "api_error", role: s.role, detail: `${s.role} saw ${s.apiErrors} API error(s)` };
  return null;
}

export function checkSessionResult(
  r: SessionResult | null,
  exitCode: number | null,
  role: Role,
  limits: Limits,
): Breach | null {
  const sub = r?.subtype ?? "";
  if (/budget/i.test(sub))
    return { kind: "session_budget", role, detail: `${role} stopped by budget (${sub})` };
  if (/max_turns/i.test(sub))
    return { kind: "turns", role, detail: `${role} stopped at max turns (${sub})` };
  if (r === null)
    return { kind: "exit_error", role, detail: `${role} produced no result (exit ${exitCode})` };
  if (exitCode !== 0)
    return { kind: "exit_error", role, detail: `${role} exited with code ${exitCode}` };
  if (r.isError) {
    return {
      kind: "exit_error",
      role,
      detail: `${role} ended with an error result (${r.subtype}${r.terminalReason ? `, ${r.terminalReason}` : ""})`,
    };
  }
  if (r.costUsd > limits.sessionBudgetUsd) {
    return {
      kind: "session_budget",
      role,
      detail: `${role} cost $${r.costUsd.toFixed(2)} > session budget $${limits.sessionBudgetUsd}`,
    };
  }
  return null;
}

/** Reserve sessionBudgetUsd for every running session plus the one about to launch. */
export function canLaunch(
  spentUsd: number,
  runningSessions: number,
  limits: Limits,
): Breach | null {
  const worst = spentUsd + (runningSessions + 1) * limits.sessionBudgetUsd;
  if (worst > limits.totalBudgetUsd) {
    return {
      kind: "total_budget",
      detail: `cannot reserve $${limits.sessionBudgetUsd}: spent $${spentUsd.toFixed(2)} + ${runningSessions} running would exceed total $${limits.totalBudgetUsd}`,
    };
  }
  return null;
}

export function checkRun(startedAt: number, now: number, limits: Limits): Breach | null {
  if (now - startedAt > limits.runTimeoutMs) {
    return {
      kind: "run_timeout",
      detail: `run exceeded ${Math.round(limits.runTimeoutMs / 60_000)} min`,
    };
  }
  return null;
}
