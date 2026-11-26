import { execFileSync } from "node:child_process";
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { ensureStateDir, readJson, writeJsonAtomic } from "../daemon/state.js";

// Which Claude Code session an als-mcp server belongs to — docs/ARCHITECTURE.md
// §2.5 (review, Nov 2026). The server's CLAUDE_CODE_SESSION_ID is fixed when
// Claude Code spawns it, so after /clear (a new session id, a new transcript)
// it named the old session. The SessionStart hook knows the current id; it
// records it under the Claude Code process it runs for, and als-mcp, a child
// of that same process, looks itself up there.
//
// Process identity is (pid, start time): a pid alone can be reused after the
// process exits, and a stale record would hand a new session someone else's id.

export interface ProcInfo {
  ppid: number;
  /** Process start time as `ps -o lstart` prints it. */
  started: string;
  /** Command name (basename). */
  comm: string;
}
export type ProcLookup = (pid: number) => ProcInfo | undefined;

export interface AgentProcess {
  pid: number;
  started: string;
}

/** Records live under the repo's state dir; pruned after this long. */
export const AGENT_SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const DIR = "agent-sessions";
/** Hook commands run through a shell; Claude Code is the first ancestor that isn't one. */
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "fish", "ksh", "env", "login"]);
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f-]{1,64}$/i;

/** `ps` lookup (macOS and Linux). Undefined on any failure; never throws. */
export const psLookup: ProcLookup = (pid) => {
  try {
    const out = execFileSync("ps", ["-o", "ppid=,lstart=,comm=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
    }).trim();
    // "  123 Mon Nov 23 18:32:13 2026 /usr/local/bin/claude"
    const m = /^(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.+)$/.exec(out);
    if (!m) return undefined;
    const comm = (m[3] as string).split("/").pop() ?? "";
    return { ppid: Number(m[1]), started: m[2] as string, comm: comm.replace(/^-/, "") };
  } catch {
    return undefined;
  }
};

/** The Claude Code process a hook runs for: its first ancestor that isn't a shell. */
export function hookAgentProcess(lookup: ProcLookup, hookPid: number): AgentProcess | undefined {
  let pid = lookup(hookPid)?.ppid;
  for (let i = 0; i < 4 && pid !== undefined && pid > 1; i++) {
    const info = lookup(pid);
    if (!info) return undefined;
    if (!SHELLS.has(info.comm)) return { pid, started: info.started };
    pid = info.ppid;
  }
  return undefined;
}

/**
 * An MCP server's nearest ancestors (its parent first). Claude Code starts
 * servers directly or through a wrapper (npx, node), so a few levels are
 * enough, and few enough that two sessions under one editor never meet at
 * the editor's process.
 */
export function nearestAncestors(lookup: ProcLookup, pid: number, max = 3): AgentProcess[] {
  const out: AgentProcess[] = [];
  let next = lookup(pid)?.ppid;
  while (out.length < max && next !== undefined && next > 1) {
    const info = lookup(next);
    if (!info) break;
    out.push({ pid: next, started: info.started });
    next = info.ppid;
  }
  return out;
}

/** SessionStart hook: remember which session this Claude Code process is running now. */
export async function recordAgentSession(
  stateDir: string,
  proc: AgentProcess,
  sessionId: string,
  now: number,
): Promise<void> {
  if (!SESSION_ID.test(sessionId)) return;
  const dir = join(stateDir, DIR);
  await ensureStateDir(dir);
  await writeJsonAtomic(join(dir, `${proc.pid}.json`), {
    v: 1,
    pid: proc.pid,
    started: proc.started,
    sessionId: sessionId.toLowerCase(),
    at: new Date(now).toISOString(),
  });
  try {
    for (const name of await readdir(dir)) {
      const file = join(dir, name);
      if (now - (await stat(file)).mtimeMs > AGENT_SESSION_MAX_AGE_MS)
        await rm(file, { force: true });
    }
  } catch {
    // best effort
  }
}

/** als-mcp: the session id the SessionStart hook recorded for one of these processes, nearest first. */
export async function recordedAgentSession(
  stateDir: string,
  ancestors: readonly AgentProcess[],
): Promise<string | undefined> {
  for (const a of ancestors) {
    const raw = (await readJson(join(stateDir, DIR, `${a.pid}.json`))) as
      | { v?: unknown; pid?: unknown; started?: unknown; sessionId?: unknown }
      | undefined;
    if (
      raw?.v === 1 &&
      raw.pid === a.pid &&
      raw.started === a.started &&
      typeof raw.sessionId === "string" &&
      SESSION_ID.test(raw.sessionId)
    )
      return raw.sessionId;
  }
  return undefined;
}
