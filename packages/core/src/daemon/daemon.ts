import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { type Tier2Summarizer, tier2CostUsd } from "../distill/tier2.js";
import type { RedactConfig } from "../redact/redact.js";
import {
  type AgentCard,
  type Claim,
  Claim as ClaimSchema,
  type Note,
  Note as NoteSchema,
} from "../schema.js";
import { planGc } from "../sync/gc.js";
import { ageSeconds, isStale, seqFloor } from "../sync/merge.js";
import { type CallsPerHour, MeteredTransport } from "../sync/metrics.js";
import { Poller } from "../sync/poller.js";
import { mergeRedactConfig } from "../sync/teamconfig.js";
import type { SyncTransport } from "../sync/transport.js";
import type { ChangeReader } from "./changes.js";
import type { RemotePush } from "./checkout.js";
import { applyEntry, ORPHAN_ENTRY_MS, type Overlay, readOutbox } from "./outbox.js";
import {
  type Checkout,
  type RedactDecision,
  SessionTracker,
  sid8FromFile,
  type Tier2Attempt,
} from "./session.js";
import {
  DaemonLock,
  ensureStateDir,
  isProjectDirFor,
  type LockInfo,
  readJson,
  writeJsonAtomic,
} from "./state.js";

// The sync daemon — docs/ARCHITECTURE.md §1.1. One per repo per machine. On
// each tick it tails this repo's Claude Code transcripts, lets each session's
// Publisher decide whether to push, polls the branch when due, and writes
// view.json for als-mcp. Everything time-related is injected, so tests drive
// it tick by tick; the CLI (and week 3's extension) runs tick() on a timer.

/** A transcript modified within this long counts as active (§2.1). */
export const ACTIVE_SESSION_MS = 30 * 60_000;
/** How often to look for new transcript files. */
export const SCAN_INTERVAL_MS = 5_000;
export const HEARTBEAT_INTERVAL_MS = 10_000;
/** Rewrite view.json at least this often, so ageSeconds stays roughly current. */
export const VIEW_REFRESH_MS = 30_000;
/** First GC run this long after start, then every GC_INTERVAL_MS (§2.4). */
export const GC_FIRST_DELAY_MS = 60_000;
export const GC_INTERVAL_MS = 60 * 60_000;
/** How often a session's checkout (root + HEAD) is re-resolved. */
export const CHECKOUT_REFRESH_MS = 30_000;
/** How long a scan waits for a new session's first checkout resolution. */
export const CHECKOUT_WAIT_MS = 5_000;
/**
 * A tracked session with no transcript activity for this long is no longer
 * protected from GC: its card is ended, and only the 7-/30-day rules decide
 * (review, Nov 2026: tracked sessions were protected forever).
 */
export const GC_PROTECT_MS = 6 * 60 * 60_000;
/**
 * local.json keeps the seq of sessions no longer tracked this long (past the
 * 30-day GC), so a session resumed after a restart never restarts below it.
 */
export const LOCAL_SEQ_KEEP_MS = 45 * 24 * 60 * 60_000;

/** Thrown by tick() when another daemon took over the lock: stop, write nothing. */
export class LockLostError extends Error {
  override name = "LockLostError";
  constructor() {
    super("lock lost");
  }
}

export interface DaemonOptions {
  repoId: string;
  repoRoot: string;
  login: string;
  transport: SyncTransport;
  stateDir: string;
  /** `~/.claude/projects`. */
  projectsDir: string;
  /** Track exactly these transcripts instead of scanning (tests, demos). */
  sessionFiles?: readonly string[];
  head: () => string | undefined;
  /**
   * The git checkout containing `cwd` — its root and HEAD — if it is a
   * checkout of THIS repository (a worktree or another clone); undefined
   * otherwise. Without it, every session uses repoRoot and head().
   */
  checkout?: (cwd: string) => Promise<Checkout | undefined>;
  /**
   * Pushes git recorded in the checkout at `cwd` (gitCheckouts().pushes).
   * Without it, cards never carry `git.landed`.
   */
  pushes?: (cwd: string) => Promise<RemotePush[]>;
  /**
   * What git says changed in the checkout at `root` (gitCheckouts().changes).
   * Without it, `files.*` lists only what the edit tools touched.
   */
  changes?: ChangeReader;
  /** Roots of this repo's other worktrees, whose transcripts are scanned too. */
  checkoutRoots?: () => Promise<string[]>;
  redact?: RedactConfig;
  /** Build cards and poll, but never push. */
  dryRun?: boolean;
  /** The editor window is focused: poll every 10s even with no active local session (§2.4). */
  focused?: () => boolean;
  /** Opt-in Tier-2 (Haiku) summaries (Week-4 decision: off unless the user turns them on). */
  tier2?: Tier2Summarizer;
  clock?: () => number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (msg: string) => void;
}

