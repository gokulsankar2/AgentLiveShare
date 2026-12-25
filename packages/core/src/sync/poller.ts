import {
  emptyView,
  MAX_REMOTE_CARD_BYTES,
  type MergedView,
  mergeCard,
  parseRemoteCard,
  removeAgent,
} from "./merge.js";
import {
  MAX_TEAM_CONFIG_BYTES,
  parseTeamConfig,
  TEAM_CONFIG_PATH,
  type TeamConfigState,
} from "./teamconfig.js";
import { agentIdFromPath, RateLimitedError, type SyncTransport } from "./transport.js";

// Poller — docs/ARCHITECTURE.md §2.4 (Reads). One per daemon (not per agent).
// Polls the branch index with If-None-Match (a 304 doesn't count against
// the primary rate limit), and on a new head fetches only the blobs whose sha
// changed, merging them into the LWW view.

export const FOCUSED_INTERVAL_MS = 10_000;
export const UNFOCUSED_INTERVAL_MS = 30_000;
/** While a local agent is active and a teammate's agent is working: hear of a push sooner. */
export const COLLABORATING_INTERVAL_MS = 5_000;
export const LOW_BUDGET_INTERVAL_MS = 120_000;
/** Below this share of the primary limit, slow down. */
export const LOW_BUDGET_FRACTION = 0.1;
export const POLL_JITTER = 0.2;
export const POLL_BACKOFF_MAX_MS = 5 * 60_000;
/**
 * Blob downloads per poll. Any collaborator can flood the branch with
 * card-shaped files; the rest are fetched on later polls instead of burning
 * the rate budget in one go.
 */
export const MAX_BLOBS_PER_POLL = 50;

export interface PollerDeps {
  transport: SyncTransport;
  clock?: () => number;
  /** In [0, 1): jitter source. */
  random?: () => number;
  /**
   * Called on every full (non-304) read with the remote blob sha of each of
   * our own agents' files (undefined if missing), for self-healing
   * reconciliation (§2.4). Returning `true` keeps the old etag, so the next
   * poll re-lists the branch (a mismatch waiting for confirmation).
   */
  onOwnFile?: (agentId: string, blobSha: string | undefined) => unknown;
  /** agentIds this machine publishes. */
  ownAgentIds?: () => Iterable<string>;
}

export interface PollContext {
  /** The editor window is focused. */
  focused: boolean;
  /** A local agent session is active. */
  localActive: boolean;
  /** Some teammate's agent in the view is active and fresh. */
  teammateWorking?: boolean;
}

export type PollResult =
  | {
      ok: true;
      changed: boolean;
      /** agentIds whose card was accepted into the view on this poll. */
      updated: string[];
      removed: string[];
      /** Remote files skipped as not-a-valid-card, by reason. */
      rejected: Record<string, number>;
    }
  | { ok: false; why: "backoff" | "rate_limited" | "unavailable"; detail?: string };

export interface PollerMetrics {
  polls: number;
  notModified: number;
  blobsFetched: number;
  failures: number;
}

export class Poller {
  readonly metrics: PollerMetrics = { polls: 0, notModified: 0, blobsFetched: 0, failures: 0 };
  private currentView: MergedView = emptyView();
  private etag: string | undefined;
  /** Last blob sha processed per card path (accepted or rejected), so unchanged blobs aren't refetched. */
  private readonly seen = new Map<string, string>();
  /** serverDate − local clock, from the last response that carried a Date header. */
  private serverOffset = 0;
  private lastFetchedAt: number | undefined;
  private config: TeamConfigState = { kind: "none" };
  private fullReadDone = false;
  /** Consecutive full reads that didn't list a config we'd seen (stale-read guard). */
  private configMissingReads = 0;
  private retryAt = 0;
  private failures = 0;
  private busy = false;
  private readonly clock: () => number;
  private readonly random: () => number;

