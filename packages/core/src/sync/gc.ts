import { type MergedView, SKEW_TOLERANCE_MS } from "./merge.js";
import { agentPath } from "./transport.js";

// GC of old cards — docs/ARCHITECTURE.md §2.4 "History and GC":
//   - owners delete their own `ended` cards after 7 days;
//   - any daemon may delete cards whose updatedAt is older than 30 days.
// Pure planning; the daemon runs the plan with CAS deletes (a card that
// changed since we read it belongs to a live agent, and the delete conflicts).
// Ages use the server clock plus the ±2 min skew tolerance, so a writer whose
// clock runs ahead never gets its card deleted early.

export const OWN_ENDED_GC_MS = 7 * 24 * 60 * 60_000;
export const ABANDONED_GC_MS = 30 * 24 * 60 * 60_000;
/** Bound the writes one run can make (each delete is a commit). */
export const MAX_GC_PER_RUN = 10;

export interface GcCandidate {
  agentId: string;
  path: string;
  /** The blob sha we saw: the delete's CAS guard. */
  blobSha: string;
  reason: "own_ended" | "abandoned";
}

export function planGc(
  view: MergedView,
  opts: {
    /** This daemon's GitHub login: whose `ended` cards it may clean up. */
    login: string;
    serverNow: number;
    /** agentIds this daemon is tracking right now: never touched. */
    protect: ReadonlySet<string>;
  },
): GcCandidate[] {
  const out: (GcCandidate & { age: number })[] = [];
  for (const [agentId, entry] of Object.entries(view.agents)) {
    if (opts.protect.has(agentId)) continue;
    const updated = Date.parse(entry.card.updatedAt);
    if (Number.isNaN(updated)) continue;
    const age = opts.serverNow - updated - SKEW_TOLERANCE_MS;
    const own = entry.card.owner.login.toLowerCase() === opts.login.toLowerCase();
    let reason: GcCandidate["reason"] | undefined;
    if (age > ABANDONED_GC_MS) reason = "abandoned";
    else if (own && entry.card.status === "ended" && age > OWN_ENDED_GC_MS) reason = "own_ended";
    if (reason)
      out.push({ agentId, path: agentPath(agentId), blobSha: entry.blobSha, reason, age });
  }
  return out
    .sort((a, b) => b.age - a.age)
    .slice(0, MAX_GC_PER_RUN)
    .map(({ age: _age, ...c }) => c);
}