export interface ViewFile {
  v: 1;
  repoId: string;
  /** ISO time of the last successful poll. */
  fetchedAt: string | null;
  /** serverDate − local clock, so readers can recompute ages. */
  serverOffsetMs: number;
  /**
   * The nominal poll interval (10/30/120 s, no backoff or jitter), so
   * readers compute `stale` the same way (§2.5).
   */
  pollIntervalMs: number;
  /** Agents published from this machine (als-mcp leaves them out of "teammates"). */
  ownAgentIds: string[];
  agents: Record<string, { card: AgentCard; ageSeconds: number; stale: boolean }>;
}

interface LocalFile {
  v: 1;
  sessions: Record<
    string,
    {
      transcript: string;
      seq: number;
      lastPushedAt: string | null;
      /** Outbox-made claims and notes, restored on restart. */
      claims?: Claim[];
      notes?: Note[];
    }
  >;
}

export class Daemon {
  readonly metered: MeteredTransport;
  readonly poller: Poller;
  private readonly sessions = new Map<string, SessionTracker>();
  private readonly skipped = new Set<string>();
  private lock: DaemonLock | undefined;
  private nextScanAt = 0;
  private nextPollAt = 0;
  private nextHeartbeatAt = 0;
  private lastViewAt = 0;
  private viewDirty = true;
  /** Nominal interval (10/30/120 s) for staleness; never the backoff delay. */
  private pollInterval = 10_000;
  private lockLost = false;
  /** Last logged (why, detail) per agent, and for the poller: log changes only. */
  private readonly lastPushLog = new Map<string, string>();
  private lastPollLog = "";
  private lastHead: string | undefined;
  /** seq per agentId from local.json: a floor for seq recovery, kept for LOCAL_SEQ_KEEP_MS. */
  private savedSessions = new Map<string, LocalFile["sessions"][string]>();
  private nextGcAt = Number.POSITIVE_INFINITY;
  private loggedConfig = "";
  private loggedWaiting = false;
  private readonly tier2Stats = { calls: 0, failures: 0, inputTokens: 0, outputTokens: 0 };
  private readonly clock: () => number;
  private readonly log: (msg: string) => void;
  private readonly lastPreview = new Map<string, string>();
  /** Overlays saved by a previous run, restored when their session is tracked again. */
  private savedOverlays = new Map<string, Overlay>();

  constructor(private readonly opts: DaemonOptions) {
    this.clock = opts.clock ?? Date.now;
    this.log = opts.log ?? (() => {});
    this.metered = new MeteredTransport(opts.transport, this.clock);
    this.poller = new Poller({
      transport: this.metered,
      clock: this.clock,
      ...(opts.random ? { random: opts.random } : {}),
      ownAgentIds: () => [...this.sessions.values()].map((s) => s.agentId),
      onOwnFile: (id, sha) => {
        let confirm = false;
        for (const s of this.sessions.values())
          if (s.agentId === id && s.publisher.reconcile(sha)) confirm = true;
        return confirm;
      },
    });
  }

  get viewPath(): string {
    return join(this.opts.stateDir, "view.json");
  }

  get localPath(): string {
    return join(this.opts.stateDir, "local.json");
  }

  get trackedSessions(): readonly SessionTracker[] {
    return [...this.sessions.values()];
  }

