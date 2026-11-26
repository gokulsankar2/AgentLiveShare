import { basename, posix } from "node:path";
import { statusFrom, toRepoRelative } from "../distill/card.js";
import { emptyFacts, reduceFacts, type SessionFacts } from "../distill/facts.js";
import { distillFacts } from "../distill/pipeline.js";
import {
  buildTier2Input,
  type Tier2Output,
  Tier2Scheduler,
  type Tier2Summarizer,
} from "../distill/tier2.js";
import type { RedactConfig } from "../redact/redact.js";
import { createScrubber, isNeverSyncPath } from "../redact/redact.js";
import { AgentCard } from "../schema.js";

/** The redaction config to use right now, or why nothing may be pushed (an invalid team config). */
export type RedactDecision =
  | { ok: true; config: RedactConfig | undefined }
  | { ok: false; reason: string };

import { Publisher, type Rendered, type Significance } from "../sync/publisher.js";
import type { SyncTransport } from "../sync/transport.js";
import { ClaudeCodeAdapter, parseTranscriptLines } from "../transcript/claude-code.js";
import type { AgentEvent } from "../transcript/events.js";
import { initialTailState, readNewLines, type TailState } from "../transcript/tailer.js";
import { emptyOverlay, type Overlay, pruneOverlay } from "./outbox.js";

// One tracked Claude Code session: transcript tail → adapter → Tier-1 facts
// → Publisher. docs/ARCHITECTURE.md §1.1 (the daemon's per-session pipeline).
//
// On daemon start every transcript is read from byte 0. Rebuilding the facts
// (and the adapter's tool-id map) from the whole file is cheap and exact,
// where resuming from a saved offset would start from empty facts.

const SESSION_FILE = /^([0-9a-f]{8})[0-9a-f-]*\.jsonl$/i;

/** HIGH: prompt, todo change. MED: file edit. LOW: assistant text (§2.4). Status changes are the Publisher's job. */
export function significanceOf(e: AgentEvent): Significance | undefined {
  switch (e.kind) {
    case "user_prompt":
      return e.sidechain ? undefined : "HIGH";
    case "todos":
      return "HIGH";
    case "file_edit":
      return "MED";
    case "assistant_text":
      return "LOW";
    default:
      return undefined;
  }
}

/** The 8-hex agentId suffix from a `<sessionId>.jsonl` filename, or undefined if it isn't one. */
export function sid8FromFile(file: string): string | undefined {
  return SESSION_FILE.exec(basename(file))?.[1]?.toLowerCase();
}

/** `cwd` is the repo root or inside it. */
export function isInsideRepo(cwd: string, repoRoot: string): boolean {
  const rel = posix.relative(repoRoot, cwd);
  return rel === "" || (!rel.startsWith("../") && rel !== ".." && !posix.isAbsolute(rel));
}

export interface SessionOptions {
  file: string;
  login: string;
  repoRoot: string;
  transport: SyncTransport;
  /** Short HEAD sha of the repo, or undefined if git can't tell. */
  head: () => string | undefined;
  /** Asked on every render: the team config can change while the daemon runs. */
  redact?: () => RedactDecision;
  clock: () => number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Opt-in Tier-2 (Haiku) summaries; omitted means Tier 1 only. */
  tier2?: Tier2Summarizer;
  /**
   * Whether session excerpts may leave the machine right now. The daemon says
   * no until the team config (.agents/config.json) is known and valid, the
   * same rule as for pushes.
   */
  tier2Allowed?: () => boolean;
  /** Called after every Tier-2 attempt (metrics and logging). */
  onTier2?: (r: Tier2Attempt) => void;
}

export type Tier2Attempt =
  | { ok: true; agentId: string; inputTokens: number; outputTokens: number }
  | { ok: false; agentId: string; error: string };

/** The git checkout a session ran in (its worktree root and HEAD), when known. */
export interface Checkout {
  root: string;
  head: string | undefined;
}

export class SessionTracker {
  readonly agentId: string;
  /**
   * The session's own checkout (a worktree or second clone of this repo),
   * resolved from its cwd by the daemon. Paths are made relative to its root
   * and the card's head is its HEAD, not the daemon's checkout (review, Nov
   * 2026). Undefined until resolved, or when git can't tell: then the
   * daemon's repo root and head are used.
   */
  checkout: Checkout | undefined;
  /** When `checkout` was last resolved (local clock). */
  checkoutAt = Number.NEGATIVE_INFINITY;
  /** The head on the last card rendered while the agent was working. */
  private workingHead: string | undefined;
  readonly publisher: Publisher;
  private tail: TailState = initialTailState();
  private adapter = new ClaudeCodeAdapter();
  private facts: SessionFacts = emptyFacts();
  private sessionId: string;
  /** Last time the transcript grew (local clock). */
  lastGrowthAt: number;
  /** Claims and notes added through als-mcp (the outbox). */
  overlay: Overlay = emptyOverlay();
  /** The last successful Tier-2 result: kept across failures so one timeout doesn't flip the card. */
  private tier2Result: Tier2Output | undefined;
  private readonly tier2Scheduler = new Tier2Scheduler();
  private tier2InFlight: Promise<void> | undefined;

  constructor(private readonly opts: SessionOptions) {
    const sid8 = sid8FromFile(opts.file);
    if (!sid8) throw new Error("not a Claude Code session file");
    this.sessionId = basename(opts.file, ".jsonl").toLowerCase();
    this.agentId = `${opts.login}--${sid8}`;
    this.lastGrowthAt = opts.clock();
    this.publisher = new Publisher({
      transport: opts.transport,
      agentId: this.agentId,
      render: (seq, now) => this.render(seq, now),
      clock: opts.clock,
      ...(opts.random ? { random: opts.random } : {}),
      ...(opts.sleep ? { sleep: opts.sleep } : {}),
    });
  }

