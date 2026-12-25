import { createHash } from "node:crypto";
import type { AgentCard, AgentStatus } from "../schema.js";
import {
  agentPath,
  PushForbiddenError,
  RateLimitedError,
  type SyncTransport,
} from "./transport.js";

// Publisher — docs/ARCHITECTURE.md §2.4 (Writes). One per local agent. It
// decides *when* to push (significance, trailing debounce, max-wait, min
// interval, heartbeat), owns `seq`, and does the compare-and-swap write.
//
// The card itself comes from `render(seq, now)`, which runs the full
// fail-closed pipeline (redact → budget → egress gate) with the final seq and
// timestamp, so the gate always scans exactly the bytes that get pushed.
// Rendering on demand also means only the latest card is ever queued while
// offline.

export type Significance = "HIGH" | "MED" | "LOW";

export const DEBOUNCE_MS = 10_000;
export const MAX_WAIT_MS = 60_000;
export const MIN_PUSH_INTERVAL_MS = 15_000;
export const HEARTBEAT_MS = 10 * 60_000;
export const MAX_CAS_RETRIES = 4;
/** At most one immediate "landed" push per agent in this long. */
export const LANDED_PUSH_INTERVAL_MS = 5_000;
export const CAS_BACKOFF_BASE_MS = 250;
/** Backoff after a failed call while offline: 5s, doubling, capped. */
export const OFFLINE_BACKOFF_BASE_MS = 5_000;
export const OFFLINE_BACKOFF_MAX_MS = 5 * 60_000;
/** Pause after giving up on a run of conflicts, before the next attempt. */
export const CONFLICT_PAUSE_MS = MIN_PUSH_INTERVAL_MS;

export type Rendered =
  | {
      ok: true;
      card: AgentCard;
      json: string;
      /**
       * Until when the card stays the same unless `invalidate()` or `mark()`
       * is called (a time-based change: status boundary, claim expiry).
       * Omitted means "re-render every tick".
       */
      stableUntil?: number;
    }
  | { ok: false; reason: string };

/** Re-render a quiet session at least this often, whatever stableUntil says. */
export const MAX_RENDER_SKIP_MS = 5 * 60_000;