  /** Take the per-repo lock. Returns the current holder if another daemon runs. */
  async start(): Promise<{ ok: true } | { ok: false; holder: LockInfo }> {
    await ensureStateDir(this.opts.stateDir);
    const got = await DaemonLock.acquire(this.opts.stateDir, this.clock);
    if (!got.ok) return got;
    this.lock = got.lock;
    this.nextGcAt = this.clock() + GC_FIRST_DELAY_MS;
    const saved = (await readJson(this.localPath)) as LocalFile | undefined;
    if (saved?.v === 1 && saved.sessions && typeof saved.sessions === "object") {
      for (const [id, s] of Object.entries(saved.sessions)) {
        if (s && Number.isSafeInteger(s.seq) && s.seq >= 0 && typeof s.transcript === "string")
          this.savedSessions.set(id, {
            transcript: s.transcript,
            seq: s.seq,
            lastPushedAt: typeof s.lastPushedAt === "string" ? s.lastPushedAt : null,
          });
        if (Array.isArray(s?.claims) && Array.isArray(s?.notes)) {
          // A file on disk: one bad entry must not block the card forever.
          const claims = s.claims.flatMap((c) => {
            const r = ClaimSchema.safeParse(c);
            return r.success ? [r.data] : [];
          });
          const notes = s.notes.flatMap((n) => {
            const r = NoteSchema.safeParse(n);
            return r.success ? [r.data] : [];
          });
          this.savedOverlays.set(id, { claims, notes });
        }
      }
    }
    return { ok: true };
  }

  async stop(): Promise<void> {
    // After losing the lock the files belong to the daemon that took over
    // (review, Nov 2026: a stopping daemon overwrote its view.json/local.json).
    if (!this.lockLost) await this.writeFiles(true).catch(() => {});
    await this.lock?.release();
    this.lock = undefined;
  }

  /** One pass of the daemon loop. Never throws for transport problems. */
  async tick(): Promise<void> {
    const now = this.clock();
    if (this.lock && now >= this.nextHeartbeatAt) {
      this.nextHeartbeatAt = now + HEARTBEAT_INTERVAL_MS;
      if (!(await this.lock.heartbeat())) {
        this.lockLost = true;
        this.log("another daemon took over the lock; stopping");
        throw new LockLostError();
      }
    }
    if (now >= this.nextScanAt) {
      this.nextScanAt = now + SCAN_INTERVAL_MS;
      await this.scan();
    }
    await this.drainOutbox();

    // Poll before publishing: the team config (.agents/config.json) comes
    // with the branch, and no card may go out before it's known.
    let polled = false;
    if (this.clock() >= this.nextPollAt) {
      polled = true;
      const r = await this.poller.poll();
      if (r.ok && r.changed) {
        this.viewDirty = true;
        // Our own cards come back through the poll too; only teammates are news.
        const own = new Set([...this.sessions.values()].map((s) => s.agentId));
        for (const id of r.updated) if (!own.has(id)) this.log(`teammate update: ${id}`);
        for (const id of r.removed) if (!own.has(id)) this.log(`teammate removed: ${id}`);
      }
      if (r.ok) this.lastPollLog = "";
      else if (r.why !== "backoff") {
        const msg = `poll failed: ${r.why}${r.detail ? ` (${r.detail})` : ""}`;
        if (msg !== this.lastPollLog) this.log(msg);
        this.lastPollLog = msg;
      }
      this.logTeamConfig();
    }
    // HEAD moved (a commit, a branch switch): every card that uses it changes.
    const head = this.opts.head();
    if (head !== this.lastHead) {
      this.lastHead = head;
      for (const s of this.sessions.values()) s.publisher.invalidate();
    }
    const mayPush = this.poller.configKnown || this.opts.dryRun === true;
    if (!mayPush && !this.loggedWaiting && this.sessions.size) {
      this.loggedWaiting = true;
      this.log("waiting for the first read of the sync branch (team config) before pushing");
    }

    let localActive = false;
    // Every transcript first: whose Bash call changed a file depends on all of them.
    const updated = await this.updateSessions();
    for (const s of updated) {
      // In the background: a hung git call must not stall every session's tick.
      void this.resolveCheckout(s);
      if (s.inRepo !== true) continue;
      if (this.opts.pushes) s.detectPushes(this.opts.pushes);
      this.collectChanges(s);
      if (this.clock() - s.lastGrowthAt < ACTIVE_SESSION_MS) localActive = true;
      if (this.opts.dryRun) {
        this.preview(s);
        continue;
      }
      if (!mayPush) continue;
      // At most CHECKOUT_FINAL_WAIT_MS, so the finished card names the right commit.
      if (this.opts.checkout && s.awaitingFinalHead) continue;
      if (this.opts.changes && s.awaitingFinalFiles) continue;
      const r = await s.publisher.tick();
      this.logPush(s.agentId, r);
    }

    if (polled) {
      const ctx = {
        focused: this.opts.focused?.() ?? false,
        localActive,
        teammateWorking: this.teammateWorking(),
      };
      // Staleness uses the nominal interval: a backoff or retry-after delay
      // would make readers call every card fresh for minutes (review, Nov 2026).
      this.pollInterval = this.poller.nominalDelay(ctx);
      this.nextPollAt = this.clock() + this.poller.nextDelay(ctx);
    }
    if (mayPush && !this.opts.dryRun && this.clock() >= this.nextGcAt) {
      this.nextGcAt = this.clock() + GC_INTERVAL_MS;
      await this.runGc();
    }
    await this.writeFiles(false);
  }

