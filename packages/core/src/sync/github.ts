import { Octokit } from "@octokit/core";
import {
  type DeleteResult,
  type IndexEntry,
  PushForbiddenError,
  RateLimitedError,
  type RateLimitInfo,
  type ReadIndexResult,
  SESSIONS_DIR,
  SyncError,
  type SyncTransport,
  TransportUnavailableError,
  type WriteResult,
} from "./transport.js";

// GitHub transport — docs/ARCHITECTURE.md §2.4. Reads use the Git Data API
// (ref with If-None-Match → recursive tree → blobs); writes use the Contents
// API, whose `sha` parameter is the compare-and-swap guard. Everything lives
// on the orphan `agent-sync` branch, which is created on the first write if
// it doesn't exist.
//
// Week 2 authenticates with a token from the environment; week 3 swaps in VS
// Code's GitHub session. The token only ever goes to Octokit: it is never
// logged or put in an error message.

export const SYNC_BRANCH = "agent-sync";
/** GitHub asks clients to wait at least a minute on a secondary limit with no retry-after. */
const DEFAULT_RETRY_AFTER_MS = 60_000;
const SYNC_ROOT = ".agents/";
/**
 * Per-request deadline. Without one a stalled connection hangs the poll or
 * push forever, and with it the daemon's whole tick (review, Nov 2026).
 */
export const REQUEST_TIMEOUT_MS = 20_000;

export class AuthError extends SyncError {
  override name = "AuthError";
}
/** The repository has no commits; the Git Data API can't create a branch in it. */
export class EmptyRepositoryError extends SyncError {
  override name = "EmptyRepositoryError";
}

export interface GitHubTransportOptions {
  owner: string;
  repo: string;
  token: string;
  branch?: string;
  /** Injected for tests; defaults to globalThis.fetch. */
  fetch?: typeof globalThis.fetch;
  /** GitHub Enterprise; defaults to https://api.github.com. */
  baseUrl?: string;
  clock?: () => number;
  /** Deadline for each HTTP request; a timeout is TransportUnavailableError. */
  requestTimeoutMs?: number;
}

interface HttpError {
  status: number;
  headers: Record<string, string | undefined>;
  message: string;
}

function asHttpError(err: unknown): HttpError | undefined {
  if (typeof err !== "object" || err === null || !("status" in err)) return undefined;
  const e = err as {
    status: unknown;
    response?: { headers?: Record<string, string> };
    message?: unknown;
  };
  if (typeof e.status !== "number") return undefined;
  return {
    status: e.status,
    headers: e.response?.headers ?? {},
    message: typeof e.message === "string" ? e.message : "",
  };
}

/** `a/b c.json` → `a/b%20c.json`: each segment encoded, slashes kept (Octokit's `{path}` would encode them). */
function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

export class GitHubTransport implements SyncTransport {
  private readonly octokit: Octokit;
  private readonly owner: string;
  private readonly repo: string;
  private readonly branch: string;
  private readonly clock: () => number;
  private limit: RateLimitInfo;
  /** Set when a read found no branch: the next write creates it first. */
  private branchMissing = false;

  constructor(opts: GitHubTransportOptions) {
    this.owner = opts.owner;
    this.repo = opts.repo;
    this.branch = opts.branch ?? SYNC_BRANCH;
    this.clock = opts.clock ?? Date.now;
    this.limit = { remaining: 5000, limit: 5000, resetAt: this.clock() + 3_600_000 };
    this.octokit = new Octokit({
      auth: opts.token,
      ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
      request: opts.fetch ? { fetch: opts.fetch } : {},
      userAgent: "agent-live-share",
      // Octokit logs deprecation warnings to the console by default; stay quiet.
      log: { debug() {}, info() {}, warn() {}, error() {} },
    });
    // Every request gets its own deadline. Octokit turns the fetch abort
    // into a status-500 error, which mapError reports as unavailable. The
    // options are set in place: the wrapped (auth) hook re-reads the options
    // object it was bound to and ignores any new one passed to it.
    const timeoutMs = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    this.octokit.hook.wrap("request", (request, options) => {
      options.request = { ...options.request, signal: AbortSignal.timeout(timeoutMs) };
      return request(options);
    });
  }

