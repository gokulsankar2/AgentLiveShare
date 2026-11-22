import { createHash } from "node:crypto";
import {
  type DeleteResult,
  gitBlobSha,
  type IndexEntry,
  PushForbiddenError,
  type RateLimitInfo,
  type ReadIndexResult,
  type SyncTransport,
  TransportUnavailableError,
  type WriteResult,
} from "./transport.js";

// In-memory sync branch plus a per-client transport with fault injection —
// the test double from docs/ARCHITECTURE.md §2.4 / §5. Deterministic: all
// randomness comes from the injected `random`.

interface Snapshot {
  headSha: string;
  files: ReadonlyMap<string, string>; // path → blobSha
}

/** The shared `agent-sync` branch: what GitHub would hold. */
export class MemoryRemote {
  private readonly blobs = new Map<string, string>();
  private readonly history: Snapshot[] = [{ headSha: commitSha(0), files: new Map() }];
  /** Every successful write, in commit order (for assertions). */
  readonly writes: { path: string; blobSha: string }[] = [];

  constructor(readonly now: () => number = () => 0) {}

  get head(): Snapshot {
    return this.history[this.history.length - 1] as Snapshot;
  }

  /** The snapshot `back` commits before head (clamped to the first one). */
  snapshot(back = 0): Snapshot {
    const i = Math.max(0, this.history.length - 1 - back);
    return this.history[i] as Snapshot;
  }

  blob(sha: string): string | undefined {
    return this.blobs.get(sha);
  }

  /** Current content of `path`, or undefined. */
  read(path: string): string | undefined {
    const sha = this.head.files.get(path);
    return sha === undefined ? undefined : this.blobs.get(sha);
  }

  /** CAS write against head. Returns the new blob sha, or undefined on a sha mismatch. */
  commit(path: string, content: string, expectedBlobSha?: string): string | undefined {
    const current = this.head.files.get(path);
    if (current !== expectedBlobSha) return undefined;
    const blobSha = gitBlobSha(content);
    this.blobs.set(blobSha, content);
    const files = new Map(this.head.files);
    files.set(path, blobSha);
    this.history.push({ headSha: commitSha(this.history.length), files });
    this.writes.push({ path, blobSha });
    return blobSha;
  }

  /** CAS delete. Returns false on a sha mismatch; a missing file counts as deleted. */
  removeIf(path: string, expectedBlobSha: string): boolean {
    const current = this.head.files.get(path);
    if (current === undefined) return true;
    if (current !== expectedBlobSha) return false;
    this.remove(path);
    return true;
  }

  /** Delete a file (GC), outside any client. */
  remove(path: string): void {
    if (!this.head.files.has(path)) return;
    const files = new Map(this.head.files);
    files.delete(path);
    this.history.push({ headSha: commitSha(this.history.length), files });
  }
}

function commitSha(n: number): string {
  return createHash("sha1").update(`commit ${n}`).digest("hex");
}

export interface MemoryFaults {
  /** Chance a readIndex returns an older snapshot (stale CDN/API read). */
  staleReadRate?: number;
  /** How many commits back a stale read may go. */
  maxStaleness?: number;
  /** Chance a write is refused with a conflict even though the sha matched (branch-head race, §4 #8). */
  spuriousConflictRate?: number;
  /** Chance any call fails before reaching the remote (offline). */
  unavailableRate?: number;
  /** Chance a write is applied but its response is lost (the client sees an error). */
  lostResponseRate?: number;
  /** The token can't push: every write throws PushForbiddenError. */
  readOnly?: boolean;
  /**
   * Awaited before every call reaches the remote. Simulations pass a random
   * number of microtask yields so concurrent calls genuinely interleave.
   */
  delay?: () => Promise<void>;
}

export interface CallCounts {
  readIndex: number;
  notModified: number;
  readBlob: number;
  writeFile: number;
  deleteFile: number;
}

export class MemoryTransport implements SyncTransport {
  readonly calls: CallCounts = {
    readIndex: 0,
    notModified: 0,
    readBlob: 0,
    writeFile: 0,
    deleteFile: 0,
  };
  faults: MemoryFaults;

  constructor(
    private readonly remote: MemoryRemote,
    faults: MemoryFaults = {},
    private readonly random: () => number = Math.random,
  ) {
    this.faults = faults;
  }

  private chance(rate: number | undefined): boolean {
    return rate !== undefined && rate > 0 && this.random() < rate;
  }

  private async arrive(): Promise<void> {
    if (this.faults.delay) await this.faults.delay();
  }

  private maybeOffline(): void {
    if (this.chance(this.faults.unavailableRate)) throw new TransportUnavailableError("offline");
  }

  async readIndex(etag?: string): Promise<ReadIndexResult> {
    this.calls.readIndex++;
    await this.arrive();
    this.maybeOffline();
    const back = this.chance(this.faults.staleReadRate)
      ? 1 + Math.floor(this.random() * (this.faults.maxStaleness ?? 3))
      : 0;
    const snap = this.remote.snapshot(back);
    const serverDate = this.remote.now();
    const tag = `W/"${snap.headSha}"`;
    if (etag === tag) {
      this.calls.notModified++;
      return { notModified: true, serverDate };
    }
    const files: IndexEntry[] = [...snap.files].map(([path, blobSha]) => ({ path, blobSha }));
    return { etag: tag, headSha: snap.headSha, files, serverDate };
  }

  async readBlob(blobSha: string): Promise<string> {
    this.calls.readBlob++;
    await this.arrive();
    this.maybeOffline();
    const content = this.remote.blob(blobSha);
    if (content === undefined) throw new TransportUnavailableError("blob not found");
    return content;
  }

  async writeFile(path: string, content: string, expectedBlobSha?: string): Promise<WriteResult> {
    this.calls.writeFile++;
    await this.arrive();
    if (this.faults.readOnly) throw new PushForbiddenError("read-only token");
    this.maybeOffline();
    if (this.chance(this.faults.spuriousConflictRate)) return { conflict: true };
    const blobSha = this.remote.commit(path, content, expectedBlobSha);
    if (blobSha === undefined) return { conflict: true };
    if (this.chance(this.faults.lostResponseRate)) {
      throw new TransportUnavailableError("response lost");
    }
    return { blobSha };
  }

  async deleteFile(path: string, expectedBlobSha: string): Promise<DeleteResult> {
    this.calls.deleteFile++;
    await this.arrive();
    if (this.faults.readOnly) throw new PushForbiddenError("read-only token");
    this.maybeOffline();
    return this.remote.removeIf(path, expectedBlobSha) ? { deleted: true } : { conflict: true };
  }

  rateLimit(): RateLimitInfo {
    return { remaining: 5000, limit: 5000, resetAt: this.remote.now() + 3_600_000 };
  }
}

/** Small seeded PRNG (mulberry32) so simulations are reproducible. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