  /** Tail every session's transcript; returns the ones that could be read. */
  private async updateSessions(): Promise<SessionTracker[]> {
    const updated: SessionTracker[] = [];
    for (const s of this.sessions.values()) {
      try {
        await s.update();
        updated.push(s);
      } catch {
        // file vanished or unreadable; try again next tick
      }
    }
    return updated;
  }

  /** Take in the last read of changed files, and start the next if one is owed. */
  private collectChanges(s: SessionTracker): void {
    if (!this.opts.changes) return;
    // Not before the session's checkout is known: its root may be a worktree.
    if (this.opts.checkout && !s.checkout) return;
    // All of them: one that has left the repo may have run a call here before.
    s.applyChanges(this.trackedSessions);
    s.readChanges(this.opts.changes);
  }

  /** Some teammate's agent in the view is active and its card is fresh. */
  private teammateWorking(): boolean {
    const own = new Set([...this.sessions.values()].map((s) => s.agentId));
    const serverNow = this.poller.serverNow();
    return Object.entries(this.poller.view.agents).some(
      ([id, { card }]) =>
        !own.has(id) && card.status === "active" && !isStale(card, serverNow, this.pollInterval),
    );
  }

  /**
   * Log a push, or a reason for not pushing when it differs from the last
   * one logged for this agent (review, Nov 2026: blocked/read_only were
   * logged every tick, while unavailable/conflict/rate_limited never were).
   */
  private logPush(agentId: string, r: Awaited<ReturnType<SessionTracker["publisher"]["tick"]>>) {
    if (r.pushed) {
      this.lastPushLog.delete(agentId);
      this.viewDirty = true;
      this.log(`pushed ${agentId} seq ${r.seq} (${r.reason})`);
      return;
    }
    if (r.why === "backoff") return; // waiting out the failure already logged
    if (r.why === "idle") {
      this.lastPushLog.delete(agentId);
      return;
    }
    const key = `${r.why}${r.detail ? ` (${r.detail})` : ""}`;
    if (this.lastPushLog.get(agentId) === key) return;
    this.lastPushLog.set(agentId, key);
    this.log(`not pushing ${agentId}: ${key}`);
  }

  /** What redaction to use, merging the team's `.agents/config.json`; an invalid one blocks every push. */
  private redactDecision(): RedactDecision {
    const team = this.poller.teamConfig;
    if (team.kind === "invalid") {
      return {
        ok: false,
        reason: `team config .agents/config.json is invalid (${team.reason}); nothing is pushed until it's fixed`,
      };
    }
    return {
      ok: true,
      config:
        team.kind === "ok" ? mergeRedactConfig(this.opts.redact, team.config) : this.opts.redact,
    };
  }

  private logTeamConfig(): void {
    const t = this.poller.teamConfig;
    const key = t.kind === "none" ? "none" : `${t.kind}:${t.blobSha}`;
    if (key === this.loggedConfig) return;
    // The redaction rules changed: every card must be rendered again.
    for (const s of this.sessions.values()) s.publisher.invalidate();
    if (this.loggedConfig || t.kind !== "none") {
      this.log(
        t.kind === "none"
          ? "team config: none"
          : t.kind === "ok"
            ? `team config: loaded (${t.config.extraPatterns?.length ?? 0} patterns, ${t.config.allowlist?.length ?? 0} allowlisted, ${t.config.neverSyncPaths?.length ?? 0} never-sync paths)`
            : `team config: INVALID (${t.reason}); pushing nothing until it's fixed`,
      );
    }
    this.loggedConfig = key;
  }

