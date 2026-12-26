/**
 * The logic of a handoff test (docs/eval/auto/DESIGN-handoff.md): what makes a saved first half usable, the one
 * session's loop with its first-change probe, the token counts, and `result.json` (schema als-eval-handoff/1).
 * Everything here takes its clock and I/O as arguments; the git parts are in handoff-git.ts.
 */
import { isAlsTool, usageByModel } from "../../export-usage.mjs";
import type { Arm, Limits } from "./config.ts";
import { checkRun } from "./limits.ts";
import type { LaunchRequest, SessionHandle, SessionOutcome } from "./orchestrate.ts";
import {
  type DaemonStats,
  invalidReasons,
  noDaemonStats,
  type PlanUsageSummary,
  type SessionRecord,
  summarizePlanUsage,
  toSessionRecord,
} from "./result.ts";
import { createSessionPool } from "./session-pool.ts";

export const HANDOFF_SCHEMA = "als-eval-handoff/1";
export const STATE_SCHEMA = "als-eval-handoff-state/1";
/** A finished card drops out of the summary after 2 h, so an ALS run must start well before that. */
export const MAX_CARD_AGE_MS = 110 * 60_000;
export const CARD_WAIT_MS = 60_000;
export const VIEW_WAIT_MS = 60_000;
export const PROBE_MS = 1000;
/** Defaults of this runner; the command line can override them. */
export const HANDOFF_LIMIT_FLAGS = [
  "--session-timeout-min=45",
  "--run-timeout-min=60",
  "--max-turns=300",
];

export type Step = "first" | "second";

export interface Grade {
  passed: number;
  total: number;
  sha?: string;
  checks: { id: string; name: string; ok: boolean | null; detail?: string }[];
}
export type GradeHandoffFn = (o: {
  repoPath: string;
  ref: string;
  phase: "half" | "full";
  log?: (m: string) => void;
}) => Promise<Grade>;

export const graderCrash = (g: Grade | null): string | null => {
  const c = g?.checks.find((x) => x.id === "grader" && x.ok === false);
  return c ? `the grader crashed: ${c.detail ?? ""}` : null;
};
export const halfPassed = (g: Grade) =>
  g.checks.length > 0 && g.checks.every((c) => c.ok !== false);

/** The ```text block under "## first" or "## second" in handoff-prompts.md, word for word. */
export function extractHandoffPrompt(
  markdown: string,
  name: Step | "second, brief" | "first, note" | "first, plain" | "line",
): string | null {
  const block = new RegExp(
    `^## ${name}\\n+(?:[^#\`\\n][^\\n]*\\n+)?\`\`\`text\\n([\\s\\S]*?)\\n\`\`\``,
    "m",
  );
  return block.exec(markdown)?.[1] ?? null;
}

// ---- the saved first half ------------------------------------------------

/** `<workDir>/handoff.json`. */
export interface HandoffState {
  schema: typeof STATE_SCHEMA;
  runId: string;
  testRepo: string;
  branch: string;
  branchSha: string;
  agentSyncSha: string;
  baselineSha: string;
  /** Where staging started when `CLAUDE.md` had the extra line. Absent = at the baseline. */
  stagingSha?: string;
  cardAgentId: string;
  cardUpdatedAt: string;
  cardBytes: number;
  grade: Grade;
  usable: boolean;
  reason: string | null;
}

/** Why a second run can't start from this state, or null. */
export function stateProblem(
  s: HandoffState | null,
  o: { arm: Arm; testRepo: string; now: number },
): string | null {
  if (!s) return "no handoff.json: run --step first";
  if (s.schema !== STATE_SCHEMA) return `handoff.json has schema ${String(s.schema)}`;
  if (s.testRepo !== o.testRepo) return `handoff.json is for ${s.testRepo}, not ${o.testRepo}`;
  if (!s.usable) return `the first half is not usable: ${s.reason ?? "no reason recorded"}`;
  if (o.arm !== "als") return null;
  const age = o.now - Date.parse(s.cardUpdatedAt);
  if (!Number.isFinite(age)) return "handoff.json has no readable card time";
  if (age > MAX_CARD_AGE_MS)
    return `the first developer's card is ${Math.round(age / 60_000)} min old (limit ${MAX_CARD_AGE_MS / 60_000}): run --step first again`;
  return null;
}

/** Finished, and written about the branch as it was pushed. */
export function isFinishedCard(card: unknown, head: string): boolean {
  const c = card as { status?: unknown; git?: { head?: unknown } } | null;
  const h = c?.git?.head;
  return (
    ["waiting_on_user", "idle", "ended"].includes(c?.status as string) &&
    typeof h === "string" &&
    h.length >= 7 &&
    head.startsWith(h)
  );
}

