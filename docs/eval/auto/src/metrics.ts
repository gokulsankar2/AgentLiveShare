import type { UsageSummaryLike } from "./compare.ts";

export interface TokenBreakdown {
  input: number;
  output: number;
  cacheWrite: number;
  cacheWrite1h: number;
  cacheRead: number;
}

export interface PhaseStats {
  turns: number;
  totalTokens: number;
  tokenBreakdown: TokenBreakdown;
  alsInjections: number;
  alsBytes: number;
  alsToolCalls: number;
  toolCounts: Record<string, number>;
}

export interface ConsumerPhases {
  splitAt: string | null;
  task: PhaseStats;
  followup: PhaseStats;
}

export interface DaemonActivity {
  pushes: number;
  teammateUpdates: number;
  polls: number;
  free304s: number;
  blobs: number;
  writes: number;
  conflicts: number;
  errors: number;
  rateLimited: number;
}

export interface CardsSummary {
  totalVersions: number;
  uniqueAgents: number;
  maxTasksOnCard: number;
  cardsWithTasks: number;
  cardsWithFiles: number;
}

interface RawEvent {
  timestamp?: string;
  type?: string;
  messageId?: string;
  isSidechain?: boolean;
  isAlsInjection?: boolean;
  alsBytes?: number;
  tools?: string[];
  usage?: Partial<TokenBreakdown>;
}

interface RawExport {
  sessions?: {
    models?: string[];
    events?: RawEvent[];
  }[];
}

const emptyBreakdown = (): TokenBreakdown => ({
  input: 0,
  output: 0,
  cacheWrite: 0,
  cacheWrite1h: 0,
  cacheRead: 0,
});

const emptyPhase = (): PhaseStats => ({
  turns: 0,
  totalTokens: 0,
  tokenBreakdown: emptyBreakdown(),
  alsInjections: 0,
  alsBytes: 0,
  alsToolCalls: 0,
  toolCounts: {},
});

const isAlsTool = (name: string) => /^mcp__(?:plugin_[\w-]+_)?als(?:[-_]mcp)?__/.test(name);

/**
 * Split a role's exported usage JSON into pre-followup (`task`) and post-followup (`followup`) phases.
 * Uses `followUpSentAt` if provided, otherwise falls back to the second main-thread prompt timestamp.
 */
export function extractConsumerPhases(
  exported: RawExport,
  followUpSentAt: string | number | null | undefined,
): ConsumerPhases {
  const events = (exported.sessions ?? []).flatMap((s) => s.events ?? []);
  const prompts = events
    .filter((e) => !e.isSidechain && e.type === "prompt" && e.timestamp)
    .map((e) => Date.parse(e.timestamp as string))
    .filter(Number.isFinite)
    .sort((a, b) => a - b);

  let splitMs =
    typeof followUpSentAt === "number"
      ? followUpSentAt
      : followUpSentAt
        ? Date.parse(followUpSentAt)
        : Number.NaN;
  if (!Number.isFinite(splitMs) && prompts.length >= 2) {
    splitMs = prompts[1] as number;
  }

  const task = emptyPhase();
  const followup = emptyPhase();
  const seenMsgs = new Map<
    string,
    { phase: "task" | "followup"; ts: number; usage: TokenBreakdown }
  >();

  for (const e of events) {
    const ts = e.timestamp ? Date.parse(e.timestamp) : Number.NaN;
    const isFu = Number.isFinite(splitMs) && Number.isFinite(ts) && ts >= splitMs;
    const bucket = isFu ? followup : task;
    if (e.isAlsInjection) {
      bucket.alsInjections++;
      bucket.alsBytes += e.alsBytes ?? 0;
    }
    for (const t of e.tools ?? []) {
      bucket.toolCounts[t] = (bucket.toolCounts[t] ?? 0) + 1;
      if (isAlsTool(t)) bucket.alsToolCalls++;
    }
    if (e.type === "assistant" && e.messageId && e.usage) {
      const prev = seenMsgs.get(e.messageId);
      const u = e.usage;
      if (!prev) {
        seenMsgs.set(e.messageId, {
          phase: isFu ? "followup" : "task",
          ts: Number.isFinite(ts) ? ts : 0,
          usage: {
            input: u.input ?? 0,
            output: u.output ?? 0,
            cacheWrite: u.cacheWrite ?? 0,
            cacheWrite1h: u.cacheWrite1h ?? 0,
            cacheRead: u.cacheRead ?? 0,
          },
        });
      } else {
        prev.usage.input = Math.max(prev.usage.input, u.input ?? 0);
        prev.usage.output = Math.max(prev.usage.output, u.output ?? 0);
        prev.usage.cacheWrite = Math.max(prev.usage.cacheWrite, u.cacheWrite ?? 0);
        prev.usage.cacheWrite1h = Math.max(prev.usage.cacheWrite1h, u.cacheWrite1h ?? 0);
        prev.usage.cacheRead = Math.max(prev.usage.cacheRead, u.cacheRead ?? 0);
      }
    }
  }

  for (const m of seenMsgs.values()) {
    const bucket = m.phase === "followup" ? followup : task;
    bucket.turns++;
    bucket.tokenBreakdown.input += m.usage.input;
    bucket.tokenBreakdown.output += m.usage.output;
    bucket.tokenBreakdown.cacheWrite += m.usage.cacheWrite;
    bucket.tokenBreakdown.cacheWrite1h += m.usage.cacheWrite1h;
    bucket.tokenBreakdown.cacheRead += m.usage.cacheRead;
    bucket.totalTokens += m.usage.input + m.usage.output + m.usage.cacheWrite + m.usage.cacheRead;
  }

  return {
    splitAt: Number.isFinite(splitMs) ? new Date(splitMs).toISOString() : null,
    task,
    followup,
  };
}