  /**
   * GC (§2.4): delete our login's `ended` cards after 7 days and anyone's
   * after 30 days without an update, with CAS deletes (a card that changed
   * since we read it is alive and is left alone). Never the sessions we track.
   */
  private async runGc(): Promise<void> {
    const del = this.metered.deleteFile;
    if (!del) return;
    const now = this.clock();
    const protect = new Set<string>();
    for (const s of this.sessions.values()) {
      const last = Date.parse(s.currentFacts.lastEventAt ?? "");
      const lastActive = Math.max(s.lastGrowthAt, Number.isNaN(last) ? 0 : last);
      if (now - lastActive < GC_PROTECT_MS) protect.add(s.agentId);
    }
    const plan = planGc(this.poller.view, {
      login: this.opts.login,
      serverNow: this.poller.serverNow(),
      protect,
    });
    for (const c of plan) {
      try {
        const r = await del(c.path, c.blobSha);
        this.log(
          "deleted" in r
            ? `gc: removed ${c.agentId} (${c.reason === "own_ended" ? "ended over 7 days ago" : "no update for 30 days"})`
            : `gc: ${c.agentId} changed since it was read; left alone`,
        );
      } catch (err) {
        this.log(`gc: stopped (${err instanceof Error ? err.name : "error"})`);
        return;
      }
    }
  }

  /** Find this repo's transcripts: the repo's slug dir and its subdirectories' (`<slug>-…`). */
  private async scan(): Promise<void> {
    const files = this.opts.sessionFiles ?? (await this.discover());
    for (const file of files) {
      if (this.sessions.has(file) || this.skipped.has(file) || !sid8FromFile(file)) continue;
      const tracker = new SessionTracker({
        file,
        login: this.opts.login,
        repoRoot: this.opts.repoRoot,
        transport: this.metered,
        head: this.opts.head,
        clock: this.clock,
        redact: () => this.redactDecision(),
        // A card GC'd while we weren't running leaves no remote seq: start
        // above local.json's and above our own reader's tombstone.
        seqFloor: () => {
          const id = `${this.opts.login}--${sid8FromFile(file)}`;
          return Math.max(this.savedSessions.get(id)?.seq ?? 0, seqFloor(this.poller.view, id) + 1);
        },
        ...(this.opts.tier2
          ? {
              tier2: this.opts.tier2,
              // Nothing goes to the API before the team's redaction rules are known.
              tier2Allowed: () => this.poller.configKnown && this.redactDecision().ok,
              onTier2: (r: Tier2Attempt) => {
                this.tier2Stats.calls++;
                if (r.ok) {
                  this.tier2Stats.inputTokens += r.inputTokens;
                  this.tier2Stats.outputTokens += r.outputTokens;
                } else {
                  this.tier2Stats.failures++;
                  this.log(
                    `tier-2: ${r.agentId} failed (${r.error}); keeping the previous summary or Tier 1`,
                  );
                }
              },
            }
          : {}),
        ...(this.opts.random ? { random: this.opts.random } : {}),
        ...(this.opts.sleep ? { sleep: this.opts.sleep } : {}),
      });
      try {
        await tracker.update(); // whole file: rebuilds facts exactly
      } catch {
        continue;
      }
      await this.resolveCheckout(tracker, true);
      // Still resolving (git is slow or hung): decide on a later scan, not now,
      // or a worktree session outside repoRoot would be skipped for good.
      if (tracker.checkoutPending) continue;
      // A slug prefix can match a sibling repo ("app" vs "app-old"): the cwd decides.
      if (tracker.inRepo === false) {
        this.skipped.add(file);
        continue;
      }
      const saved = this.savedOverlays.get(tracker.agentId);
      if (saved) tracker.overlay = saved;
      this.sessions.set(file, tracker);
      this.log(`tracking ${tracker.agentId}`);
    }
  }

