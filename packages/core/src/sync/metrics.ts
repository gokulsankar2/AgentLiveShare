import {
  type DeleteResult,
  RateLimitedError,
  type RateLimitInfo,
  type ReadIndexResult,
  type SyncTransport,
  type WriteResult,
} from "./transport.js";

// Rate-budget metrics — docs/ARCHITECTURE.md §2.4 ("Log these as metrics")
// and the Week-2 deliverable ("Metrics show calls/hr"). Wraps any transport
// and counts calls over a sliding one-hour window.
//
// It is also the daemon's one shared rate-limit gate: a `retry-after` that
// any caller (poller, a publisher, GC) receives holds back every caller's
// requests until it passes (review, Nov 2026: only the caller that got it
// waited, and the others kept hitting the limit).

export const METRICS_WINDOW_MS = 60 * 60_000;

export type CallKind =
  | "poll"
  | "poll304"
  | "blob"
  | "write"
  | "delete"
  /** A write that lost its compare-and-swap. */
  | "conflict"
  /** A GC delete that found the card changed (alive): not a write conflict. */
  | "deleteConflict"
  | "error"
  /** Calls held back by the shared rate-limit gate (no request made). */
  | "gated";

export type CallsPerHour = Record<CallKind, number>;

const KINDS: readonly CallKind[] = [
  "poll",
  "poll304",
  "blob",
  "write",
  "delete",
  "conflict",
  "deleteConflict",
  "error",
  "gated",
];

export class MeteredTransport implements SyncTransport {
  private readonly events: Record<CallKind, number[]> = {
    poll: [],
    poll304: [],
    blob: [],
    write: [],
    delete: [],
    conflict: [],
    deleteConflict: [],
    error: [],
    gated: [],
  };
  /** Local time until which every call is refused (a shared retry-after). */
  private blockedUntil = 0;

  constructor(
    private readonly inner: SyncTransport,
    private readonly clock: () => number = Date.now,
  ) {}

  private record(kind: CallKind): void {
    const list = this.events[kind];
    const now = this.clock();
    list.push(now);
    // Prune as we go so a long-running daemon keeps at most an hour of stamps.
    while (list.length && (list[0] as number) <= now - METRICS_WINDOW_MS) list.shift();
  }

  private async call<T>(kind: CallKind, run: () => Promise<T>): Promise<T> {
    const wait = this.blockedUntil - this.clock();
    if (wait > 0) {
      this.record("gated");
      throw new RateLimitedError(wait);
    }
    this.record(kind);
    try {
      return await run();
    } catch (err) {
      this.record("error");
      if (err instanceof RateLimitedError)
        this.blockedUntil = Math.max(this.blockedUntil, this.clock() + err.retryAfterMs);
      throw err;
    }
  }

  async readIndex(etag?: string): Promise<ReadIndexResult> {
    const r = await this.call("poll", () => this.inner.readIndex(etag));
    if (r.notModified) this.record("poll304");
    return r;
  }

  readBlob(blobSha: string): Promise<string> {
    return this.call("blob", () => this.inner.readBlob(blobSha));
  }

  async writeFile(path: string, content: string, expectedBlobSha?: string): Promise<WriteResult> {
    const r = await this.call("write", () => this.inner.writeFile(path, content, expectedBlobSha));
    if ("conflict" in r) this.record("conflict");
    return r;
  }

  /** Present only when the wrapped transport can delete. */
  get deleteFile(): ((path: string, expectedBlobSha: string) => Promise<DeleteResult>) | undefined {
    const del = this.inner.deleteFile?.bind(this.inner);
    if (!del) return undefined;
    return async (path, sha) => {
      const r = await this.call("delete", () => del(path, sha));
      if ("conflict" in r) this.record("deleteConflict");
      return r;
    };
  }

  rateLimit(): RateLimitInfo {
    return this.inner.rateLimit();
  }

  /**
   * Calls in the last hour. `poll` includes the `poll304`s; only
   * `poll - poll304 + blob + write` count against GitHub's primary limit.
   */
  perHour(): CallsPerHour {
    const since = this.clock() - METRICS_WINDOW_MS;
    const out = {} as CallsPerHour;
    for (const k of KINDS) out[k] = this.events[k].filter((t) => t > since).length;
    return out;
  }
}
