import { isEchoTool } from "../transcript/claude-code.js";
import type { AgentEvent, TaskItem } from "../transcript/events.js";
import { cleanPrompt, contentWords, isNewTopic, isSubstantive, pastedText } from "./text.js";

// Tier-1 reducer — docs/ARCHITECTURE.md §2.2. Folds AgentEvents into
// SessionFacts. Pure and incremental: the daemon can keep one SessionFacts per
// session and feed it new events as the tailer produces them.

export interface FileEdit {
  /** Path exactly as the tool received it (absolute or cwd-relative). */
  path: string;
  /** cwd at the time of the edit, for resolving relative paths. */
  cwd: string | undefined;
  ts: string;
}

export interface SessionFacts {
  sessionId: string | undefined;
  cwd: string | undefined;
  gitBranch: string | undefined;
  /** Full cleaned text of the prompt chosen as intent (redact before truncating). */
  intentPrompt: string | undefined;
  /** Content words of the current topic, for new-topic detection. */
  topicWords: string[];
  /** Last 3 cleaned main-thread prompts (Tier-2 input). */
  recentPrompts: string[];
  /** Last 2 main-thread assistant replies (Tier-2 input; redacted before use). */
  recentReplies: string[];
  /**
   * This turn read teammates' cards (an als-mcp tool ran): replies until the
   * turn ends may restate a teammate's work, so they're kept out of Tier 2's
   * input (echo filter, §2.2).
   */
  echoTurn: boolean;
  /** Counters that decide when Tier 2 runs again (§2.2 trigger). */
  promptCount: number;
  editCount: number;
  todosVersion: number;
  tasks: TaskItem[];
  /** One entry per distinct path, most recent edit first. */
  edits: FileEdit[];
  /** tool_use ids with no result yet. */
  pendingTools: string[];
  /** Main-thread turn ended and no prompt has arrived since. */
  awaitingUser: boolean;
  /** Agent turns that ended (final replies), for the Tier-2 scheduler. */
  turnCount: number;
  /** Outcomes of the last 10 tool calls, for the blocker heuristic. */
  window: { tool: string; ok: boolean }[];
  lastEventAt: string | undefined;
}

export const BLOCKER_WINDOW = 10;
export const BLOCKER_MIN_ERRORS = 3;

export function emptyFacts(): SessionFacts {
  return {
    sessionId: undefined,
    cwd: undefined,
    gitBranch: undefined,
    intentPrompt: undefined,
    topicWords: [],
    recentPrompts: [],
    recentReplies: [],
    echoTurn: false,
    promptCount: 0,
    editCount: 0,
    todosVersion: 0,
    tasks: [],
    edits: [],
    pendingTools: [],
    awaitingUser: false,
    turnCount: 0,
    window: [],
    lastEventAt: undefined,
  };
}

function pathWords(path: string): string[] {
  return [...contentWords(path.replace(/\.[a-z0-9]+$/i, ""))];
}

function laterTs(a: string | undefined, b: string): string {
  if (!a) return b;
  return Date.parse(b) >= Date.parse(a) ? b : a;
}

