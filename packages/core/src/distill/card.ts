import { relativeInside, resolvePath } from "../paths.js";
import {
  type AgentCard,
  type AgentStatus,
  type Claim,
  type Landed,
  MAX_LANDED_BEFORE,
  type Note,
  SCHEMA_VERSION,
} from "../schema.js";
import { blockersFrom, type SessionFacts } from "./facts.js";
import { firstSentence, leadSentences, truncate } from "./text.js";
import type { Tier2Output } from "./tier2.js";

// Tier-1 card builder — docs/ARCHITECTURE.md §1.4, §2.2.

export const ENGINE_VERSION = "0.1.0";
export const IN_PROGRESS_MS = 5 * 60_000;
export const IDLE_MS = 5 * 60_000;
export const ENDED_MS = 30 * 60_000;
const MAX_FILES = 15;
const MAX_TASKS = 8;

export interface CardContext {
  login: string;
  /** Short or full HEAD sha (git rev-parse, run by the caller). */
  head: string;
  /** The last push this agent made, as git recorded it. */
  landed?: Landed;
  /** The last push to each other branch, newest first; only with `landed`. */
  landedBefore?: readonly Landed[];
  /** Absolute repo root; edits outside it are dropped. Defaults to the transcript cwd. */
  repoRoot?: string;
  /** Injected clock. */
  now: Date;
  seq?: number;
  /**
   * Applied to every free-text value *before* it is truncated, so a secret is
   * never cut in half (and left unrecognizable) by a length cap.
   */
  scrub?: (text: string) => string;
  /** Repo-relative paths for which this returns false are left out entirely (neverSyncPaths). */
  keepPath?: (repoRelative: string) => boolean;
  /** Claims made through als-mcp (claim_paths). Expired ones are left out. */
  claims?: readonly Claim[];
  /** Notes posted through als-mcp (post_note); the newest 3 are kept. */
  notes?: readonly Note[];
  /**
   * The latest Tier-2 (Haiku) rewrite of intent/summary/decisions/blockers.
   * Untrusted model output: scrubbed and length-capped like everything else.
   */
  tier2?: Tier2Output;
}

/** Marker entry appended when a file list is truncated: `+N more`. */
export const MORE_MARKER = /^\+(\d+) more$/;

/**
 * Cap a list at `maxEntries` entries *including* a trailing `+N more` marker.
 * An existing marker is merged, so repeated truncation keeps an exact count.
 */
export function truncateWithMarker(list: readonly string[], maxEntries: number): string[] {
  if (list.length <= maxEntries) return [...list];
  let items = [...list];
  let hidden = 0;
  const m = MORE_MARKER.exec(items[items.length - 1] ?? "");
  if (m) {
    hidden = Number(m[1]);
    items = items.slice(0, -1);
  }
  const keep = Math.max(0, maxEntries - 1);
  return [...items.slice(0, keep), `+${hidden + items.length - keep} more`];
}

/**
 * Repo-relative path with "/" separators (the same on every OS), or undefined
 * when the path is outside the repo. `path` is as the tool received it.
 */
export function toRepoRelative(
  path: string,
  repoRoot: string,
  cwd: string | undefined,
): string | undefined {
  return relativeInside(repoRoot, resolvePath(cwd ?? repoRoot, path)) || undefined;
}

export function statusFrom(facts: SessionFacts, now: Date): AgentStatus {
  const last = facts.lastEventAt ? Date.parse(facts.lastEventAt) : Number.NaN;
  const age = Number.isNaN(last) ? Number.POSITIVE_INFINITY : now.getTime() - last;
  if (age >= ENDED_MS) return "ended";
  // A long build/test run writes nothing while its tool call is pending: still active.
  if (facts.pendingTools.length > 0) return "active";
  if (age >= IDLE_MS) return "idle";
  if (facts.awaitingUser) return "waiting_on_user";
  return "active";
}

/**
 * The next time the card would change with no new input: a status boundary
 * (idle, ended), a file leaving `inProgress`, or a claim expiring. Undefined
 * when nothing time-based is pending. Lets the daemon skip re-rendering a
 * session nobody touched (review, Nov 2026: every session ever tracked was
 * fully rendered every second).
 */
export function nextTimeChange(
  facts: SessionFacts,
  claims: readonly Pick<Claim, "until">[],
  now: number,
): number | undefined {
  let next = Number.POSITIVE_INFINITY;
  const consider = (t: number) => {
    if (t > now && t < next) next = t;
  };
  const last = facts.lastEventAt ? Date.parse(facts.lastEventAt) : Number.NaN;
  if (!Number.isNaN(last)) {
    consider(last + IDLE_MS);
    consider(last + ENDED_MS);
  }
  for (const e of facts.edits) consider(Date.parse(e.ts) + IN_PROGRESS_MS);
  for (const c of claims) consider(Date.parse(c.until));
  return Number.isFinite(next) ? next : undefined;
}

/**
 * At most `max` tasks, dropping the oldest *done* ones first: a teammate needs
 * the pending and in-progress work, which usually sits at the end of a plan.
 */
export function selectTasks<T extends { state: string }>(tasks: readonly T[], max: number): T[] {
  let dropDone = tasks.length - max;
  const kept = tasks.filter((t) => {
    if (dropDone > 0 && t.state === "done") {
      dropDone--;
      return false;
    }
    return true;
  });
  return kept.slice(0, max);
}

/**
 * Counts come from the full plan, not the (capped) list on the card; when
 * the list is shorter, say so, or "6/9 done" next to 8 tasks reads as a bug.
 */
