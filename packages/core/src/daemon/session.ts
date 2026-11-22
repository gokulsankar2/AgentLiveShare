import { basename, posix } from "node:path";
import { emptyFacts, reduceFacts, type SessionFacts } from "../distill/facts.js";
import { distillFacts } from "../distill/pipeline.js";
import type { RedactConfig } from "../redact/redact.js";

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
}

export class SessionTracker {
  readonly agentId: string;
  readonly publisher: Publisher;
  private tail: TailState = initialTailState();
  private adapter = new ClaudeCodeAdapter();
  private facts: SessionFacts = emptyFacts();
  private sessionId: string;
  /** Last time the transcript grew (local clock). */
  lastGrowthAt: number;
  /** Claims and notes added through als-mcp (the outbox). */
  overlay: Overlay = emptyOverlay();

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

  /** The session ran in this repo. Unknown until a line with a cwd has been read. */
  get inRepo(): boolean | undefined {
    if (!this.facts.cwd) return undefined;
    return isInsideRepo(this.facts.cwd, this.opts.repoRoot);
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
    if (!read.lines.length) return [];
    this.lastGrowthAt = this.opts.clock();
    const { events } = parseTranscriptLines(read.lines, this.adapter);
    for (const e of events) {
      this.facts = reduceFacts(this.facts, e);
      const level = significanceOf(e);
      if (level) this.publisher.mark(level);
    }
    return events;
  }

  /** The gated card for this seq and time: the full Week-1 pipeline. */
  render(seq: number, now: Date): Rendered {
    const head = this.opts.head();
    if (!head) return { ok: false, reason: "git HEAD unknown" };
    const redact = this.opts.redact?.() ?? { ok: true as const, config: undefined };
    if (!redact.ok) return { ok: false, reason: redact.reason };
    // agentId comes from the filename (what readers see as the path); make
    // the card agree even if a line carried a different sessionId.
    const facts = { ...this.facts, sessionId: this.sessionId };
    const out = distillFacts(facts, {
      login: this.opts.login,
      head,
      repoRoot: this.opts.repoRoot,
      now,
      seq,
      ...(redact.config ? { redact: redact.config } : {}),
      ...pruneOverlay(this.overlay, now.getTime()),
    });
    return out.ok ? { ok: true, card: out.card, json: out.json } : out;
  }
}