export function reduceFacts(facts: SessionFacts, event: AgentEvent): SessionFacts {
  const f: SessionFacts = { ...facts };
  if (event.ts && !Number.isNaN(Date.parse(event.ts)))
    f.lastEventAt = laterTs(f.lastEventAt, event.ts);
  // "unknown" = a result whose tool_use we never saw (e.g. tailing resumed
  // mid-session after a restart). It can't be attributed, so it can't count.
  if ((event.kind === "tool_result" || event.kind === "tool_error") && event.tool !== "unknown") {
    const outcome = { tool: event.tool, ok: event.kind === "tool_result" };
    f.window = [...f.window, outcome].slice(-BLOCKER_WINDOW);
  }

  switch (event.kind) {
    case "session_meta":
      f.sessionId = event.sessionId;
      if (event.cwd) f.cwd = event.cwd;
      if (event.gitBranch) f.gitBranch = event.gitBranch;
      break;

    case "user_prompt": {
      // Subagent prompts are written by the parent agent, not the human.
      if (event.sidechain) break;
      let cleaned = cleanPrompt(event.text);
      // A local slash command (/cost, /context) or `!` bash-mode line is only
      // injected blocks: it doesn't start an agent turn, so a finished agent
      // stays finished. Anything the user actually typed ("ok", a paste) does.
      if (cleaned || pastedText(event.text)) f.awaitingUser = false;
      if (!isSubstantive(cleaned)) {
        // A message that's only a paste (or "ok" + a paste) asks for the paste.
        const pasted = pastedText(event.text);
        if (!isSubstantive(pasted)) break;
        cleaned = pasted;
      }
      f.recentPrompts = [...f.recentPrompts, cleaned].slice(-3);
      f.promptCount++;
      const vocab = new Set(f.topicWords);
      if (!f.intentPrompt || isNewTopic(cleaned, vocab)) {
        f.intentPrompt = cleaned;
        f.topicWords = [...contentWords(cleaned)];
      } else {
        f.topicWords = [...new Set([...f.topicWords, ...contentWords(cleaned)])];
      }
      break;
    }

    case "tool_use":
      f.pendingTools = [...f.pendingTools, event.id];
      f.awaitingUser = false;
      if (isEchoTool(event.tool)) f.echoTurn = true;
      break;

    case "tool_result":
    case "tool_error":
      f.pendingTools = f.pendingTools.filter((id) => id !== event.id);
      break;

    case "file_edit": {
      // Sidechain edits are kept: a subagent's edits are this session's edits.
      const edit: FileEdit = { path: event.path, cwd: f.cwd, ts: event.ts };
      f.edits = [edit, ...f.edits.filter((e) => e.path !== event.path)];
      f.editCount++;
      f.topicWords = [...new Set([...f.topicWords, ...pathWords(event.path)])];
      break;
    }

    case "todos":
      f.tasks = event.items;
      f.todosVersion++;
      break;

    case "assistant_text":
      if (!event.sidechain) {
        if (!f.echoTurn) f.recentReplies = [...f.recentReplies, event.text.trim()].slice(-2);
        f.awaitingUser = false; // the agent is answering: a turn is under way
      }
      break;

    case "turn_end":
      f.awaitingUser = true;
      f.turnCount++;
      f.pendingTools = [];
      f.echoTurn = false;
      break;

    case "teammate_context":
      // Replies in this turn may repeat teammates' card text: keep them out.
      f.echoTurn = true;
      break;

    case "compaction":
    case "file_read":
    case "command":
    case "git_push": // detected from git by the daemon, not a fact of the transcript
      break;
  }
  return f;
}

/**
 * Fold one event from a subagent's own transcript
 * (`<sessionId>/subagents/agent-*.jsonl`) into the parent session's facts:
 * only its file edits (resolved against the subagent's cwd) and its activity
 * time. Its prompts, replies, tool calls and plan are the subagent's, not the
 * session's (review, Nov 2026: these files were never read, so a subagent's
 * edits never reached the card).
 */
export function reduceSubagentEvent(
  facts: SessionFacts,
  event: AgentEvent,
  cwd: string | undefined,
): SessionFacts {
  if (event.kind !== "file_edit") return facts;
  const f: SessionFacts = { ...facts };
  if (event.ts && !Number.isNaN(Date.parse(event.ts)))
    f.lastEventAt = laterTs(f.lastEventAt, event.ts);
  const edit: FileEdit = { path: event.path, cwd: cwd ?? f.cwd, ts: event.ts };
  const rest = f.edits.filter((e) => e.path !== event.path);
  // Most recent first, by time: subagent files are read after the main one.
  const at = rest.findIndex((e) => Date.parse(e.ts) <= Date.parse(event.ts));
  f.edits = at < 0 ? [...rest, edit] : [...rest.slice(0, at), edit, ...rest.slice(at)];
  f.editCount++;
  f.topicWords = [...new Set([...f.topicWords, ...pathWords(event.path)])];
  return f;
}

/**
 * Fold many file changes at once: each takes the place of an older entry for
 * the same path, ordered by time, as in reduceSubagentEvent. One pass over the
 * edits, however many there are to add.
 */
export function addFileEdits(facts: SessionFacts, added: readonly FileEdit[]): SessionFacts {
  const newest = [...added].sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  const paths = new Set(newest.map((e) => e.path));
  const edits: FileEdit[] = [];
  let next = 0;
  for (const old of facts.edits) {
    if (paths.has(old.path)) continue;
    for (; next < newest.length; next++) {
      const e = newest[next] as FileEdit;
      if (Date.parse(e.ts) < Date.parse(old.ts)) break;
      edits.push(e);
    }
    edits.push(old);
  }
  edits.push(...newest.slice(next));
  return {
    ...facts,
    edits,
    editCount: facts.editCount + newest.length,
    topicWords: [...new Set([...facts.topicWords, ...newest.flatMap((e) => pathWords(e.path))])],
  };
}

export function foldEvents(events: Iterable<AgentEvent>, start = emptyFacts()): SessionFacts {
  let f = start;
  for (const e of events) f = reduceFacts(f, e);
  return f;
}

/** `Repeated <tool> failures` for every tool with ≥3 errors in the last 10 tool results. */
export function blockersFrom(facts: SessionFacts): string[] {
  const counts = new Map<string, number>();
  for (const e of facts.window) {
    if (!e.ok) counts.set(e.tool, (counts.get(e.tool) ?? 0) + 1);
  }
  return [...counts]
    .filter(([, n]) => n >= BLOCKER_MIN_ERRORS)
    .map(([tool]) => `Repeated ${tool} failures`);
}
