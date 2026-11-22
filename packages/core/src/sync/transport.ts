import { createHash } from "node:crypto";

// Sync transport — docs/ARCHITECTURE.md §2.4. One interface, two
// implementations: GitHub (Contents/Git Data API on the orphan `agent-sync`
// branch) and an in-memory fake with fault injection for tests.

/** Directory on the sync branch holding one card per agent. */
export const SESSIONS_DIR = ".agents/sessions/";

export function agentPath(agentId: string): string {
  return `${SESSIONS_DIR}${agentId}.json`;
}

/** agentId from `.agents/sessions/<agentId>.json`, or undefined for any other path. */
export function agentIdFromPath(path: string): string | undefined {
  if (!path.startsWith(SESSIONS_DIR) || !path.endsWith(".json")) return undefined;
  const id = path.slice(SESSIONS_DIR.length, -".json".length);
  return id && !id.includes("/") ? id : undefined;
}

export interface IndexEntry {
  path: string;
  blobSha: string;
  /** Blob size in bytes, when the index reports it (GitHub's tree does). */
  size?: number;
}

export type ReadIndexResult =
  | { notModified: true; serverDate?: number }
  | {
      notModified?: false;
      etag: string;
      headSha: string;
      files: IndexEntry[];
      /** Server clock (ms since epoch) from the `Date` header, for skew-tolerant ages. */
      serverDate?: number;
    };

export type WriteResult = { blobSha: string } | { conflict: true };
export type DeleteResult = { deleted: true } | { conflict: true };

export interface RateLimitInfo {
  remaining: number;
  limit: number;
  /** ms since epoch. */
  resetAt: number;
}

export interface SyncTransport {
  /** Branch index. With the etag of the last read, an unchanged branch returns notModified (a free 304). */
  readIndex(etag?: string): Promise<ReadIndexResult>;
  readBlob(blobSha: string): Promise<string>;
  /**
   * Create or replace `path`. `expectedBlobSha` is the compare-and-swap guard:
   * the sha the caller last saw, or undefined to create a new file.
   */
  writeFile(path: string, content: string, expectedBlobSha?: string): Promise<WriteResult>;
  /**
   * Delete `path` if it still holds `expectedBlobSha` (GC, §2.4). A file
   * that's already gone counts as deleted. Optional: GC is skipped without it.
   */
  deleteFile?(path: string, expectedBlobSha: string): Promise<DeleteResult>;
  rateLimit(): RateLimitInfo;
}

/** Base class: callers branch on these, never on HTTP status codes. */
export class SyncError extends Error {
  override name = "SyncError";
}
/** Network failure or 5xx: retry later. */
export class TransportUnavailableError extends SyncError {
  override name = "TransportUnavailableError";
}
/** Primary or secondary rate limit (403/429). Wait `retryAfterMs` before the next call. */
export class RateLimitedError extends SyncError {
  override name = "RateLimitedError";
  constructor(readonly retryAfterMs: number) {
    super(`rate limited; retry after ${retryAfterMs} ms`);
  }
}
/** The token can read but not push (read-only collaborator, fork, SSO). */
export class PushForbiddenError extends SyncError {
  override name = "PushForbiddenError";
}

/** Git blob sha-1 (`blob <len>\0<content>`), the same id GitHub reports for file contents. */
export function gitBlobSha(content: string): string {
  const body = Buffer.from(content, "utf8");
  return createHash("sha1").update(`blob ${body.length}\0`).update(body).digest("hex");
}
