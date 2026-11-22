import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { RedactConfig } from "../redact/redact.js";
import {
  type AgentCard,
  type Claim,
  Claim as ClaimSchema,
  type Note,
  Note as NoteSchema,
} from "../schema.js";
import { ageSeconds, isStale } from "../sync/merge.js";
import { type CallsPerHour, MeteredTransport } from "../sync/metrics.js";
import { Poller } from "../sync/poller.js";
import type { SyncTransport } from "../sync/transport.js";
import { applyEntry, ORPHAN_ENTRY_MS, type Overlay, readOutbox } from "./outbox.js";
import { SessionTracker, sid8FromFile } from "./session.js";
import {
  claudeProjectSlug,
  DaemonLock,
  ensureStateDir,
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
  redact?: RedactConfig;
  /** Build cards and poll, but never push. */
  dryRun?: boolean;
  /** The editor window is focused: poll every 10s even with no active local session (§2.4). */
  focused?: () => boolean;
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
  /** Current poll interval, so readers compute `stale` the same way (§2.5). */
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
  private pollInterval = 10_000;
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
        for (const s of this.sessions.values()) if (s.agentId === id) s.publisher.reconcile(sha);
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
    const saved = (await readJson(this.localPath)) as LocalFile | undefined;
    if (saved?.v === 1 && saved.sessions && typeof saved.sessions === "object") {
      for (const [id, s] of Object.entries(saved.sessions)) {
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
    await this.writeFiles(true).catch(() => {});
    await this.lock?.release();
    this.lock = undefined;
  }

  /** One pass of the daemon loop. Never throws for transport problems. */
  async tick(): Promise<void> {
    const now = this.clock();
    if (this.lock && now >= this.nextHeartbeatAt) {
      this.nextHeartbeatAt = now + HEARTBEAT_INTERVAL_MS;
      if (!(await this.lock.heartbeat())) {
        this.log("another daemon took over the lock; stopping");
        throw new Error("lock lost");
      }
    }
    if (now >= this.nextScanAt) {
      this.nextScanAt = now + SCAN_INTERVAL_MS;
      await this.scan();
    }
    await this.drainOutbox();

    let localActive = false;
    for (const s of this.sessions.values()) {
      try {
        await s.update();
      } catch {
        continue; // file vanished or unreadable; try again next tick
      }
      if (s.inRepo !== true) continue;
      if (this.clock() - s.lastGrowthAt < ACTIVE_SESSION_MS) localActive = true;
      if (this.opts.dryRun) {
        this.preview(s);
        continue;
      }
      const r = await s.publisher.tick();
      if (r.pushed) {
        this.viewDirty = true;
        this.log(`pushed ${s.agentId} seq ${r.seq} (${r.reason})`);
      } else if (r.why === "blocked" || r.why === "read_only") {
        this.log(`not pushing ${s.agentId}: ${r.why}${r.detail ? ` (${r.detail})` : ""}`);
      }
    }

    if (this.clock() >= this.nextPollAt) {
      const r = await this.poller.poll();
      if (r.ok && r.changed) {
        this.viewDirty = true;
        // Our own cards come back through the poll too; only teammates are news.
        const own = new Set([...this.sessions.values()].map((s) => s.agentId));
        for (const id of r.updated) if (!own.has(id)) this.log(`teammate update: ${id}`);
        for (const id of r.removed) if (!own.has(id)) this.log(`teammate removed: ${id}`);
      } else if (!r.ok && r.why !== "backoff") {
        this.log(`poll failed: ${r.why}${r.detail ? ` (${r.detail})` : ""}`);
      }
      const ctx = { focused: this.opts.focused?.() ?? false, localActive };
      this.pollInterval = this.poller.nextDelay({ ...ctx });
      this.nextPollAt = this.clock() + this.pollInterval;
    }
    await this.writeFiles(false);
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
        ...(this.opts.redact ? { redact: this.opts.redact } : {}),
        ...(this.opts.random ? { random: this.opts.random } : {}),
        ...(this.opts.sleep ? { sleep: this.opts.sleep } : {}),
      });
      try {
        await tracker.update(); // whole file: rebuilds facts exactly
      } catch {
        continue;
      }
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

  private async discover(): Promise<string[]> {
    const slug = claudeProjectSlug(this.opts.repoRoot);
    let dirs: string[];
    try {
      dirs = (await readdir(this.opts.projectsDir)).filter(
        (d) => d === slug || d.startsWith(`${slug}-`),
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
    for (const s of this.sessions.values()) {
      try {
        await s.update();
      } catch {
        continue;
      }
      if (s.inRepo !== true) continue;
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
      session.overlay = applyEntry(session.overlay, entry, now);
      session.publisher.mark("HIGH", now);
      this.viewDirty = true; // local.json carries the overlay
      await rm(file, { force: true });
      this.log(`outbox: ${entry.op} applied to ${session.agentId}`);
    }
  }

  /** Calls in the last hour, for the status line. */
  callsPerHour(): CallsPerHour {
    return this.metered.perHour();
  }
}
