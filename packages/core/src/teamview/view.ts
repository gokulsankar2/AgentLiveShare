import { readFile } from "node:fs/promises";
import { AgentCard } from "../schema.js";
import { ageSeconds, isStale } from "../sync/merge.js";

// Reads the daemon's view.json (docs/ARCHITECTURE.md §1.3). als-mcp never
// talks to GitHub: the daemon is the only process that syncs (§1.1 #3).
// Cards are re-validated here even though the daemon validated them: the
// file is just JSON on disk, and teammate content is untrusted either way.

/** If the daemon hasn't rewritten view.json in this long, warn that it may not be running. */
export const DAEMON_SILENT_MS = 2 * 60_000;
const DEFAULT_POLL_MS = 10_000;

export interface AgentView {
  card: AgentCard;
  ageSeconds: number;
  stale: boolean;
}

export type LoadedView =
  | {
      ok: true;
      repoId: string;
      /** Local time of the daemon's last successful poll, if any. */
      fetchedAt: number | undefined;
      /** The daemon polled recently enough to trust the view as live. */
      daemonFresh: boolean;
      ownAgentIds: string[];
      agents: AgentView[];
      /** Entries dropped because they failed validation. */
      invalid: number;
    }
  | { ok: false; reason: "missing" | "invalid" };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export async function loadView(path: string, now: number): Promise<LoadedView> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch (err) {
    return {
      ok: false,
      reason: (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "invalid",
    };
  }
  if (!isRecord(raw) || raw.v !== 1 || !isRecord(raw.agents))
    return { ok: false, reason: "invalid" };

  const offset = Number.isFinite(raw.serverOffsetMs) ? (raw.serverOffsetMs as number) : 0;
  const poll =
    Number.isFinite(raw.pollIntervalMs) && (raw.pollIntervalMs as number) > 0
      ? (raw.pollIntervalMs as number)
      : DEFAULT_POLL_MS;
  const serverNow = now + offset;
  const fetched = typeof raw.fetchedAt === "string" ? Date.parse(raw.fetchedAt) : Number.NaN;
  const fetchedAt = Number.isNaN(fetched) ? undefined : fetched;

  const agents: AgentView[] = [];
  let invalid = 0;
  for (const [id, entry] of Object.entries(raw.agents)) {
    const parsed = isRecord(entry) ? AgentCard.safeParse(entry.card) : undefined;
    if (!parsed?.success || parsed.data.agentId !== id) {
      invalid++;
      continue;
    }
    const card = parsed.data;
    agents.push({
      card,
      ageSeconds: ageSeconds(card, serverNow),
      stale: isStale(card, serverNow, poll),
    });
  }
  agents.sort((a, b) => (a.card.agentId < b.card.agentId ? -1 : 1));
  const own = Array.isArray(raw.ownAgentIds)
    ? raw.ownAgentIds.filter((x): x is string => typeof x === "string")
    : [];
  return {
    ok: true,
    repoId: typeof raw.repoId === "string" ? raw.repoId : "",
    fetchedAt,
    daemonFresh: fetchedAt !== undefined && now - fetchedAt < DAEMON_SILENT_MS,
    ownAgentIds: own,
    agents,
    invalid,
  };
}
