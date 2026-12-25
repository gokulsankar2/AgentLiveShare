import { join } from "node:path";
import {
  Daemon,
  type GitHubRepoRef,
  gitCheckouts,
  LockLostError,
  parseGitHubRemote,
  type RateLimitInfo,
  type SyncTransport,
  type Tier2Summarizer,
  TransportUnavailableError,
  type ViewFile,
} from "@als/core";

// The extension's brain — docs/ARCHITECTURE.md §3 (Week 3). Hosts the sync
// daemon for the open repo and decides what the UI shows. It never imports
// `vscode`: every editor effect goes through Host, so this is unit-tested
// with plain fakes and extension.ts stays thin glue.
//
// Consent (§4 #11): nothing syncs until the user has looked at the exact card
// (Preview Card) and enabled sync for this workspace. That choice lives in
// workspace state on this machine, never in a committed file. Pause is global.

export const TICK_MS = 1000;
/** A follower (another window or a CLI daemon holds the lock) re-reads view.json this often. */
export const FOLLOW_MS = 5_000;
/** …and tries to take over the lock this often (a dead holder goes stale after 30s). */
export const ELECTION_MS = 30_000;
export const HEAD_REFRESH_MS = 30_000;
/** How often the syncing window writes calls/hr (and Tier-2 cost) to the Output channel. */
export const METRICS_LOG_MS = 10 * 60_000;

export const ENABLED_KEY = "agentLiveShare.enabled";
export const PAUSED_KEY = "agentLiveShare.paused";

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const SHA = /^[0-9a-f]{7,40}$/;
/** git config-driven helpers off: the repo is the user's, but cheap insurance. */
const SAFE_GIT = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];

export interface GitHubAccount {
  token: string;
  login: string;
}

export interface Disposable {
  dispose(): void;
}

export interface Host {
  /** The first workspace folder, if any. */
  workspaceRoot: string | undefined;
  /** Run git without a shell; trimmed stdout, or undefined on any failure. */
  git(args: string[], cwd: string): Promise<string | undefined>;
  /** VS Code's GitHub session with `repo` scope. `interactive` may prompt the user to sign in. */
  githubAccount(interactive: boolean): Promise<GitHubAccount | undefined>;
  getState<T>(key: string, scope: "workspace" | "global"): T | undefined;
  setState(key: string, value: unknown, scope: "workspace" | "global"): Promise<void>;
  makeTransport(repo: GitHubRepoRef, token: string): SyncTransport;
  stateDir(repoId: string): string;
  projectsDir: string;
  readView(path: string): Promise<ViewFile | undefined>;
  every(ms: number, fn: () => void): Disposable;
  /** The editor window has focus (polls faster, §2.4). */
  focused(): boolean;
  /** The opt-in Tier-2 summarizer, or undefined when it's off or has no credentials. */
  tier2(): Tier2Summarizer | undefined;
  clock(): number;
  log(msg: string): void;
  /** Tell the user something they should act on (a VS Code warning). */
  warn?(msg: string): void;
}

export type Mode =
  | { kind: "no-repo"; why: string }
  | { kind: "off" }
  | { kind: "needs-sign-in" }
  | { kind: "paused" }
  | { kind: "running" }
  /** Another window or a CLI daemon holds the repo's lock; we show its view.json. */
  | { kind: "follower"; holderPid: number | undefined }
  | { kind: "error"; why: string };

export interface PreviewCard {
  agentId: string;
  transcript: string;
  json?: string;
  reason?: string;
}

/** A transport that refuses everything: Preview never touches the network. */
class OfflineTransport implements SyncTransport {
  async readIndex(): Promise<never> {
    throw new TransportUnavailableError("preview is offline");
  }
  async readBlob(): Promise<never> {
    throw new TransportUnavailableError("preview is offline");
  }
  async writeFile(): Promise<never> {
    throw new TransportUnavailableError("preview is offline");
  }
  rateLimit(): RateLimitInfo {
    return { remaining: 0, limit: 0, resetAt: 0 };
  }
}

