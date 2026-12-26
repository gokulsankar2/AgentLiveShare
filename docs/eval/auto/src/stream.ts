export interface SessionResult {
  subtype: string;
  isError: boolean;
  numTurns: number | null;
  costUsd: number;
  durationMs: number | null;
  terminalReason: string | null;
  /** `usage.output_tokens`, added up over this process's result events. Absent when none carried it. */
  outputTokens?: number;
}

export interface PlanUsage {
  firstFiveHour: number | null;
  firstSevenDay: number | null;
  lastFiveHour: number | null;
  lastSevenDay: number | null;
  fiveHourResetsAt?: string | null;
  sevenDayResetsAt?: string | null;
}

export const emptyPlanUsage = (): PlanUsage => ({
  firstFiveHour: null,
  firstSevenDay: null,
  lastFiveHour: null,
  lastSevenDay: null,
  fiveHourResetsAt: null,
  sevenDayResetsAt: null,
});

export interface StreamState {
  sessionId: string | null;
  model: string | null;
  claudeVersion: string | null;
  assistantMessageIds: string[];
  assistantTurns: number;
  apiErrors: string[];
  rateLimited: boolean;
  result: SessionResult | null;
  planUsage: PlanUsage;
  badLines: number;
}

const RATE_RE = /rate.?limit|usage.?limit|overloaded/i;
const MAX_ERRORS = 20;

export function initialStreamState(): StreamState {
  return {
    sessionId: null,
    model: null,
    claudeVersion: null,
    assistantMessageIds: [],
    assistantTurns: 0,
    apiErrors: [],
    rateLimited: false,
    result: null,
    planUsage: emptyPlanUsage(),
    badLines: 0,
  };
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const numOrNull = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;
const resetIso = (v: unknown): string | null => {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    return new Date(v < 1e12 ? v * 1000 : v).toISOString();
  }
  if (typeof v === "string" && Number.isFinite(Date.parse(v))) {
    return new Date(v).toISOString();
  }
  return null;
};

/** Pure: returns a new state. Never keeps message text or tool inputs. */
export function applyStreamLine(state: StreamState, line: string): StreamState {
  if (line.trim() === "") return state;
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    return { ...state, badLines: state.badLines + 1 };
  }
  if (!isObj(obj)) return { ...state, badLines: state.badLines + 1 };

  const next: StreamState = { ...state };
  next.sessionId = str(obj.session_id) ?? state.sessionId;

  switch (obj.type) {
    case "system": {
      if (obj.subtype === "init") {
        const m = str(obj.model);
        if (m && m !== "<synthetic>") next.model = m;
        next.claudeVersion = str(obj.claude_code_version) ?? state.claudeVersion;
      }
      break;
    }
    case "assistant": {
      const msg = isObj(obj.message) ? obj.message : {};
      const id = str(msg.id) ?? str(obj.uuid);
      if (id && !state.assistantMessageIds.includes(id)) {
        next.assistantMessageIds = [...state.assistantMessageIds, id];
        next.assistantTurns = next.assistantMessageIds.length;
      }
      const model = str(msg.model);
      if (model && model !== "<synthetic>") next.model = model;
      const err = typeof obj.error === "string" ? obj.error : null;
      if (obj.is_api_error_message === true || err) {
        const label = err ?? "api_error";
        if (state.apiErrors.length < MAX_ERRORS) next.apiErrors = [...state.apiErrors, label];
        if (RATE_RE.test(label)) next.rateLimited = true;
      }
      break;
    }
    case "rate_limit_event": {
      const info = isObj(obj.rate_limit_info) ? obj.rate_limit_info : {};
      const windows = isObj(info.unifiedWindows) ? info.unifiedWindows : {};
      const five = isObj(windows.five_hour) ? windows.five_hour : {};
      const seven = isObj(windows.seven_day) ? windows.seven_day : {};
      const f = numOrNull(five.utilization);
      const s = numOrNull(seven.utilization);
      const fiveReset = resetIso(
        five.resetsAt ?? five.resets_at ?? info.resetsAt ?? info.resets_at,
      );
      const sevenReset = resetIso(seven.resetsAt ?? seven.resets_at);
      const p = state.planUsage;
      next.planUsage = {
        firstFiveHour: p.firstFiveHour ?? f,
        firstSevenDay: p.firstSevenDay ?? s,
        lastFiveHour: f ?? p.lastFiveHour,
        lastSevenDay: s ?? p.lastSevenDay,
        fiveHourResetsAt: fiveReset ?? p.fiveHourResetsAt ?? null,
        sevenDayResetsAt: sevenReset ?? p.sevenDayResetsAt ?? null,
      };
      if ([info.status, five.status, seven.status].some((x) => x === "rejected"))
        next.rateLimited = true;
      break;
    }
    case "result": {
      const reason = str(obj.terminal_reason);
      // Unlike total_cost_usd, `usage` covers only its own turn (main loop, no subagents), so it is summed.
      const out = numOrNull(isObj(obj.usage) ? obj.usage.output_tokens : null);
      const before = state.result?.outputTokens;
      const outputTokens = out === null ? before : (before ?? 0) + out;
      next.result = {
        subtype: str(obj.subtype) ?? "unknown",
        isError: obj.is_error === true,
        numTurns: numOrNull(obj.num_turns),
        costUsd: numOrNull(obj.total_cost_usd) ?? 0,
        durationMs: numOrNull(obj.duration_ms),
        terminalReason: reason,
        ...(outputTokens === undefined ? {} : { outputTokens }),
      };
      if (reason && RATE_RE.test(reason)) next.rateLimited = true;
      break;
    }
    default:
      break;
  }
  return next;
}
