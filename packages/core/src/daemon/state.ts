import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { normalizePath } from "../paths.js";

// Local daemon state — docs/ARCHITECTURE.md §1.3. Never synced.
//   ~/.agent-live-share/<repoId>/local.json   per-session seq bookkeeping
//   ~/.agent-live-share/<repoId>/view.json    merged teammate cards (read by als-mcp)
//   ~/.agent-live-share/<repoId>/daemon.lock  pid + heartbeat: one daemon per repo per machine

export const LOCK_STALE_MS = 30_000;

/** Default state root; `repoId` is `github.com/<owner>/<repo>` (lower-cased). */
export function defaultStateDir(repoId: string, home = homedir()): string {
  return join(home, ".agent-live-share", ...repoId.split("/"));
}

/** Claude Code's project directory name for a cwd: every non-alphanumeric becomes "-". */
export function claudeProjectSlug(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

/** A Windows slug starts with its drive ("C--Users-…"); a POSIX one with "-". */
const WINDOWS_SLUG = /^[A-Za-z]--/;

/**
 * Whether a project directory belongs to `root` or one of its subdirectories
 * (`<slug>-…`). Windows slugs compare ignoring case: git says `C:/…` where VS
 * Code may start Claude Code in `c:\…`. A match only makes the transcript a
 * candidate; the session's own cwd decides.
 */
export function isProjectDirFor(dirName: string, root: string): boolean {
  let slug = claudeProjectSlug(normalizePath(root));
  let dir = dirName;
  if (WINDOWS_SLUG.test(slug)) {
    slug = slug.toLowerCase();
    dir = dir.toLowerCase();
  }
  return dir === slug || dir.startsWith(`${slug}-`);
}

/**
 * Write via a temp file + rename, so a reader (als-mcp) never sees a
 * half-written file. Files are private to the user (0600).
 */
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  try {
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

export async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
}

export async function ensureStateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
}

export interface LockInfo {
  pid: number;
  heartbeatAt: number;
  /** Random per-process token: tells our lock from a recycled pid's. */
  owner: string;
}

export type LockResult = { ok: true; lock: DaemonLock } | { ok: false; holder: LockInfo };

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * `daemon.lock`: one daemon per repo per machine (§4 #7). A lock whose pid is
 * dead, or whose heartbeat is older than LOCK_STALE_MS, is taken over.
 */
export class DaemonLock {
  private constructor(
    readonly path: string,
    readonly owner: string,
    private readonly clock: () => number,
  ) {}

  static async acquire(dir: string, clock: () => number = Date.now): Promise<LockResult> {
    const path = join(dir, "daemon.lock");
    const owner = randomBytes(8).toString("hex");
    const info: LockInfo = { pid: process.pid, heartbeatAt: clock(), owner };
    try {
      await writeFile(path, JSON.stringify(info), { flag: "wx", mode: 0o600 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const held = (await readJson(path)) as Partial<LockInfo> | undefined;
      const fresh =
        held &&
        typeof held.pid === "number" &&
        typeof held.heartbeatAt === "number" &&
        clock() - held.heartbeatAt < LOCK_STALE_MS &&
        pidAlive(held.pid);
      if (fresh) return { ok: false, holder: held as LockInfo };
      await writeJsonAtomic(path, info); // take over a dead or stale lock
    }
    // Re-read: if two daemons took over at once, only the last writer owns it.
    const now = (await readJson(path)) as Partial<LockInfo> | undefined;
    if (now?.owner !== owner) return { ok: false, holder: now as LockInfo };
    return { ok: true, lock: new DaemonLock(path, owner, clock) };
  }

  /** Refresh the heartbeat. Returns false if another daemon has taken the lock. */
  async heartbeat(): Promise<boolean> {
    const held = (await readJson(this.path)) as Partial<LockInfo> | undefined;
    if (held?.owner !== this.owner) return false;
    await writeJsonAtomic(this.path, {
      pid: process.pid,
      heartbeatAt: this.clock(),
      owner: this.owner,
    });
    return true;
  }

  async release(): Promise<void> {
    const held = (await readJson(this.path)) as Partial<LockInfo> | undefined;
    if (held?.owner === this.owner) await rm(this.path, { force: true });
  }
}
