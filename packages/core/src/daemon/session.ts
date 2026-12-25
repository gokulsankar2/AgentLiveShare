import { readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { nextTimeChange, statusFrom, toRepoRelative } from "../distill/card.js";
import {
  emptyFacts,
  reduceFacts,
  reduceSubagentEvent,
  type SessionFacts,
} from "../distill/facts.js";
import { distillFacts } from "../distill/pipeline.js";
import {
  buildTier2Input,
  type Tier2Output,
  Tier2Scheduler,
  type Tier2Summarizer,
} from "../distill/tier2.js";
import { relativeInside } from "../paths.js";
import type { RedactConfig } from "../redact/redact.js";
import { createScrubber, isNeverSyncPath } from "../redact/redact.js";
import { AgentCard, type Landed } from "../schema.js";

/** The redaction config to use right now, or why nothing may be pushed (an invalid team config). */
export type RedactDecision =
  | { ok: true; config: RedactConfig | undefined }
  | { ok: false; reason: string };

import { Publisher, type Rendered, type Significance } from "../sync/publisher.js";
import type { SyncTransport } from "../sync/transport.js";
import { ClaudeCodeAdapter, parseTranscriptLines } from "../transcript/claude-code.js";
import type { AgentEvent } from "../transcript/events.js";
import { initialTailState, readNewLines, type TailState } from "../transcript/tailer.js";
import type { RemotePush } from "./checkout.js";
import { emptyOverlay, type Overlay, pruneOverlay } from "./outbox.js";

// One tracked Claude Code session: transcript tail → adapter → Tier-1 facts
// → Publisher. docs/ARCHITECTURE.md §1.1 (the daemon's per-session pipeline).
//
// On daemon start every transcript is read from byte 0. Rebuilding the facts
// (and the adapter's tool-id map) from the whole file is cheap and exact,
// where resuming from a saved offset would start from empty facts.

const SESSION_FILE = /^([0-9a-f]{8})[0-9a-f-]*\.jsonl$/i;
const SUBAGENT_FILE = /^agent-[A-Za-z0-9_-]{1,64}\.jsonl$/;
/** How often to look for new subagent transcripts of a session. */
export const SUBAGENT_SCAN_MS = 5_000;
/** Clock slack between a transcript's timestamps and git's whole-second reflog. */
export const PUSH_CLOCK_SLACK_MS = 2_000;
/** A landed head is cut to this: unambiguous, and nothing like a secret to the egress gate. */
const LANDED_SHA_CHARS = 12;

/** A Bash result or turn end older than this is a replay: it asks for no extra checkout read. */
export const CHECKOUT_EVENT_FRESH_MS = 5_000;
/**
 * How long a finished card waits for the checkout read made at its turn end.
 * An answer later than this may include the user's own commit: not credited.
 */
export const CHECKOUT_FINAL_WAIT_MS = 2_000;

/** An extra checkout read asked for by the transcript. */
export interface CheckoutRequest {
  at: number;
  /** The hold in force when the read started: only that read releases it. */
  holdUntil: number;
}

/** One subagent transcript of a session, tailed on its own. */
interface SubagentTail {
  tail: TailState;
  adapter: ClaudeCodeAdapter;
  cwd: string | undefined;
}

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
  return relativeInside(repoRoot, cwd) !== undefined;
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
  /** Lowest seq the first push may carry (see PublisherDeps.seqFloor). */
  seqFloor?: () => number;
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
  get checkout(): Checkout | undefined {
    return this.checkoutValue;
  }
  set checkout(c: Checkout | undefined) {
    if (c?.root !== this.checkoutValue?.root || c?.head !== this.checkoutValue?.head)
      this.publisher.invalidate();
    this.checkoutValue = c;
  }
  private checkoutValue: Checkout | undefined;
  /** A checkout resolution still running (git can hang: never awaited by a tick). */
  checkoutPending: Promise<void> | undefined;
  /** When `checkout` was last resolved (local clock). */
  checkoutAt = Number.NEGATIVE_INFINITY;
  /** The agent's own commit: what a finished card keeps. */
  private workingHead: string | undefined;
  /** When an extra checkout read was last asked for, until one starts. */
  private checkoutWantedAt: number | undefined;
  private holdUntil = Number.NEGATIVE_INFINITY;
  readonly publisher: Publisher;
  private tail: TailState = initialTailState();
  /** Completed `git push` calls git hasn't been asked about yet. */
  private pushWindows: { from: number; to: number }[] = [];
  private readonly recordedPushes = new Set<string>();
  private landed: Landed | undefined;
  private pushPending: Promise<void> | undefined;
  private adapter = new ClaudeCodeAdapter();
  private facts: SessionFacts = emptyFacts();
  private sessionId: string;
  /** Last time the transcript grew (local clock). */
  lastGrowthAt: number;
  /** Claims and notes added through als-mcp (the outbox). */
  get overlay(): Overlay {
    return this.overlayValue;
  }
  set overlay(o: Overlay) {
    this.overlayValue = o;
    this.publisher.invalidate();
  }
  private overlayValue: Overlay = emptyOverlay();
  /** The last successful Tier-2 result: kept across failures so one timeout doesn't flip the card. */
  private tier2Result: Tier2Output | undefined;
  private readonly tier2Scheduler = new Tier2Scheduler();
  private tier2InFlight: Promise<void> | undefined;
  /** `<dir>/<sessionId>/subagents/agent-*.jsonl`, by path. */
  private readonly subagents = new Map<string, SubagentTail>();
  private subagentScanAt = Number.NEGATIVE_INFINITY;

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
      ...(opts.seqFloor ? { seqFloor: opts.seqFloor } : {}),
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
      this.publisher.invalidate();
      // The subagents' edits went with the facts: read their files again too.
      this.subagents.clear();
      this.subagentScanAt = Number.NEGATIVE_INFINITY;
    }
    let events: AgentEvent[] = [];
    if (read.lines.length) {
      this.lastGrowthAt = this.opts.clock();
      this.publisher.invalidate();
      events = parseTranscriptLines(read.lines, this.adapter).events;
      for (const e of events) {
        this.facts = reduceFacts(this.facts, e);
        const level = significanceOf(e);
        if (level) this.publisher.mark(level);
        this.wantCheckout(e);
        if (e.kind === "git_push") {
          const from = Date.parse(e.startedAt) - PUSH_CLOCK_SLACK_MS;
          const to = Date.parse(e.ts) + PUSH_CLOCK_SLACK_MS;
          if (from <= to) this.pushWindows.push({ from, to });
        }
      }
    }
    await this.updateSubagents();
    // Also run with no new lines: an earlier call may have been held back
    // (team config not known yet). The scheduler decides if one is due.
    this.maybeRunTier2();
    return events;
  }

  /**
   * `git commit` and `git merge` happen in Bash calls, and the turn's end is
   * the last chance to see what the agent committed: either asks for a fresh
   * checkout read, ahead of the periodic one.
   */
  private wantCheckout(e: AgentEvent): void {
    const bash = (e.kind === "tool_result" || e.kind === "tool_error") && e.tool === "Bash";
    if (!bash && e.kind !== "turn_end") return;
    const now = this.opts.clock();
    if (!(now - Date.parse(e.ts) <= CHECKOUT_EVENT_FRESH_MS)) return;
    this.checkoutWantedAt = now;
    if (e.kind === "turn_end") this.holdUntil = now + CHECKOUT_FINAL_WAIT_MS;
  }

  /** The extra read that is owed, if any; the caller starts it now. */
  takeCheckoutRequest(): CheckoutRequest | undefined {
    const at = this.checkoutWantedAt;
    if (at === undefined) return undefined;
    this.checkoutWantedAt = undefined;
    return { at, holdUntil: this.holdUntil };
  }

  /**
   * The answer to an extra read (undefined: git failed, so what is known
   * stays). In time, its HEAD is the agent's, even if the turn has ended.
   */
  applyRequestedCheckout(c: Checkout | undefined, request: CheckoutRequest): void {
    if (request.holdUntil === this.holdUntil) this.holdUntil = Number.NEGATIVE_INFINITY;
    if (!c?.head) return;
    this.checkout = c;
    if (this.opts.clock() - request.at > CHECKOUT_FINAL_WAIT_MS) return;
    if (this.workingHead === c.head) return;
    this.workingHead = c.head;
    this.publisher.invalidate();
  }

  /** The turn just ended and its checkout read is still out: don't publish yet. */
  get awaitingFinalHead(): boolean {
    return this.opts.clock() < this.holdUntil;
  }

  /**
   * Ask git what the completed `git push` calls pushed, in the background (a
   * hung git must not stall a tick). The newest push made during one of those
   * calls becomes `git.landed`; a rejected push left no entry, so nothing is
   * recorded. The upper bound keeps a later push (the user's own, or one seen
   * while re-reading an old transcript) from being credited to this agent.
   */
  detectPushes(read: (cwd: string) => Promise<RemotePush[]>): void {
    const cwd = this.facts.cwd;
    if (this.pushPending || !this.pushWindows.length || !cwd) return;
    const windows = this.pushWindows.splice(0);
    const id = (p: RemotePush) => `${p.branch} ${p.head} ${p.at}`;
    this.pushPending = read(cwd)
      .then(
        (pushes) => {
          let newest: RemotePush | undefined;
          for (const p of pushes) {
            // A name too long for the card would have to be cut, and name no ref.
            if (p.branch.length > 100 || this.recordedPushes.has(id(p))) continue;
            if (!windows.some((w) => p.at >= w.from && p.at <= w.to)) continue;
            if (!newest || p.at > newest.at) newest = p;
          }
          if (!newest || (this.landed && newest.at < Date.parse(this.landed.at))) return;
          this.recordedPushes.add(id(newest));
          this.landed = {
            branch: newest.branch,
            head: newest.head.slice(0, LANDED_SHA_CHARS),
            at: new Date(newest.at).toISOString(),
          };
          this.publisher.markLanded(this.landed.head);
        },
        () => {}, // git failed: nothing is recorded
      )
      .finally(() => {
        this.pushPending = undefined;
      });
  }

  /** Resolves when the running push detection (if any) has settled. */
  async pushesSettled(): Promise<void> {
    await this.pushPending;
  }

  /**
   * Tail this session's subagent transcripts. Claude Code writes each
   * subagent (Task/Agent tool) to its own file next to the session's; only
   * its file edits count for this session's card.
   */
  private async updateSubagents(): Promise<void> {
    const dir = join(dirname(this.opts.file), this.sessionId, "subagents");
    const now = this.opts.clock();
    if (now - this.subagentScanAt >= SUBAGENT_SCAN_MS) {
      this.subagentScanAt = now;
      let names: string[] = [];
      try {
        names = await readdir(dir);
      } catch {
        // no subagents (yet)
      }
      for (const name of names)
        if (SUBAGENT_FILE.test(name) && !this.subagents.has(join(dir, name)))
          this.subagents.set(join(dir, name), {
            tail: initialTailState(),
            adapter: new ClaudeCodeAdapter(),
            cwd: undefined,
          });
    }
    for (const [file, sub] of this.subagents) {
      let read: Awaited<ReturnType<typeof readNewLines>>;
      try {
        read = await readNewLines(file, sub.tail);
      } catch {
        continue; // vanished or unreadable: try again next time
      }
      sub.tail = read.state;
      if (!read.lines.length) continue;
      this.lastGrowthAt = this.opts.clock();
      this.publisher.invalidate();
      for (const e of parseTranscriptLines(read.lines, sub.adapter).events) {
        if (e.kind === "session_meta" && e.cwd) sub.cwd = e.cwd;
        this.wantCheckout(e); // a subagent commits too (its turn_end is never emitted)
        if (e.kind !== "file_edit") continue;
        this.facts = reduceSubagentEvent(this.facts, e, sub.cwd);
        this.publisher.mark("MED");
      }
    }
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
    const overlay = pruneOverlay(this.overlay, now.getTime());
    const out = distillFacts(facts, {
      login: this.opts.login,
      head,
      ...(this.landed ? { landed: this.landed } : {}),
      repoRoot: this.root,
      now,
      seq,
      ...(redact.config ? { redact: redact.config } : {}),
      ...overlay,
      ...(this.tier2Result ? { tier2: this.tier2Result } : {}),
    });
    if (!out.ok) return out;
    const stableUntil = nextTimeChange(this.facts, overlay.claims, now.getTime());
    return {
      ok: true,
      card: out.card,
      json: out.json,
      stableUntil: stableUntil ?? Number.POSITIVE_INFINITY,
    };
  }
}