  get file(): string {
    return this.opts.file;
  }

  get currentFacts(): SessionFacts {
    return this.facts;
  }

  /** The session ran in this repo (any checkout of it). Unknown until a line with a cwd has been read. */
  get inRepo(): boolean | undefined {
    if (!this.facts.cwd) return undefined;
    // The resolver only returns a checkout for a cwd inside a checkout of this repo.
    if (this.checkout) return true;
    return isInsideRepo(this.facts.cwd, this.opts.repoRoot);
  }

  /** The root that card paths are relative to: the session's own checkout when known. */
  get root(): string {
    return this.checkout?.root ?? this.opts.repoRoot;
  }

  /** Read whatever the transcript gained since last time. Returns the new events. */
  async update(): Promise<AgentEvent[]> {
    const read = await readNewLines(this.opts.file, this.tail);
    this.tail = read.state;
    if (read.reset) {
      // Truncated or rewritten (§2.1): rebuild everything from the new content.
      this.adapter = new ClaudeCodeAdapter();
      this.facts = emptyFacts();
    }
    if (!read.lines.length) {
      // Also retried with no new lines: an earlier call may have been held
      // back (team config not known yet). The scheduler decides if one is due.
      this.maybeRunTier2();
      return [];
    }
    this.lastGrowthAt = this.opts.clock();
    const { events } = parseTranscriptLines(read.lines, this.adapter);
    for (const e of events) {
      this.facts = reduceFacts(this.facts, e);
      const level = significanceOf(e);
      if (level) this.publisher.mark(level);
    }
    this.maybeRunTier2();
    return events;
  }

  /**
   * Start a Tier-2 call in the background when one is due (§2.2). It never
   * blocks a tick or a push: the result lands on the next render. Skipped
   * while the redaction config is invalid (nothing may leave the machine).
   */
  private maybeRunTier2(): void {
    const tier2 = this.opts.tier2;
    if (!tier2 || this.tier2InFlight || this.inRepo !== true) return;
    if (this.opts.tier2Allowed && !this.opts.tier2Allowed()) return;
    const now = this.opts.clock();
    if (!this.tier2Scheduler.due(this.facts, now)) return;
    const redact = this.opts.redact?.() ?? { ok: true as const, config: undefined };
    if (!redact.ok) return;
    this.tier2Scheduler.markRun(this.facts, now);
    const { scrub } = createScrubber(redact.config);
    let previous: AgentCard | undefined;
    if (this.publisher.lastPushed) {
      const parsed = AgentCard.safeParse(JSON.parse(this.publisher.lastPushed));
      if (parsed.success) previous = parsed.data;
    }
    // The session's own edits, filtered and redacted exactly like files.* on the card.
    const files: string[] = [];
    for (const e of this.facts.edits) {
      const rel = toRepoRelative(e.path, this.root, e.cwd);
      if (!rel || isNeverSyncPath(rel, redact.config) || files.length >= 15) continue;
      const path = scrub(rel);
      if (!files.includes(path)) files.push(path);
    }
    const input = buildTier2Input(this.facts, previous, scrub, files);
    this.tier2InFlight = tier2
      .summarize(input)
      .then((r) => {
        this.tier2Result = r.output;
        this.publisher.mark("HIGH"); // the card changed
        this.opts.onTier2?.({
          ok: true,
          agentId: this.agentId,
          inputTokens: r.inputTokens,
          outputTokens: r.outputTokens,
        });
      })
      .catch((err: unknown) => {
        // Only the error class: messages could echo session content.
        this.opts.onTier2?.({
          ok: false,
          agentId: this.agentId,
          error: err instanceof Error ? err.name : "error",
        });
      })
      .finally(() => {
        this.tier2InFlight = undefined;
      });
  }

  /** Resolves when the in-flight Tier-2 call (if any) has settled. For tests and shutdown. */
  async tier2Settled(): Promise<void> {
    await this.tier2InFlight;
  }

  /** The gated card for this seq and time: the full Week-1 pipeline. */
  render(seq: number, now: Date): Rendered {
    // Once the agent has stopped working, keep the commit it was on: the user
    // may switch branches afterwards, and pairing the session's branch with
    // another branch's commit would mislead whoever picks the work up.
    const working = statusFrom(this.facts, now) === "active";
    const current = this.checkout?.head ?? this.opts.head();
    const head = working ? current : (this.workingHead ?? current);
    if (working && current) this.workingHead = current;
    if (!head) return { ok: false, reason: "git HEAD unknown" };
    const redact = this.opts.redact?.() ?? { ok: true as const, config: undefined };
    if (!redact.ok) return { ok: false, reason: redact.reason };
    // agentId comes from the filename (what readers see as the path); make
    // the card agree even if a line carried a different sessionId.
    const facts = { ...this.facts, sessionId: this.sessionId };
    const out = distillFacts(facts, {
      login: this.opts.login,
      head,
      repoRoot: this.root,
      now,
      seq,
      ...(redact.config ? { redact: redact.config } : {}),
      ...pruneOverlay(this.overlay, now.getTime()),
      ...(this.tier2Result ? { tier2: this.tier2Result } : {}),
    });
    return out.ok ? { ok: true, card: out.card, json: out.json } : out;
  }
}