  constructor(private readonly deps: PollerDeps) {
    this.clock = deps.clock ?? Date.now;
    this.random = deps.random ?? Math.random;
  }

  get view(): MergedView {
    return this.currentView;
  }

  /** Local time of the last successful poll (304 included). */
  /** The team redaction config from `.agents/config.json`, as of the last full read. */
  get teamConfig(): TeamConfigState {
    return this.config;
  }

  /**
   * At least one full read of the branch has completed, so teamConfig is
   * known. The daemon pushes nothing before this: a first card must not go
   * out ahead of a team never-sync rule.
   */
  get configKnown(): boolean {
    return this.fullReadDone;
  }

  get fetchedAt(): number | undefined {
    return this.lastFetchedAt;
  }

  /** Best estimate of the server clock, for ageSeconds/isStale. */
  serverNow(): number {
    return this.clock() + this.serverOffset;
  }

  /** One poll. Never throws. */
  async poll(): Promise<PollResult> {
    if (this.busy) return { ok: false, why: "backoff", detail: "poll in progress" };
    if (this.clock() < this.retryAt) return { ok: false, why: "backoff" };
    this.busy = true;
    try {
      return await this.pollOnce();
    } catch (err) {
      return this.failed(err);
    } finally {
      this.busy = false;
    }
  }

  private async pollOnce(): Promise<PollResult> {
    const { transport } = this.deps;
    this.metrics.polls++;
    const index = await transport.readIndex(this.etag);
    if (index.serverDate !== undefined) this.serverOffset = index.serverDate - this.clock();
    if (index.notModified) {
      this.metrics.notModified++;
      this.succeeded();
      return { ok: true, changed: false, updated: [], removed: [], rejected: {} };
    }

    const updated: string[] = [];
    const rejected: Record<string, number> = {};
    const present = new Set<string>();
    // A config that vanished is only believed on the next full read; keep the
    // old etag so that read happens even on a quiet branch (review, Nov 2026:
    // otherwise every later poll is a 304 and an invalid config, once
    // deleted, blocks pushes until a restart).
    let complete = await this.readTeamConfig(index.files);
    let fetched = 0;
    for (const f of index.files) {
      const agentId = agentIdFromPath(f.path);
      if (!agentId) continue; // .agents/config.json etc. are not cards
      present.add(f.path);
      if (this.seen.get(f.path) === f.blobSha) continue;
      if (f.size !== undefined && f.size > MAX_REMOTE_CARD_BYTES) {
        // Untrusted: don't even download a blob that can't be a card.
        this.seen.set(f.path, f.blobSha);
        rejected.too_large = (rejected.too_large ?? 0) + 1;
        continue;
      }
      // A throw here leaves the etag where it was, so the next poll re-lists;
      // blobs already processed are skipped then via `seen`.
      if (fetched >= MAX_BLOBS_PER_POLL) {
        complete = false; // keep the old etag so the next poll lists again
        continue;
      }
      fetched++;
      const content = await transport.readBlob(f.blobSha);
      this.metrics.blobsFetched++;
      this.seen.set(f.path, f.blobSha);
      const parsed = parseRemoteCard(f.path, content, this.serverNow());
      if (!parsed.ok) {
        rejected[parsed.reason] = (rejected[parsed.reason] ?? 0) + 1;
        continue;
      }
      // Saved per blob: if a later fetch throws, this card stays merged
      // (its sha is already in `seen`, so it won't be fetched again).
      const merged = mergeCard(this.currentView, parsed.card, f.blobSha, this.clock());
      this.currentView = merged.view;
      if (merged.accepted) updated.push(agentId);
    }

    const removed: string[] = [];
    for (const path of [...this.seen.keys()]) {
      if (present.has(path)) continue;
      this.seen.delete(path); // refetch if it reappears
      const agentId = agentIdFromPath(path) as string;
      if (this.currentView.agents[agentId]) removed.push(agentId);
      this.currentView = removeAgent(this.currentView, agentId);
    }

    if (this.deps.onOwnFile && this.deps.ownAgentIds) {
      const byPath = new Map(index.files.map((f) => [agentIdFromPath(f.path), f.blobSha]));
      for (const id of this.deps.ownAgentIds()) {
        // A publisher waiting to confirm a mismatch needs another full read.
        if (this.deps.onOwnFile(id, byPath.get(id)) === true) complete = false;
      }
    }
    if (complete) this.etag = index.etag;
    this.fullReadDone = true;
    this.succeeded();
    return { ok: true, changed: true, updated, removed, rejected };
  }