  /** `heads/<branch>` with its slash kept literal (Octokit's `{ref}` would send `heads%2F…`). */
  private get refPath(): string {
    return `heads/${encodePath(this.branch)}`;
  }

  private get repoParams() {
    return { owner: this.owner, repo: this.repo };
  }

  private noteHeaders(headers: Record<string, string | number | undefined>): void {
    const remaining = Number(headers["x-ratelimit-remaining"]);
    const limit = Number(headers["x-ratelimit-limit"]);
    const reset = Number(headers["x-ratelimit-reset"]);
    if (Number.isFinite(remaining) && Number.isFinite(limit) && limit > 0) {
      this.limit = {
        remaining,
        limit,
        resetAt: Number.isFinite(reset) ? reset * 1000 : this.limit.resetAt,
      };
    }
  }

  private serverDate(headers: Record<string, string | number | undefined>): number | undefined {
    const d = headers.date === undefined ? Number.NaN : Date.parse(String(headers.date));
    return Number.isNaN(d) ? undefined : d;
  }

  /**
   * Map an Octokit failure to the transport's error types. Primary limits are
   * 403/429 with `x-ratelimit-remaining: 0`; secondary limits carry
   * `retry-after` or say so in the message. Network errors arrive as 500.
   */
  private mapError(err: unknown, writing: boolean): Error {
    const e = asHttpError(err);
    if (!e) return new TransportUnavailableError("request failed");
    this.noteHeaders(e.headers);
    if (e.status === 403 || e.status === 429) {
      const retryAfter = Number(e.headers["retry-after"]);
      if (Number.isFinite(retryAfter)) return new RateLimitedError(retryAfter * 1000);
      if (e.headers["x-ratelimit-remaining"] === "0") {
        const reset = Number(e.headers["x-ratelimit-reset"]);
        const wait = Number.isFinite(reset) ? reset * 1000 - this.clock() : DEFAULT_RETRY_AFTER_MS;
        return new RateLimitedError(Math.max(1000, wait));
      }
      if (e.status === 429 || /rate limit/i.test(e.message)) {
        return new RateLimitedError(DEFAULT_RETRY_AFTER_MS);
      }
      return writing
        ? new PushForbiddenError("token cannot push to the sync branch")
        : new AuthError("token cannot read the repository");
    }
    if (e.status === 401) return new AuthError("GitHub rejected the token");
    if (e.status === 404 && writing) {
      // No push access to a private repo also shows up as 404.
      return new PushForbiddenError("repository not found or not writable");
    }
    if (e.status === 404) return new AuthError("repository not found or not readable");
    if (e.status >= 500) return new TransportUnavailableError(`GitHub returned ${e.status}`);
    return new SyncError(`GitHub returned ${e.status}`);
  }

  async readIndex(etag?: string): Promise<ReadIndexResult> {
    let ref: {
      headers: Record<string, string | number | undefined>;
      data: { object: { sha: string } };
    };
    try {
      ref = await this.octokit.request(`GET /repos/{owner}/{repo}/git/ref/${this.refPath}`, {
        ...this.repoParams,
        headers: etag ? { "if-none-match": etag } : {},
      });
    } catch (err) {
      const e = asHttpError(err);
      if (e?.status === 304) {
        this.noteHeaders(e.headers);
        return { notModified: true, serverDate: this.serverDate(e.headers) };
      }
      if (e?.status === 404 && !(await this.repoReadable())) throw this.mapError(err, false);
      if (e?.status === 404) {
        // The repo is there but the branch isn't yet: an empty index.
        this.branchMissing = true;
        this.noteHeaders(e.headers);
        return { etag: "", headSha: "", files: [], serverDate: this.serverDate(e.headers) };
      }
      throw this.mapError(err, false);
    }
    this.branchMissing = false;
    this.noteHeaders(ref.headers);
    const headSha = ref.data.object.sha;
    let tree: Awaited<ReturnType<GitHubTransport["fetchTree"]>>;
    try {
      tree = await this.fetchTree(headSha);
    } catch (err) {
      throw this.mapError(err, false);
    }
    return {
      etag: String(ref.headers.etag ?? ""),
      headSha,
      files: tree,
      serverDate: this.serverDate(ref.headers),
    };
  }