/** `read` until it returns something, or null after `timeoutMs`. */
export async function waitFor<T>(
  read: () => Promise<T | null>,
  o: {
    clock(): number;
    sleep(ms: number): Promise<void>;
    timeoutMs: number;
    pollMs?: number;
  },
): Promise<T | null> {
  const until = o.clock() + o.timeoutMs;
  for (;;) {
    const v = await read();
    if (v !== null) return v;
    if (o.clock() >= until) return null;
    await o.sleep(o.pollMs ?? 2000);
  }
}

// ---- the session ---------------------------------------------------------

/** One session, watched about every second for the first change in its checkout. */
export async function runSession(
  req: LaunchRequest,
  limits: Limits,
  deps: {
    clock(): number;
    sleep(ms: number): Promise<void>;
    log(m: string): void;
    launch(req: LaunchRequest): SessionHandle;
    /** Does `git status` in the session's clone print anything? */
    changed(): Promise<boolean>;
    interrupted(): { kind: "exit_error"; detail: string } | null;
  },
): Promise<{ outcome: SessionOutcome; firstChangeAt: number | null }> {
  const pool = createSessionPool(limits, deps);
  const startedAt = deps.clock();
  const refused = pool.start(req);
  if (refused) throw new Error(refused.detail);
  const session = pool.sessions[0] as (typeof pool.sessions)[number];
  let firstChangeAt: number | null = null;
  const probe = async () => {
    // A failed probe (a lock, a half-written index) is tried again on the next pass.
    if (firstChangeAt === null && (await deps.changed().catch(() => false)))
      firstChangeAt = deps.clock();
  };
  while (session.outcome === null) {
    await probe();
    const breach = deps.interrupted() ?? checkRun(startedAt, deps.clock(), limits);
    if (breach) {
      await pool.stopAll(breach);
      break;
    }
    await deps.sleep(PROBE_MS);
  }
  await probe();
  const outcome = session.outcome as SessionOutcome | null;
  if (!outcome) throw new Error("the session did not report an outcome");
  return { outcome, firstChangeAt };
}

// ---- counting from the transcript ----------------------------------------

/** The events export-usage.mjs's parser gives for one session, subagents included. */
export interface TranscriptEvent {
  ts: string;
  type: string;
  isSidechain: boolean;
  messageId?: string;
  model?: string;
  usage?: Record<string, number>;
  tools?: string[];
}

/**
 * Output tokens and tool calls, optionally only up to a moment. One message is written as several lines, so it is
 * counted once per id (usageByModel). A message with a line before the cut counts whole.
 */
export function countSession(events: TranscriptEvent[], until = Number.POSITIVE_INFINITY) {
  const assistant = events.filter((e) => e.type === "assistant");
  const early = assistant.filter((e) => Date.parse(e.ts) <= until);
  const ids = new Set(early.map((e) => e.messageId));
  const groups = usageByModel(assistant.filter((e) => ids.has(e.messageId))) as {
    isSidechain: boolean;
    usage: { output: number };
  }[];
  const output = (side: boolean) =>
    groups.filter((g) => g.isSidechain === side).reduce((a, g) => a + g.usage.output, 0);
  return {
    mainOutputTokens: output(false),
    subagentOutputTokens: output(true),
    toolCalls: early.reduce((a, e) => a + (e.tools?.length ?? 0), 0),
  };
}

/** `mcp__als__*` calls by name: whether and how the agent used ALS. */
export function alsCalls(events: TranscriptEvent[]): Record<string, number> {
  const calls: Record<string, number> = {};
  for (const e of events)
    for (const t of e.tools ?? []) if (isAlsTool(t)) calls[t] = (calls[t] ?? 0) + 1;
  return calls;
}

export interface FirstChange {
  outputTokens: number | null;
  toolCalls: number | null;
  sec: number;
}

export function firstChange(
  events: TranscriptEvent[] | null,
  startedAt: number,
  at: number | null,
): FirstChange | null {
  if (at === null) return null;
  const c = events && countSession(events, at);
  return {
    outputTokens: c ? c.mainOutputTokens + c.subagentOutputTokens : null,
    toolCalls: c ? c.toolCalls : null,
    sec: Math.round((at - startedAt) / 1000),
  };
}

// ---- result.json ---------------------------------------------------------

/** "stale": cloned before the branch was pushed, so it shows only after a git fetch. */
export type CloneState = "stale" | "fetched";
export type PromptKind = "full" | "brief" | "note" | "plain";
/** "line": the test repo's CLAUDE.md also asks for what's left in the commit message. */
export type ClaudeMd = "baseline" | "line";