  /**
   * Re-resolve a session's checkout (root + HEAD) from its cwd, in the
   * background: every 30 s, and at once after a Bash call or a turn end. One
   * read in flight per session; requests made meanwhile share the next one.
   * `wait` (a new session) waits up to CHECKOUT_WAIT_MS for it (security review, Nov 2026: a hung git call in
   * checkout resolution stalled the whole daemon).
   */
  private async resolveCheckout(s: SessionTracker, wait = false): Promise<void> {
    const cwd = s.currentFacts.cwd;
    const resolve = this.opts.checkout;
    if (!resolve || !cwd) return;
    if (!s.checkoutPending) {
      const request = s.takeCheckoutRequest();
      const due = this.clock() - s.checkoutAt >= CHECKOUT_REFRESH_MS;
      if (request || due) {
        // An extra read that fails must not postpone the periodic one: that
        // one notices when a session's cwd has left this repo, and its card
        // must stop being published.
        if (due) s.checkoutAt = this.clock();
        const apply = (c: Checkout | undefined) => {
          if (request) s.applyRequestedCheckout(c, request);
          if (c) s.checkoutAt = this.clock();
          if (due) s.checkout = c;
        };
        s.checkoutPending = resolve(cwd)
          .then(apply, () => apply(undefined))
          .finally(() => {
            s.checkoutPending = undefined;
          });
      }
    }
    if (!wait || !s.checkoutPending) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      s.checkoutPending,
      new Promise<void>((r) => {
        timer = setTimeout(r, CHECKOUT_WAIT_MS);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
  }

  private async discover(): Promise<string[]> {
    // This checkout's slug dir, its subdirectories' (`<slug>-…`), and the same
    // for every other worktree of the repo.
    let roots = [this.opts.repoRoot];
    try {
      roots = [...new Set([...roots, ...((await this.opts.checkoutRoots?.()) ?? [])])];
    } catch {
      // git unavailable: this checkout only
    }
    let dirs: string[];
    try {
      dirs = (await readdir(this.opts.projectsDir)).filter((d) =>
        roots.some((root) => isProjectDirFor(d, root)),
      );
    } catch {
      return [];
    }
    const out: string[] = [];
    const cutoff = this.clock() - ACTIVE_SESSION_MS;
    for (const d of dirs) {
      const dir = join(this.opts.projectsDir, d);
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith(".jsonl")) continue;
        const file = join(dir, name);
        if (this.sessions.has(file)) continue;
        try {
          if ((await stat(file)).mtimeMs >= cutoff) out.push(file);
        } catch {
          // raced with a delete
        }
      }
    }
    return out;
  }

  private preview(s: SessionTracker): void {
    const out = s.render(s.publisher.seq, new Date(this.clock()));
    const text = out.ok ? out.json : `blocked: ${out.reason}`;
    if (this.lastPreview.get(s.agentId) === text) return;
    this.lastPreview.set(s.agentId, text);
    this.log(`dry run, would push ${s.agentId}: ${text}`);
  }

  /**
   * The exact cards this daemon would push right now, without pushing:
   * "Preview what will be pushed" (§2.3), the consent step before sync is
   * enabled. Each card has been through the full pipeline (redaction,
   * Budgeter, egress gate); a blocked card comes back with its reason.
   */
  async previewCards(): Promise<
    { agentId: string; transcript: string; json?: string; reason?: string }[]
  > {
    await this.scan();
    const out: { agentId: string; transcript: string; json?: string; reason?: string }[] = [];
    for (const s of await this.updateSessions()) {
      if (s.inRepo !== true) continue;
      // The preview must be what would be pushed, git.landed and files included.
      if (this.opts.pushes) s.detectPushes(this.opts.pushes);
      await s.pushesSettled();
      this.collectChanges(s);
      await s.changesSettled();
      this.collectChanges(s);
      const r = s.render(s.publisher.seq, new Date(this.clock()));
      out.push({
        agentId: s.agentId,
        transcript: s.file,
        ...(r.ok ? { json: r.json } : { reason: r.reason }),
      });
    }
    return out;
  }

  buildView(): ViewFile {
    const serverNow = this.poller.serverNow();
    const agents: ViewFile["agents"] = {};
    for (const [id, entry] of Object.entries(this.poller.view.agents)) {
      agents[id] = {
        card: entry.card,
        ageSeconds: ageSeconds(entry.card, serverNow),
        stale: isStale(entry.card, serverNow, this.pollInterval),
      };
    }
    const fetchedAt = this.poller.fetchedAt;
    return {
      v: 1,
      repoId: this.opts.repoId,
      fetchedAt: fetchedAt === undefined ? null : new Date(fetchedAt).toISOString(),
      serverOffsetMs: serverNow - this.clock(),
      pollIntervalMs: this.pollInterval,
      ownAgentIds: [...this.sessions.values()].map((s) => s.agentId).sort(),
      agents,
    };
  }