function summaryFrom(
  tasks: readonly { state: string }[],
  listed: number,
  modifiedCount: number,
): string {
  const parts: string[] = [];
  if (tasks.length) {
    const done = tasks.filter((t) => t.state === "done").length;
    const shown = listed < tasks.length ? ` (${listed} listed)` : "";
    parts.push(`${done}/${tasks.length} tasks done${shown}`);
  }
  if (modifiedCount) parts.push(`${modifiedCount} file${modifiedCount === 1 ? "" : "s"} modified`);
  return parts.length ? `${parts.join(", ")}.` : "";
}

export function buildTier1Card(facts: SessionFacts, ctx: CardContext): AgentCard {
  const scrub = ctx.scrub ?? ((s: string) => s);
  /**
   * Redact at full length, cut to the cap, and redact the cut text again: the
   * cut can remove the context that made a value look benign to pass 1 (a
   * path's extension, the rest of an identifier), and the egress gate would
   * then block the card on every render instead of the fragment being redacted.
   */
  const cap = (text: string, max: number): string => {
    const once = truncate(scrub(text), max);
    const again = scrub(once);
    return again === once ? once : truncate(again, max);
  };
  const sessionId = (facts.sessionId ?? "").toLowerCase();
  const sid8 = /^[0-9a-f]{8}/.test(sessionId) ? sessionId.slice(0, 8) : "00000000";
  const repoRoot = ctx.repoRoot ?? facts.cwd;

  const status = statusFrom(facts, ctx.now);
  // "In progress" means the agent is still at it: once its turn has ended (or
  // it went idle) nothing is being edited, even if the last edit was 2 min ago.
  const working = status === "active";
  const changed: string[] = [];
  const recent = new Set<string>();
  if (repoRoot) {
    // Edits are deduped on the raw tool path; "/repo/a.ts" and "a.ts" are the
    // same file once resolved. Most recent first, so the first one wins.
    const seen = new Set<string>();
    for (const e of facts.edits) {
      const rel = toRepoRelative(e.path, repoRoot, e.cwd);
      if (!rel || seen.has(rel)) continue;
      seen.add(rel);
      if (ctx.keepPath && !ctx.keepPath(rel)) continue;
      const path = scrub(rel);
      if (path.length > 200) continue;
      changed.push(path);
      if (working && ctx.now.getTime() - Date.parse(e.ts) < IN_PROGRESS_MS) recent.add(path);
    }
  }

  const tasks = selectTasks(facts.tasks, MAX_TASKS)
    .map((t) => ({ text: cap(t.text, 80), state: t.state }))
    .filter((t) => t.text.trim());

  const tier1Intent = facts.intentPrompt
    ? cap(leadSentences(scrub(facts.intentPrompt), 200), 200)
    : "";
  const t2 = ctx.tier2;
  const t2Intent = t2?.intent.trim() ? cap(firstSentence(scrub(t2.intent.trim())), 200) : "";
  const intent = t2Intent || tier1Intent;
  const capList = (items: readonly string[]) =>
    items
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => cap(s, 120))
      .filter(Boolean);
  const tier1Blockers = blockersFrom(facts).map((b) => cap(b, 120));
  const blockers = [...new Set([...tier1Blockers, ...capList(t2?.blockers ?? [])])].slice(0, 3);
  const tier1Summary = summaryFrom(facts.tasks, tasks.length, changed.length);
  // Each file is named once: in progress, or changed earlier. The marker at the
  // end of `modified` counts the files named in neither list.
  const named = truncateWithMarker(changed, MAX_FILES);
  const summary = t2?.summary.trim() ? cap(t2.summary.trim(), 400) : truncate(tier1Summary, 400);

  // The same redaction as git.branch: it leaves the machine just the same.
  const push = ({ branch, head, at }: Landed): Landed[] => {
    const name = cap(branch, 100);
    return name ? [{ branch: name, head, at }] : [];
  };
  const [landed] = ctx.landed ? push(ctx.landed) : [];
  const landedBefore = landed
    ? (ctx.landedBefore ?? []).flatMap(push).slice(0, MAX_LANDED_BEFORE)
    : [];

  return {
    v: SCHEMA_VERSION,
    agentId: `${ctx.login}--${sid8}`,
    owner: { login: ctx.login },
    tool: "claude-code",
    seq: ctx.seq ?? 0,
    updatedAt: ctx.now.toISOString(),
    status,
    git: {
      branch: cap(facts.gitBranch || "unknown", 100) || "unknown",
      head: ctx.head,
      ...(landed ? { landed } : {}),
      ...(landedBefore.length ? { landedBefore } : {}),
    },
    intent,
    summary,
    tasks,
    files: {
      modified: named.filter((f) => !recent.has(f)),
      inProgress: named.filter((f) => recent.has(f)),
    },
    // An ended session holds nothing: its leftover claims would read as live.
    claims: (status === "ended" ? [] : (ctx.claims ?? []))
      .filter((c) => Date.parse(c.until) > ctx.now.getTime())
      .slice(0, 5)
      .map((c) => ({ ...c, glob: scrub(c.glob) }))
      .filter((c) => c.glob.length <= 200),
    decisions: capList(t2?.decisions ?? []).slice(0, 3),
    blockers,
    // A note or task that scrubs down to nothing (e.g. only zero-width
    // characters) would fail the schema and block the card: drop it.
    notes: (ctx.notes ?? [])
      .slice(-3)
      .map((n) => ({ ...n, text: cap(n.text, 200) }))
      .filter((n) => n.text.trim()),
    meta: { distillTier: t2 ? 2 : 1, redactions: 0, engine: ENGINE_VERSION },
  };
}
