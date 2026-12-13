export interface SessionResult {
  subtype: string;
  isError: boolean;
  numTurns: number | null;
  costUsd: number;
  durationMs: number | null;
  terminalReason: string | null;
}

export interface PlanUsage {
  firstFiveHour: number | null;
  firstSevenDay: number | null;
  lastFiveHour: number | null;
  lastSevenDay: number | null;
}

export const emptyPlanUsage = (): PlanUsage => ({
  firstFiveHour: null,
  firstSevenDay: null,
  lastFiveHour: null,
  lastSevenDay: null,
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
      const p = state.planUsage;
      next.planUsage = {
        firstFiveHour: p.firstFiveHour ?? f,
        firstSevenDay: p.firstSevenDay ?? s,
        lastFiveHour: f ?? p.lastFiveHour,
        lastSevenDay: s ?? p.lastSevenDay,
      };
      if ([info.status, five.status, seven.status].some((x) => x === "rejected"))
        next.rateLimited = true;
      break;
    }
    case "result": {
      const reason = str(obj.terminal_reason);
      next.result = {
        subtype: str(obj.subtype) ?? "unknown",
        isError: obj.is_error === true,
        numTurns: numOrNull(obj.num_turns),
        costUsd: numOrNull(obj.total_cost_usd) ?? 0,
        durationMs: numOrNull(obj.duration_ms),
        terminalReason: reason,
      };
      if (reason && RATE_RE.test(reason)) next.rateLimited = true;
      break;
    }
    default:
      break;
  }
  return next;
}