  private async fetchTree(commitSha: string): Promise<IndexEntry[]> {
    // The trees endpoint resolves a commit sha to its root tree.
    const res = await this.octokit.request("GET /repos/{owner}/{repo}/git/trees/{tree_sha}", {
      ...this.repoParams,
      tree_sha: commitSha,
      recursive: "1",
    });
    this.noteHeaders(res.headers);
    const files: IndexEntry[] = [];
    for (const t of res.data.tree) {
      if (t.type !== "blob" || !t.path?.startsWith(SYNC_ROOT) || !t.sha) continue;
      files.push({
        path: t.path,
        blobSha: t.sha,
        ...(t.size !== undefined ? { size: t.size } : {}),
      });
    }
    return files;
  }

  /**
   * Distinguishes "branch missing" from "repo missing or private" on a 404.
   * A timeout or 5xx throws (unavailable) rather than answering "no".
   */
  private async repoReadable(): Promise<boolean> {
    try {
      const res = await this.octokit.request("GET /repos/{owner}/{repo}", this.repoParams);
      this.noteHeaders(res.headers);
      return true;
    } catch (err) {
      const e = asHttpError(err);
      if (e && e.status >= 400 && e.status < 500) return false;
      throw this.mapError(err, false);
    }
  }

  /** Whether `path` is on the sync branch right now (a fresh, unconditional read). */
  private async fileOnBranch(path: string): Promise<boolean> {
    const index = await this.readIndex();
    return !index.notModified && index.files.some((f) => f.path === path);
  }

  async readBlob(blobSha: string): Promise<string> {
    try {
      const res = await this.octokit.request("GET /repos/{owner}/{repo}/git/blobs/{file_sha}", {
        ...this.repoParams,
        file_sha: blobSha,
      });
      this.noteHeaders(res.headers);
      if (res.data.encoding !== "base64") throw new SyncError("unexpected blob encoding");
      return Buffer.from(res.data.content, "base64").toString("utf8");
    } catch (err) {
      if (err instanceof SyncError) throw err;
      throw this.mapError(err, false);
    }
  }

  async writeFile(path: string, content: string, expectedBlobSha?: string): Promise<WriteResult> {
    if (this.branchMissing) await this.ensureBranch();
    try {
      return await this.put(path, content, expectedBlobSha);
    } catch (err) {
      const e = asHttpError(err);
      // 409: stale sha or a branch-head race. 422: sha missing for an existing
      // file, or sha for a file that's gone. Both mean "refetch and retry" (§2.4).
      if (e?.status === 409 || (e?.status === 422 && !/branch/i.test(e.message))) {
        this.noteHeaders(e.headers);
        return { conflict: true };
      }
      // The branch vanished (or never existed and we hadn't read yet): create it once.
      if ((e?.status === 404 || e?.status === 422) && !this.branchMissing) {
        if (await this.branchExists()) throw this.mapError(err, true);
        await this.ensureBranch();
        return this.put(path, content, expectedBlobSha).catch((again) => {
          const a = asHttpError(again);
          if (a?.status === 409 || a?.status === 422) return { conflict: true as const };
          throw this.mapError(again, true);
        });
      }
      throw this.mapError(err, true);
    }
  }

  private async put(path: string, content: string, sha: string | undefined): Promise<WriteResult> {
    const res = await this.octokit.request(
      `PUT /repos/{owner}/{repo}/contents/${encodePath(path)}`,
      {
        ...this.repoParams,
        message: `als: update ${path}`,
        content: Buffer.from(content, "utf8").toString("base64"),
        branch: this.branch,
        ...(sha ? { sha } : {}),
      },
    );
    this.noteHeaders(res.headers);
    const blobSha = (res.data as { content?: { sha?: string } }).content?.sha;
    if (!blobSha) throw new SyncError("GitHub did not return a blob sha");
    return { blobSha };
  }