  /**
   * Fetch `.agents/config.json` when its blob changed. A failed fetch throws
   * (the etag stays put). Returns false while a removal is still unconfirmed.
   */
  private async readTeamConfig(
    files: readonly { path: string; blobSha: string; size?: number }[],
  ): Promise<boolean> {
    const f = files.find((x) => x.path === TEAM_CONFIG_PATH);
    if (!f) {
      // A stale read can briefly miss a config that exists, and dropping it
      // would lift the team's rules for a push. Once one has been seen, only
      // believe it's gone when two reads in a row agree.
      if (this.config.kind !== "none" && ++this.configMissingReads < 2) return false;
      this.config = { kind: "none" };
      return true;
    }
    this.configMissingReads = 0;
    if (this.config.kind !== "none" && this.config.blobSha === f.blobSha) return true;
    if (f.size !== undefined && f.size > MAX_TEAM_CONFIG_BYTES) {
      this.config = { kind: "invalid", reason: "too large", blobSha: f.blobSha };
      return true;
    }
    const content = await this.deps.transport.readBlob(f.blobSha);
    this.metrics.blobsFetched++;
    const parsed = parseTeamConfig(content);
    this.config = parsed.ok
      ? { kind: "ok", config: parsed.config, blobSha: f.blobSha }
      : { kind: "invalid", reason: parsed.reason, blobSha: f.blobSha };
    return true;
  }

  private succeeded(): void {
    this.lastFetchedAt = this.clock();
    this.failures = 0;
  }

  private failed(err: unknown): PollResult {
    this.metrics.failures++;
    if (err instanceof RateLimitedError) {
      this.retryAt = this.clock() + err.retryAfterMs;
      return { ok: false, why: "rate_limited" };
    }
    this.failures++;
    const base = Math.min(FOCUSED_INTERVAL_MS * 2 ** (this.failures - 1), POLL_BACKOFF_MAX_MS);
    this.retryAt = this.clock() + base;
    return { ok: false, why: "unavailable", detail: err instanceof Error ? err.name : "error" };
  }

  /**
   * The nominal interval for this context (5/10/30/120 s), without jitter or
   * backoff: what staleness is measured against (§2.5).
   */
  nominalDelay(ctx: PollContext): number {
    const { remaining, limit } = this.deps.transport.rateLimit();
    if (limit > 0 && remaining < limit * LOW_BUDGET_FRACTION) return LOW_BUDGET_INTERVAL_MS;
    if (ctx.localActive && ctx.teammateWorking) return COLLABORATING_INTERVAL_MS;
    return ctx.focused || ctx.localActive ? FOCUSED_INTERVAL_MS : UNFOCUSED_INTERVAL_MS;
  }

  /**
   * Delay until the next poll: 10s when focused or a local agent is active,
   * 30s otherwise, 120s when under 10% of the rate limit remains; ±20%
   * jitter so many daemons waking from sleep don't poll in lockstep. Never
   * earlier than a retry-after or backoff.
   */
  nextDelay(ctx: PollContext): number {
    const base = this.nominalDelay(ctx);
    const jittered = Math.round(base * (1 - POLL_JITTER + 2 * POLL_JITTER * this.random()));
    return Math.max(jittered, this.retryAt - this.clock());
  }
}
