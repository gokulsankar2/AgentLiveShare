import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { claudeProjectSlug } from "@als/core";

// Session identity — docs/ARCHITECTURE.md §2.5. Claude Code sets
// CLAUDE_CODE_SESSION_ID in the MCP server's environment (Week-1 spike). Use
// it when a matching transcript exists; the env var can go stale if the
// session id changes under a live server (/clear, resume), so otherwise fall
// back to the MVP rule: the most recently written transcript in this
// project's slug directory.

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f-]+$/i;

export interface IdentityDeps {
  env: Record<string, string | undefined>;
  /** Where Claude Code was started (CLAUDE_PROJECT_DIR, else cwd). */
  projectDir: string;
  /** `~/.claude/projects`. */
  projectsDir: string;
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