  private async branchExists(): Promise<boolean> {
    try {
      await this.octokit.request(
        `GET /repos/{owner}/{repo}/git/ref/${this.refPath}`,
        this.repoParams,
      );
      return true;
    } catch (err) {
      if (asHttpError(err)?.status === 404) return false;
      throw this.mapError(err, false);
    }
  }

  /**
   * Create the orphan sync branch: a root commit (no parents) holding a short
   * README, so it shares no history with main. Losing a creation race to
   * another daemon ("Reference already exists") is fine.
   */
  private async ensureBranch(): Promise<void> {
    try {
      const tree = await this.octokit.request("POST /repos/{owner}/{repo}/git/trees", {
        ...this.repoParams,
        tree: [
          {
            path: `${SESSIONS_DIR}README.md`,
            mode: "100644",
            type: "blob",
            content:
              "Agent Live Share status cards, one per agent session. Written by the als daemon; never merge this branch.\n",
          },
        ],
      });
      const commit = await this.octokit.request("POST /repos/{owner}/{repo}/git/commits", {
        ...this.repoParams,
        message: "als: create sync branch",
        tree: tree.data.sha,
        parents: [],
      });
      await this.octokit.request("POST /repos/{owner}/{repo}/git/refs", {
        ...this.repoParams,
        ref: `refs/heads/${this.branch}`,
        sha: commit.data.sha,
      });
    } catch (err) {
      const e = asHttpError(err);
      if (e?.status === 422 && /already exists/i.test(e.message)) {
        this.branchMissing = false;
        return;
      }
      if (e?.status === 409 && /empty/i.test(e.message)) {
        throw new EmptyRepositoryError("push one commit to the repository first");
      }
      throw this.mapError(err, true);
    }
    this.branchMissing = false;
  }

  async deleteFile(path: string, expectedBlobSha: string): Promise<DeleteResult> {
    try {
      const res = await this.octokit.request(
        `DELETE /repos/{owner}/{repo}/contents/${encodePath(path)}`,
        {
          ...this.repoParams,
          message: `als: remove ${path}`,
          sha: expectedBlobSha,
          branch: this.branch,
        },
      );
      this.noteHeaders(res.headers);
      return { deleted: true };
    } catch (err) {
      const e = asHttpError(err);
      if (e?.status === 409 || e?.status === 422) {
        this.noteHeaders(e.headers);
        return { conflict: true };
      }
      // A 404 is "already gone" only if the file really isn't listed: GitHub
      // also answers 404 to a write the token isn't allowed to make (review,
      // Nov 2026: every 404 counted as deleted, so GC "succeeded" forever).
      if (e?.status === 404 && !(await this.fileOnBranch(path))) return { deleted: true };
      throw this.mapError(err, true);
    }
  }

  rateLimit(): RateLimitInfo {
    return this.limit;
  }
}

export interface GitHubRepoRef {
  owner: string;
  repo: string;
  /** Normalized `github.com/<owner>/<repo>` (lower-cased): the repoId (§1.3). */
  repoId: string;
}

/**
 * Parse an `origin` URL: https (with or without credentials or `.git`),
 * `git@github.com:o/r.git`, and `ssh://git@github.com/o/r`. Worktrees and
 * different clone locations of the same repo get the same repoId.
 */
export function parseGitHubRemote(url: string, host = "github.com"): GitHubRepoRef | undefined {
  const h = host.replace(/[.]/g, "\\.");
  const patterns = [
    new RegExp(`^https?://(?:[^@/]+@)?${h}(?::\\d+)?/([^/]+)/([^/]+?)(?:\\.git)?/?$`, "i"),
    new RegExp(`^(?:[^@/]+@)?${h}:([^/]+)/([^/]+?)(?:\\.git)?/?$`, "i"),
    new RegExp(`^ssh://(?:[^@/]+@)?${h}(?::\\d+)?/([^/]+)/([^/]+?)(?:\\.git)?/?$`, "i"),
  ];
  for (const re of patterns) {
    const m = re.exec(url.trim());
    if (!m) continue;
    const [, owner = "", repo = ""] = m;
    if (!/^[A-Za-z0-9-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo)) return undefined;
    return { owner, repo, repoId: `${host}/${owner}/${repo}`.toLowerCase() };
  }
  return undefined;
}