export class Controller {
  mode: Mode = { kind: "no-repo", why: "not initialised" };
  repo: GitHubRepoRef | undefined;
  repoRoot: string | undefined;
  view: ViewFile | undefined;
  private daemon: Daemon | undefined;
  /** The daemon's and the follower's timers: replaced on every election. */
  private timers: Disposable[] = [];
  /** HEAD refresh: lives from start() to stop(), across re-elections. */
  private headTimer: Disposable | undefined;
  private head: string | undefined;
  /**
   * Bumped by every stop(). A start() or elect() still waiting on sign-in,
   * git or the lock gives up once it changes, so a Pause or Disable that
   * lands meanwhile wins (review, Nov 2026).
   */
  private generation = 0;
  /** Built (and its credentials checked) once per start, not per election. */
  private tier2: Tier2Summarizer | undefined;
  /** The tick in progress, if any: stop() waits for it so nothing writes state after stopping. */
  private ticking: Promise<void> | undefined;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly host: Host) {}

  onChange(fn: () => void): Disposable {
    this.listeners.add(fn);
    return { dispose: () => this.listeners.delete(fn) };
  }

  private changed(): void {
    for (const fn of this.listeners) fn();
  }

  private setMode(mode: Mode): void {
    this.mode = mode;
    this.changed();
  }

  get enabled(): boolean {
    return this.host.getState<boolean>(ENABLED_KEY, "workspace") === true;
  }

  get paused(): boolean {
    return this.host.getState<boolean>(PAUSED_KEY, "global") === true;
  }

  get stateDir(): string | undefined {
    return this.repo ? this.host.stateDir(this.repo.repoId) : undefined;
  }

  /** Find the repo and, if this workspace already opted in, start syncing (without prompting). */
  async init(): Promise<void> {
    const root = this.host.workspaceRoot;
    if (!root) return this.setMode({ kind: "no-repo", why: "no folder open" });
    const top = await this.host.git([...SAFE_GIT, "rev-parse", "--show-toplevel"], root);
    if (!top) return this.setMode({ kind: "no-repo", why: "not a git repository" });
    const origin = await this.host.git([...SAFE_GIT, "remote", "get-url", "origin"], top);
    const repo = origin ? parseGitHubRemote(origin) : undefined;
    if (!repo) return this.setMode({ kind: "no-repo", why: "origin is not a GitHub repository" });
    this.repoRoot = top;
    this.repo = repo;
    if (!this.enabled) return this.setMode({ kind: "off" });
    if (this.paused) return this.setMode({ kind: "paused" });
    await this.start(false);
  }

  private async refreshHead(): Promise<void> {
    if (!this.repoRoot) return;
    const h = await this.host.git([...SAFE_GIT, "rev-parse", "--short", "HEAD"], this.repoRoot);
    this.head = h && SHA.test(h) ? h : undefined;
  }

  private newDaemon(account: GitHubAccount | undefined, dryRun: boolean): Daemon {
    const repo = this.repo as GitHubRepoRef;
    return new Daemon({
      repoId: repo.repoId,
      repoRoot: this.repoRoot as string,
      login: account?.login ?? "you",
      transport:
        dryRun || !account ? new OfflineTransport() : this.host.makeTransport(repo, account.token),
      stateDir: this.host.stateDir(repo.repoId),
      projectsDir: this.host.projectsDir,
      head: () => this.head,
      ...(() => {
        const c = gitCheckouts(
          (args, cwd) => this.host.git([...SAFE_GIT, ...args], cwd),
          this.repoRoot as string,
        );
        const { checkout, checkoutRoots, pushes, changes } = c;
        return { checkout, checkoutRoots, pushes, changes };
      })(),
      focused: () => this.host.focused(),
      ...(!dryRun && this.tier2 ? { tier2: this.tier2 } : {}),
      clock: () => this.host.clock(),
      log: (m) => this.host.log(m),
      ...(dryRun ? { dryRun: true } : {}),
    });
  }

  /** The opt-in summarizer, if it's on and its credentials pass the up-front check. */
  private async buildTier2(): Promise<Tier2Summarizer | undefined> {
    const t = this.host.tier2();
    if (!t) return undefined;
    const check = (await t.check?.().catch(() => "unreachable" as const)) ?? "ok";
    if (check === "no_credentials") {
      const msg =
        "Agent Live Share: Tier-2 summaries are on but Anthropic rejected or found no credentials (ANTHROPIC_API_KEY or 'ant auth login'). Cards stay Tier 1.";
      this.host.log("tier-2: no usable Anthropic credentials; cards stay Tier 1");
      this.host.warn?.(msg);
      return undefined;
    }
    if (check === "unreachable")
      this.host.log(
        "tier-2: could not reach the Anthropic API to check credentials; trying anyway",
      );
    return t;
  }

  /**
   * The exact cards that would be pushed for this repo's recent Claude Code
   * sessions, rendered through the full pipeline, offline. Works before sync
   * is enabled: that's the point.
   */
  async preview(): Promise<PreviewCard[]> {
    if (!this.repo) return [];
    await this.refreshHead();
    const account = await this.host.githubAccount(false); // don't prompt just to preview
    return this.newDaemon(account, true).previewCards();
  }

  /** The user approved the preview: remember it for this workspace and start syncing. */
  async enable(): Promise<void> {
    if (!this.repo) return;
    const account = await this.host.githubAccount(true);
    if (!account) return this.setMode({ kind: "needs-sign-in" });
    await this.host.setState(ENABLED_KEY, true, "workspace");
    if (this.paused) return this.setMode({ kind: "paused" });
    await this.start(false, account);
  }

  async disable(): Promise<void> {
    await this.stop();
    await this.host.setState(ENABLED_KEY, false, "workspace");
    this.view = undefined;
    this.setMode({ kind: "off" });
  }

  /** Global pause: stop pushing everywhere. Teammates see this agent go stale. */
  async pause(): Promise<void> {
    await this.host.setState(PAUSED_KEY, true, "global");
    await this.stop();
    if (this.repo && this.enabled) this.setMode({ kind: "paused" });
  }

  async resume(): Promise<void> {
    await this.host.setState(PAUSED_KEY, false, "global");
    if (this.repo && this.enabled) await this.start(true);
  }

  /** Still the current start, and the user still wants sync on. */
  private live(gen: number): boolean {
    return gen === this.generation && this.enabled && !this.paused;
  }

  private async start(interactive: boolean, known?: GitHubAccount): Promise<void> {
    await this.stop();
    const gen = this.generation;
    const account = known ?? (await this.host.githubAccount(interactive));
    if (!this.live(gen)) return;
    if (!account) return this.setMode({ kind: "needs-sign-in" });
    if (!LOGIN.test(account.login))
      return this.setMode({ kind: "error", why: "GitHub login not recognised" });
    await this.refreshHead();
    const tier2 = await this.buildTier2();
    if (!this.live(gen)) return;
    this.tier2 = tier2;
    this.headTimer = this.host.every(HEAD_REFRESH_MS, () => void this.refreshHead());
    await this.elect(account, gen);
  }

  /** Become the daemon if the repo's lock is free; otherwise follow whoever holds it. */
  private async elect(account: GitHubAccount, gen: number): Promise<void> {
    if (!this.live(gen)) return;
    const daemon = this.newDaemon(account, false);
    let started: Awaited<ReturnType<Daemon["start"]>>;
    try {
      started = await daemon.start();
    } catch {
      if (!this.live(gen)) return;
      return this.setMode({ kind: "error", why: "cannot write the local state directory" });
    }
    if (!this.live(gen)) {
      // Paused or disabled while the lock was being taken: give it back.
      if (started.ok) await daemon.stop();
      return;
    }
    if (started.ok) {
      this.daemon = daemon;
      this.host.log(`syncing ${this.repoRoot} → ${this.repo?.owner}/${this.repo?.repo}:agent-sync`);
      this.timers.push(this.host.every(TICK_MS, () => void this.tick()));
      this.timers.push(this.host.every(METRICS_LOG_MS, () => this.logMetrics()));
      this.setMode({ kind: "running" });
      await this.tick();
      return;
    }
    this.setMode({ kind: "follower", holderPid: started.holder?.pid });
    await this.follow();
    const followTimer = this.host.every(FOLLOW_MS, () => void this.follow());
    const electTimer = this.host.every(ELECTION_MS, () => {
      if (this.mode.kind !== "follower" || gen !== this.generation) return;
      followTimer.dispose();
      electTimer.dispose();
      void this.elect(account, gen);
    });
    this.timers.push(followTimer, electTimer);
  }

  private async tick(): Promise<void> {
    if (!this.daemon || this.ticking) return;
    const run = this.tickOnce(this.daemon);
    this.ticking = run;
    try {
      await run;
    } finally {
      this.ticking = undefined;
    }
  }

  private async tickOnce(daemon: Daemon): Promise<void> {
    const gen = this.generation;
    try {
      await daemon.tick();
      this.view = daemon.buildView();
      this.changed();
    } catch (err) {
      if (!(err instanceof LockLostError)) {
        // Anything else (a state file that couldn't be written) is retried
        // next tick; only a lost lock hands over (review, Nov 2026).
        this.host.log(`tick failed (${err instanceof Error ? err.name : "error"}); retrying`);
        return;
      }
      // halt(), not stop(): stop() waits for this very tick. The HEAD timer
      // stays: it belongs to start(), not to this election.
      this.host.log("another daemon took over this repo; following it");
      const account = await this.host.githubAccount(false);
      await this.halt();
      if (account) await this.elect(account, gen);
    }
  }

  private async follow(): Promise<void> {
    const dir = this.stateDir;
    if (!dir) return;
    this.view = await this.host.readView(join(dir, "view.json"));
    this.changed();
  }

  async refresh(): Promise<void> {
    if (this.daemon) this.view = this.daemon.buildView();
    else if (this.mode.kind === "follower") await this.follow();
    this.changed();
  }

  /**
   * Stop syncing. Timers go first (no new ticks), then any tick in progress is
   * waited for, so no state file is written after this returns or after the
   * lock is released for another window to take over.
   */
  async stop(): Promise<void> {
    this.generation++;
    for (const t of this.timers) t.dispose();
    this.timers = [];
    this.headTimer?.dispose();
    this.headTimer = undefined;
    await this.ticking?.catch(() => {});
    this.logMetrics(); // final totals for the session's log
    await this.halt();
  }

  private async halt(): Promise<void> {
    for (const t of this.timers) t.dispose();
    this.timers = [];
    const d = this.daemon;
    this.daemon = undefined;
    if (d) await d.stop();
  }

  /** Write the daemon's calls/hr (and Tier-2 cost) lines to the log, when this window is the one syncing. */
  private logMetrics(): void {
    for (const line of this.daemon?.metricsLines() ?? []) this.host.log(line);
  }

  callsPerHour() {
    return this.daemon?.callsPerHour();
  }
}