export interface PublisherDeps {
  transport: SyncTransport;
  agentId: string;
  /** Build the gated card for this seq and time (the Week-1 pipeline). */
  render: (seq: number, now: Date) => Rendered;
  /**
   * Lowest seq the first push may carry, besides the remote card's: the seq
   * saved in local.json and the floor this daemon's own reader holds for the
   * agent (a GC tombstone). Asked once, at seq recovery.
   */
  seqFloor?: () => number;
  clock?: () => number;
  /** In [0, 1): jitter source. */
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export type PushReason = "first" | "landed" | "debounce" | "max_wait" | "heartbeat" | "reconcile";

export type TickResult =
  | { pushed: true; reason: PushReason; seq: number }
  | {
      pushed: false;
      /** Why nothing was pushed. "idle" = nothing due yet. */
      why:
        | "idle"
        | "read_only"
        | "backoff"
        | "blocked"
        | "conflict"
        | "unavailable"
        | "rate_limited";
      detail?: string;
    };

export interface PublisherMetrics {
  pushes: number;
  conflicts: number;
  blocked: number;
  failures: number;
}

/** Hash of everything teammates would see change: the card minus seq and updatedAt. */
export function semanticHash(card: AgentCard): string {
  return createHash("sha256")
    .update(JSON.stringify({ ...card, seq: 0, updatedAt: "" }))
    .digest("hex");
}

/** 250ms·2ⁿ with ±50% jitter. */
export function casBackoffMs(attempt: number, random: () => number): number {
  return Math.round(CAS_BACKOFF_BASE_MS * 2 ** attempt * (0.5 + random()));
}

export class Publisher {
  readonly path: string;
  readonly metrics: PublisherMetrics = { pushes: 0, conflicts: 0, blocked: 0, failures: 0 };
  private mode: "starting" | "ready" | "read_only" = "starting";
  private nextSeq = 0;
  private knownBlobSha: string | undefined;
  private lastPushedHash: string | undefined;
  private lastPushedJson: string | undefined;
  private lastPushAt: number | undefined;
  private lastHighAt: number | undefined;
  private firstMedAt: number | undefined;
  private lastStatus: AgentStatus | undefined;
  private forceReason: PushReason | undefined;
  /** A remote sha that disagreed with ours on the last poll (reconciliation). */
  private suspect: { sha: string | undefined } | undefined;
  /**
   * Our ended card was deleted from the branch (GC) and we let it go: no
   * reconciliation re-push until the card changes again (review, Nov 2026).
   */
  private retired = false;
  /** Marks that arrived while a push was in flight (they're newer than its render). */
  private pushing = false;
  private lateHighAt: number | undefined;
  private lateMedAt: number | undefined;
  /** Heads that have had their chance at an immediate push. */
  private readonly landedHeads = new Set<string>();
  private landedDue = false;
  private lateLanded = false;
  private lastLandedPushAt = Number.NEGATIVE_INFINITY;
  /** An input changed since the last render (see invalidate()). */
  private dirty = true;
  /** Time until which the last good render can be reused, if nothing else changes. */
  private renderStableUntil = Number.NEGATIVE_INFINITY;
  private retryAt = 0;
  private offlineFailures = 0;
  private busy = false;
  private readonly clock: () => number;
  private readonly random: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: PublisherDeps) {
    this.path = agentPath(deps.agentId);
    this.clock = deps.clock ?? Date.now;
    this.random = deps.random ?? Math.random;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  get readOnly(): boolean {
    return this.mode === "read_only";
  }

  /** Seq the next push will carry. */
  get seq(): number {
    return this.nextSeq;
  }

  /** Blob sha of our file as of our last successful write or refetch. */
  get blobSha(): string | undefined {
    return this.knownBlobSha;
  }

  /** Local time of our last successful push. */
  get lastPushedAt(): number | undefined {
    return this.lastPushAt;
  }

  /** Exact bytes of our last successful push (for reconciliation). */
  get lastPushed(): string | undefined {
    return this.lastPushedJson;
  }

  /** Record an event. HIGH: prompt, todo change, status change. MED: file edit. LOW: assistant text. */
  mark(level: Significance, at: number = this.clock()): void {
    this.dirty = true;
    if (level === "LOW") return; // only ever pushed along with something else
    if (this.pushing) {
      // Newer than the card being written: a successful push must not erase
      // it (review, Nov 2026: a Tier-2 result landing mid-push was lost).
      if (level === "HIGH") this.lateHighAt = at;
      this.lateMedAt ??= at;
      return;
    }
    if (level === "HIGH") this.lastHighAt = at;
    this.firstMedAt ??= at;
  }

  /**
   * The agent pushed `head` to a remote branch: teammates should hear now, so
   * the next push skips the debounce and the minimum interval (not the hash
   * check, a backoff or a rate limit). Once per head, and at most once per
   * LANDED_PUSH_INTERVAL_MS; anything beyond that is an ordinary HIGH event.
   */
  markLanded(head: string, at: number = this.clock()): void {
    this.mark("HIGH", at);
    if (this.landedHeads.has(head)) return;
    this.landedHeads.add(head);
    if (at - this.lastLandedPushAt < LANDED_PUSH_INTERVAL_MS) return;
    if (this.pushing) this.lateLanded = true;
    else this.landedDue = true;
  }

  /**
   * Something the card is built from changed without being an event (the
   * transcript grew, the checkout or team config changed): render again on
   * the next tick.
   */
  invalidate(): void {
    this.dirty = true;
  }

  /** Nothing can have changed since the last render, and nothing is due. */
  private canSkipRender(now: number): boolean {
    return (
      !this.dirty &&
      this.lastPushAt !== undefined &&
      !this.forceReason &&
      this.lastHighAt === undefined &&
      this.firstMedAt === undefined &&
      now < this.renderStableUntil &&
      now < this.lastPushAt + HEARTBEAT_MS
    );
  }

  /** Fold the marks that arrived during a push back in, after it settled. */
  private settleLateMarks(pushed: boolean): void {
    if (pushed) {
      this.lastHighAt = this.lateHighAt;
      this.firstMedAt = this.lateMedAt;
      this.landedDue = this.lateLanded;
    } else {
      this.landedDue ||= this.lateLanded;
      if (this.lateHighAt !== undefined) this.lastHighAt = this.lateHighAt;
      this.firstMedAt ??= this.lateMedAt;
    }
    this.lateHighAt = undefined;
    this.lateMedAt = undefined;
    this.lateLanded = false;
  }

  /**
   * Our remote file doesn't hold what we last pushed (lost write, compaction
   * race, someone else wrote it): re-assert our state on the next tick (§2.4).
   * Returns true while a mismatch waits for confirmation by another full read.
   */
  reconcile(remoteBlobSha: string | undefined): boolean {
    if (this.mode !== "ready" || this.lastPushAt === undefined) return false;
    if (remoteBlobSha === this.knownBlobSha) {
      this.suspect = undefined;
      return false;
    }
    // One mismatching poll may just be a stale read: act on the second in a
    // row that reports the same remote sha. Keep our own sha either way; if
    // it really is outdated, the CAS write conflicts and push() refetches it.
    if (this.suspect && this.suspect.sha === remoteBlobSha) {
      this.suspect = undefined;
      if (remoteBlobSha === undefined && this.lastStatus === "ended") {
        // Our ended card was GC'd (by us or a teammate's daemon): let it go.
        // Re-creating it would undo the GC every hour (review, Nov 2026).
        // The next push, if the session resumes, creates the file anew.
        this.knownBlobSha = undefined;
        this.retired = true;
        return false;
      }
      this.forceReason = "reconcile";
      return false;
    }
    this.suspect = { sha: remoteBlobSha };
    // Ask for another full read: on a quiet branch the next polls would all
    // be 304s, and the second read that confirms the mismatch would never come.
    return true;
  }

  /** Called on a timer (and after events). Pushes at most once. Never throws. */
  async tick(): Promise<TickResult> {
    if (this.busy) return { pushed: false, why: "idle" };
    this.busy = true;
    try {
      return await this.step();
    } finally {
      this.busy = false;
    }
  }

  private async step(): Promise<TickResult> {
    if (this.mode === "read_only") return { pushed: false, why: "read_only" };
    if (this.clock() < this.retryAt) return { pushed: false, why: "backoff" };
    if (this.mode === "starting") {
      const failed = await this.recoverSeq();
      if (failed) return failed;
    }

    const now = this.clock();
    if (this.canSkipRender(now)) return { pushed: false, why: "idle" };
    this.dirty = false;
    const out = this.deps.render(this.nextSeq, new Date(now));
    if (!out.ok) {
      this.metrics.blocked++;
      this.renderStableUntil = Number.NEGATIVE_INFINITY; // retry every tick
      return { pushed: false, why: "blocked", detail: out.reason };
    }
    this.renderStableUntil = Math.min(
      out.stableUntil ?? Number.NEGATIVE_INFINITY,
      now + MAX_RENDER_SKIP_MS,
    );
    if (this.lastStatus !== undefined && out.card.status !== this.lastStatus)
      this.mark("HIGH", now);
    this.lastStatus = out.card.status;

    const hash = semanticHash(out.card);
    if (this.retired) {
      if (hash === this.lastPushedHash) return { pushed: false, why: "idle" };
      this.retired = false; // the session came back: publish again
    }
    if (hash === this.lastPushedHash && !this.forceReason) {
      // Events that didn't change the card leave nothing pending.
      this.lastHighAt = undefined;
      this.firstMedAt = undefined;
      this.landedDue = false;
    }
    const reason = this.due(now, hash, out.card.status);
    if (!reason) return { pushed: false, why: "idle" };
    if (reason === "landed") this.lastLandedPushAt = now;
    this.pushing = true;
    let result: TickResult | undefined;
    try {
      result = await this.push(out.json, hash, now, reason);
      return result;
    } finally {
      this.pushing = false;
      this.settleLateMarks(result?.pushed === true);
    }
  }

  private due(now: number, hash: string, status: AgentStatus): PushReason | undefined {
    if (this.lastPushAt === undefined) return "first";
    if (
      this.landedDue &&
      hash !== this.lastPushedHash &&
      now - this.lastLandedPushAt >= LANDED_PUSH_INTERVAL_MS
    )
      return "landed";
    if (now - this.lastPushAt < MIN_PUSH_INTERVAL_MS) return undefined;
    if (this.forceReason) return this.forceReason;
    if (hash !== this.lastPushedHash) {
      if (this.lastHighAt !== undefined && now - this.lastHighAt >= DEBOUNCE_MS) return "debounce";
      if (this.firstMedAt !== undefined && now - this.firstMedAt >= MAX_WAIT_MS) return "max_wait";
    }
    if (status === "active" && now - this.lastPushAt >= HEARTBEAT_MS) return "heartbeat";
    return undefined;
  }

  /**
   * seq recovery (§2.4): read our own remote file before the first push and
   * continue from its seq, so lost local state or a new machine never sends a
   * seq that readers would reject as old.
   */
  private async recoverSeq(): Promise<TickResult | undefined> {
    try {
      const index = await this.deps.transport.readIndex();
      if (index.notModified) throw new Error("unexpected notModified without an etag");
      const own = index.files.find((f) => f.path === this.path);
      if (own) {
        const content = await this.deps.transport.readBlob(own.blobSha);
        this.nextSeq = Math.max(this.nextSeq, remoteSeq(content) + 1);
        this.knownBlobSha = own.blobSha;
      }
      // A GC'd card leaves no remote file, but readers keep its seq as a
      // tombstone: restarting at 0 would sit below it (review, Nov 2026).
      const floor = this.deps.seqFloor?.() ?? 0;
      if (Number.isSafeInteger(floor)) this.nextSeq = Math.max(this.nextSeq, floor);
      this.mode = "ready";
      this.offlineFailures = 0;
      return undefined;
    } catch (err) {
      return this.failed(err, false);
    }
  }

  private async push(json: string, hash: string, now: number, reason: PushReason) {
    const { transport } = this.deps;
    for (let attempt = 0; ; attempt++) {
      let result: Awaited<ReturnType<SyncTransport["writeFile"]>>;
      try {
        result = await transport.writeFile(this.path, json, this.knownBlobSha);
      } catch (err) {
        // The write may have landed even though we saw an error: never reuse its seq.
        return this.failed(err, true);
      }
      if ("blobSha" in result) {
        this.knownBlobSha = result.blobSha;
        this.lastPushedHash = hash;
        this.lastPushedJson = json;
        this.lastPushAt = now;
        const seq = this.nextSeq++;
        this.lastHighAt = undefined;
        this.firstMedAt = undefined;
        this.forceReason = undefined;
        this.suspect = undefined;
        this.offlineFailures = 0;
        this.metrics.pushes++;
        return { pushed: true as const, reason, seq };
      }

      // A conflict means the write did NOT land: a stale sha, a branch-head
      // race, or another writer (a resumed session on a second machine, an
      // old daemon). Refetch our file; if it carries a seq at or above ours,
      // re-render above it, or readers would reject our card as old (review,
      // Nov 2026: only the sha was refetched, and seq could go backwards).
      this.metrics.conflicts++;
      if (attempt >= MAX_CAS_RETRIES) {
        this.retryAt = this.clock() + CONFLICT_PAUSE_MS;
        return { pushed: false as const, why: "conflict" as const };
      }
      await this.sleep(casBackoffMs(attempt, this.random));
      try {
        const index = await transport.readIndex();
        if (!index.notModified) {
          const own = index.files.find((f) => f.path === this.path);
          if (own && own.blobSha !== this.knownBlobSha) {
            const theirs = remoteSeq(await transport.readBlob(own.blobSha));
            if (theirs >= this.nextSeq) {
              this.nextSeq = theirs + 1;
              now = this.clock();
              const out = this.deps.render(this.nextSeq, new Date(now));
              if (!out.ok) {
                this.metrics.blocked++;
                return { pushed: false as const, why: "blocked" as const, detail: out.reason };
              }
              json = out.json;
              hash = semanticHash(out.card);
            }
          }
          this.knownBlobSha = own?.blobSha;
        }
      } catch (err) {
        return this.failed(err, false);
      }
    }
  }

  private failed(err: unknown, writeMayHaveLanded: boolean): TickResult {
    this.metrics.failures++;
    if (writeMayHaveLanded) this.nextSeq++;
    if (err instanceof PushForbiddenError) {
      this.mode = "read_only";
      return { pushed: false, why: "read_only" };
    }
    if (err instanceof RateLimitedError) {
      this.retryAt = this.clock() + err.retryAfterMs;
      return { pushed: false, why: "rate_limited" };
    }
    // Offline, 5xx, or anything unexpected: back off and try again later.
    this.offlineFailures++;
    const base = Math.min(
      OFFLINE_BACKOFF_BASE_MS * 2 ** (this.offlineFailures - 1),
      OFFLINE_BACKOFF_MAX_MS,
    );
    this.retryAt = this.clock() + Math.round(base * (0.8 + 0.4 * this.random()));
    return {
      pushed: false,
      why: "unavailable",
      detail: err instanceof Error ? err.name : "error",
    };
  }
}

/** `seq` of our own remote card, read leniently: a bad file must not reset seq to 0. */
function remoteSeq(content: string): number {
  try {
    const seq = (JSON.parse(content) as { seq?: unknown }).seq;
    return typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0 ? seq : -1;
  } catch {
    return -1;
  }
}