/** Parse one ALS daemon log into summary counts (latest hourly rollup + event line counts). */
export function parseDaemonLogSummary(text: string): DaemonActivity {
  const out: DaemonActivity = {
    pushes: 0,
    teammateUpdates: 0,
    polls: 0,
    free304s: 0,
    blobs: 0,
    writes: 0,
    conflicts: 0,
    errors: 0,
    rateLimited: 0,
  };
  for (const line of text.split("\n")) {
    if (/\bpushed\s+\S+\s+seq\s+\d+/.test(line)) out.pushes++;
    if (/\bteammate update:/.test(line)) out.teammateUpdates++;
    const m =
      /calls in the last hour:\s*(\d+)\s+polls\s*\((\d+)\s+free 304s\),\s*(\d+)\s+blobs,\s*(\d+)\s+writes\s*\((\d+)\s+conflicts\),\s*\d+\s+deletes[^,]*,\s*(\d+)\s+errors;\s*~(\d+)\s+rate-limited/.exec(
        line,
      );
    if (m) {
      out.polls = Number(m[1]);
      out.free304s = Number(m[2]);
      out.blobs = Number(m[3]);
      out.writes = Number(m[4]);
      out.conflicts = Number(m[5]);
      out.errors = Number(m[6]);
      out.rateLimited = Number(m[7]);
    }
  }
  return out;
}

export function summarizeCards(
  cards: {
    agentId?: string;
    tasks?: Record<string, number>;
    filesModified?: number;
  }[],
): CardsSummary {
  const agents = new Set<string>();
  let maxTasks = 0;
  let withTasks = 0;
  let withFiles = 0;
  for (const c of cards) {
    if (c.agentId) agents.add(c.agentId);
    const taskCount = Object.values(c.tasks ?? {}).reduce((a, b) => a + b, 0);
    if (taskCount > 0) withTasks++;
    if (taskCount > maxTasks) maxTasks = taskCount;
    if ((c.filesModified ?? 0) > 0) withFiles++;
  }
  return {
    totalVersions: cards.length,
    uniqueAgents: agents.size,
    maxTasksOnCard: maxTasks,
    cardsWithTasks: withTasks,
    cardsWithFiles: withFiles,
  };
}

/** Convenience sum of tool counts matching a predicate. */
export function countTools(
  summary: UsageSummaryLike | undefined,
  names: readonly string[],
): number | null {
  if (!summary?.toolCounts) return null;
  let total = 0;
  for (const n of names) total += summary.toolCounts[n] ?? 0;
  return total;
}
