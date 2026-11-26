import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { claudeProjectSlug } from "@als/core";

// Session identity — docs/ARCHITECTURE.md §2.5. In order:
//   1. the session id the SessionStart hook recorded for the Claude Code
//      process this server runs under (current after /clear or a resume:
//      review, Nov 2026);
//   2. CLAUDE_CODE_SESSION_ID from the server's environment (Week-1 spike),
//      fixed when the server was spawned, so stale after /clear;
//   3. the MVP rule: the most recently written transcript in this project's
//      slug directory.
// Each one only counts when its transcript exists.

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f-]+$/i;

export interface IdentityDeps {
  env: Record<string, string | undefined>;
  /** Where Claude Code was started (CLAUDE_PROJECT_DIR, else cwd). */
  projectDir: string;
  /** `~/.claude/projects`. */
  projectsDir: string;
  /** The session id the SessionStart hook recorded for this server's Claude Code process. */
  recordedSession?: () => Promise<string | undefined>;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** The 8-hex session prefix of the Claude Code session this server belongs to, if it can tell. */
export async function currentSid8(deps: IdentityDeps): Promise<string | undefined> {
  const dir = join(deps.projectsDir, claudeProjectSlug(deps.projectDir));
  const recorded = await deps.recordedSession?.().catch(() => undefined);
  if (recorded && SESSION_ID.test(recorded) && (await exists(join(dir, `${recorded}.jsonl`)))) {
    return recorded.slice(0, 8).toLowerCase();
  }
  const sid = deps.env.CLAUDE_CODE_SESSION_ID;
  if (sid && SESSION_ID.test(sid) && (await exists(join(dir, `${sid}.jsonl`)))) {
    return sid.slice(0, 8).toLowerCase();
  }
  let newest: { name: string; mtime: number } | undefined;
  try {
    for (const name of await readdir(dir)) {
      if (!name.endsWith(".jsonl") || !SESSION_ID.test(name.slice(0, -6))) continue;
      const mtime = (await stat(join(dir, name))).mtimeMs;
      if (!newest || mtime > newest.mtime) newest = { name, mtime };
    }
  } catch {
    return undefined;
  }
  return newest?.name.slice(0, 8).toLowerCase();
}

/** This session's agentId, if the daemon on this machine publishes it. */
export function selfAgentId(
  ownAgentIds: readonly string[],
  sid8: string | undefined,
): string | undefined {
  if (!sid8) return undefined;
  return ownAgentIds.find((id) => id.endsWith(`--${sid8}`));
}