  private async writeFiles(force: boolean): Promise<void> {
    const now = this.clock();
    if (!force && !this.viewDirty && now - this.lastViewAt < VIEW_REFRESH_MS) return;
    this.viewDirty = false;
    this.lastViewAt = now;
    await writeJsonAtomic(this.viewPath, this.buildView());
    const local: LocalFile = { v: 1, sessions: {} };
    // Untracked sessions keep their seq floor until well past the 30-day GC.
    for (const [id, s] of this.savedSessions) {
      const pushed = s.lastPushedAt ? Date.parse(s.lastPushedAt) : Number.NaN;
      if (!Number.isNaN(pushed) && now - pushed < LOCAL_SEQ_KEEP_MS) local.sessions[id] = s;
    }
    for (const s of this.sessions.values()) {
      local.sessions[s.agentId] = {
        transcript: s.file,
        seq: s.publisher.seq,
        lastPushedAt:
          s.publisher.lastPushedAt === undefined
            ? null
            : new Date(s.publisher.lastPushedAt).toISOString(),
        claims: s.overlay.claims,
        notes: s.overlay.notes,
      };
    }
    await writeJsonAtomic(this.localPath, local);
  }

  /**
   * Fold als-mcp's outbox entries into their session's overlay (§2.5:
   * claim_paths / release_paths / post_note), then push as a HIGH event.
   * Entries for a session we don't track yet wait, up to ORPHAN_ENTRY_MS.
   */
  private async drainOutbox(): Promise<void> {
    const { entries, rejected } = await readOutbox(this.opts.stateDir);
    if (rejected)
      this.log(`outbox: dropped ${rejected} invalid entr${rejected === 1 ? "y" : "ies"}`);
    const now = this.clock();
    for (const { file, entry } of entries) {
      const session = [...this.sessions.values()].find((s) =>
        s.agentId.endsWith(`--${entry.sid8}`),
      );
      if (!session) {
        if (now - Date.parse(entry.at) > ORPHAN_ENTRY_MS) {
          this.log(`outbox: dropped a ${entry.op} for an untracked session`);
          await rm(file, { force: true });
        }
        continue;
      }
      const before = session.overlay;
      session.overlay = applyEntry(before, entry, now);
      if (entry.op === "claim") {
        // At most MAX_CLAIMS per card: say so when the soonest-expiring had to go.
        const kept = new Set(session.overlay.claims.map((c) => c.glob));
        const live = before.claims.filter((c) => Date.parse(c.until) > now).map((c) => c.glob);
        const dropped = [...new Set([...live, ...entry.globs])].filter((g) => !kept.has(g));
        if (dropped.length)
          this.log(
            `outbox: ${session.agentId} is over the claim limit; dropped ${dropped.length} claim(s) expiring soonest`,
          );
      }
      session.publisher.mark("HIGH", now);
      this.viewDirty = true; // local.json carries the overlay
      await rm(file, { force: true });
      this.log(`outbox: ${entry.op} applied to ${session.agentId}`);
    }
  }

  /**
   * The rate-budget and cost lines both the CLI and the extension log (the
   * "metrics show calls/hr" deliverable). A poll that finds a change costs 2
   * GitHub requests (ref + tree); 304s are free. The remaining-limit figure is
   * the token's, which other tools may share.
   */
  metricsLines(): string[] {
    const h = this.callsPerHour();
    const rl = this.metered.rateLimit();
    const billable = (h.poll - h.poll304) * 2 + h.blob + h.write + h.delete;
    const lines = [
      `calls in the last hour: ${h.poll} polls (${h.poll304} free 304s), ${h.blob} blobs, ` +
        `${h.write} writes (${h.conflict} conflicts), ${h.delete} deletes (${h.deleteConflict} left alone), ${h.error} errors` +
        `${h.gated ? `, ${h.gated} held back by a rate limit` : ""}; ` +
        `~${billable} rate-limited requests by this daemon; GitHub limit ${rl.remaining}/${rl.limit} left for the token (shared with anything else using it)`,
    ];
    if (this.opts.tier2) {
      const t = this.tier2Metrics();
      lines.push(
        `tier-2 since start: ${t.calls} calls (${t.failures} failed), ${t.inputTokens} in / ${t.outputTokens} out tokens, ~$${t.costUsd.toFixed(4)}`,
      );
    }
    return lines;
  }

  /** Tier-2 calls since start, with token totals and cost at Haiku list prices. */
  tier2Metrics() {
    const s = this.tier2Stats;
    return { ...s, costUsd: tier2CostUsd(s.inputTokens, s.outputTokens) };
  }

  /** Calls in the last hour, for the status line. */
  callsPerHour(): CallsPerHour {
    return this.metered.perHour();
  }
}