export interface HandoffResultFile {
  schema: typeof HANDOFF_SCHEMA;
  runId: string;
  step: Step;
  arm: Arm;
  /** Whether the second developer's clone had already fetched the handed-off branch. Absent = "stale". */
  clone?: CloneState;
  /**
   * "brief": the second prompt without the spec. "note": the first one, asking for a handoff note. "plain": the first one
   * without the task list and "tell me what's left". Absent = "full".
   */
  prompt?: PromptKind;
  /** Absent = "baseline". */
  claudeMd?: ClaudeMd;
  handoffRunId: string;
  testRepo: string;
  startedAt: string;
  endedAt: string;
  status: "valid" | "invalid";
  reason: string | null;
  session:
    | (SessionRecord & {
        /** From the result event: the main loop only. */
        outputTokens: number | null;
        subagentOutputTokens: number | null;
        /** The same main loop added up from the transcript; a check on the first-change count. */
        transcriptOutputTokens: number | null;
      })
    | null;
  firstChange: FirstChange | null;
  merged: boolean;
  gradedRef: string | null;
  grade: Grade | null;
  thrownAwayShare: number | null;
  als: { calls: Record<string, number>; bytes: number | null };
  cardAgeMin: number | null;
  limits: Limits;
  planUsage: PlanUsageSummary;
  daemons: DaemonStats;
  strayCards: string[];
  observedModels: string[];
  observedEfforts: string[];
}

export interface HandoffResultInput {
  runId: string;
  step: Step;
  arm: Arm;
  clone?: CloneState;
  prompt?: PromptKind;
  claudeMd?: ClaudeMd;
  handoffRunId: string;
  testRepo: string;
  limits: Limits;
  startedAt: number;
  endedAt: number;
  /** Anything outside the session that makes the run unusable. */
  problems?: string[];
  outcome?: SessionOutcome | null;
  events?: TranscriptEvent[] | null;
  firstChangeAt?: number | null;
  merged?: boolean;
  gradedRef?: string | null;
  grade?: Grade | null;
  thrownAwayShare?: number | null;
  alsBytes?: number | null;
  cardUpdatedAt?: string | null;
  daemons?: DaemonStats;
  strayCards?: string[];
  observedModels?: string[];
  observedEfforts?: string[];
}

export function buildHandoffResult(i: HandoffResultInput): HandoffResultFile {
  const o = i.outcome ?? null;
  const events = i.events ?? null;
  const counts = events && countSession(events);
  const session = o
    ? {
        ...toSessionRecord(o),
        outputTokens: o.result?.outputTokens ?? null,
        subagentOutputTokens: counts?.subagentOutputTokens ?? null,
        transcriptOutputTokens: counts?.mainOutputTokens ?? null,
      }
    : null;
  const problems = [
    ...(i.problems ?? []),
    ...(o?.breach ? [o.breach.detail] : []),
    ...invalidReasons({
      observedModels: i.observedModels ?? [],
      observedEfforts: i.observedEfforts ?? [],
      ...(i.daemons ? { daemons: i.daemons } : {}),
      ...(i.strayCards ? { strayCards: i.strayCards } : {}),
    }),
  ];
  const crash = graderCrash(i.grade ?? null);
  if (crash) problems.push(crash);
  if (!problems.length) {
    if (!session) problems.push("no session ran");
    else if (session.outputTokens === null) problems.push("the session reported no output tokens");
    else if (!events) problems.push("the session's transcript was not found");
    else if (!i.grade) problems.push("no grade");
  }
  const age = i.cardUpdatedAt && o ? (o.startedAt - Date.parse(i.cardUpdatedAt)) / 60_000 : null;
  return {
    schema: HANDOFF_SCHEMA,
    runId: i.runId,
    step: i.step,
    arm: i.arm,
    clone: i.clone ?? "stale",
    prompt: i.prompt ?? "full",
    claudeMd: i.claudeMd ?? "baseline",
    handoffRunId: i.handoffRunId,
    testRepo: i.testRepo,
    startedAt: new Date(i.startedAt).toISOString(),
    endedAt: new Date(i.endedAt).toISOString(),
    status: problems.length ? "invalid" : "valid",
    reason: problems.length ? problems.join("; ") : null,
    session,
    firstChange: o ? firstChange(events, o.startedAt, i.firstChangeAt ?? null) : null,
    merged: i.merged ?? false,
    gradedRef: i.gradedRef ?? null,
    grade: i.grade ?? null,
    thrownAwayShare: i.thrownAwayShare ?? null,
    als: { calls: events ? alsCalls(events) : {}, bytes: i.alsBytes ?? null },
    cardAgeMin: age === null ? null : Math.round(age * 10) / 10,
    limits: i.limits,
    planUsage: summarizePlanUsage(o ? [o] : []),
    daemons: i.daemons ?? noDaemonStats(),
    strayCards: i.strayCards ?? [],
    observedModels: i.observedModels ?? [],
    observedEfforts: i.observedEfforts ?? [],
  };
}
