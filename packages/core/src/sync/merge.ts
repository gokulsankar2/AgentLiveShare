import { isValidClaimGlob, MAX_CLAIM_TTL_MINUTES } from "../daemon/outbox.js";
import { matchesClaimGlob } from "../redact/glob.js";
import { AgentCard, type Claim, SCHEMA_VERSION } from "../schema.js";
import { agentIdFromPath } from "./transport.js";

// Merger — docs/ARCHITECTURE.md §2.4 (reader side). The merged view is a map
// of LWW registers ordered by `seq` (a state-based CRDT): a card is accepted
// only if its seq beats everything seen for that agent, so stale reads and
// out-of-order fetches can never move the view backwards.
//
// Everything read from the sync branch is untrusted: any collaborator can
// write any file there. Cards are size-capped, parsed, schema-validated, and
// must live at the path their agentId names, with an agentId their owner
// login prefixes, so one file can't overwrite or impersonate another agent.

/** Cards are ≤1536 bytes; anything far bigger is not a card. */
export const MAX_REMOTE_CARD_BYTES = 4096;
/** Claims and staleness tolerate this much clock skew (§2.4). */
export const SKEW_TOLERANCE_MS = 2 * 60_000;
/** A card is stale after 2 poll intervals + this long without an update (§2.5). */
export const STALE_GRACE_MS = 10 * 60_000;

export type RemoteCardResult =
  | { ok: true; card: AgentCard }
  | {
      ok: false;
      reason:
        | "not_a_card_path"
        | "too_large"
        | "not_json"
        | "unknown_version"
        | "invalid"
        | "mismatch";
    };

/**
 * `serverNow` (the poller's estimate of the server clock): a card dated
 * further in the future than the skew tolerance is re-dated to now, so it
 * ages, goes stale and gets GC'd like any other (security review, Nov 2026:
 * a far-future updatedAt never went stale, and its claims always passed the
 * since ≤ updatedAt check).
 */
export function parseRemoteCard(
  path: string,
  content: string,
  serverNow?: number,
): RemoteCardResult {
  const agentId = agentIdFromPath(path);
  if (!agentId) return { ok: false, reason: "not_a_card_path" };
  if (Buffer.byteLength(content, "utf8") > MAX_REMOTE_CARD_BYTES) {
    return { ok: false, reason: "too_large" };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    return { ok: false, reason: "not_json" };
  }
  // Readers ignore unknown majors (§1.4) rather than treating them as errors.
  if (typeof raw === "object" && raw !== null && (raw as { v?: unknown }).v !== SCHEMA_VERSION) {
    return { ok: false, reason: "unknown_version" };
  }
  const parsed = AgentCard.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: "invalid" };
  let card = parsed.data;
  if (serverNow !== undefined && Date.parse(card.updatedAt) > serverNow + SKEW_TOLERANCE_MS)
    card = { ...card, updatedAt: new Date(serverNow).toISOString() };
  if (card.agentId !== agentId || !card.agentId.startsWith(`${card.owner.login}--`)) {
    return { ok: false, reason: "mismatch" };
  }
  return {
    ok: true,
    card: { ...card, claims: card.claims.filter((c) => plausibleClaim(c, card)) },
  };
}

/**
 * The writer-side claim rules, re-checked on read: any collaborator can write
 * a card, and a claim with an ancient `since` and a far-future `until` would
 * otherwise win every path, forever (review, Nov 2026). A claim must be a
 * valid repo-relative glob, last at most the 120-min TTL, and not start after
 * the card was written (each with the ±2 min skew tolerance).
 */
export function plausibleClaim(claim: Claim, card: Pick<AgentCard, "updatedAt">): boolean {
  const since = Date.parse(claim.since);
  const until = Date.parse(claim.until);
  const updated = Date.parse(card.updatedAt);
  return (
    isValidClaimGlob(claim.glob) &&
    until - since <= MAX_CLAIM_TTL_MINUTES * 60_000 + SKEW_TOLERANCE_MS &&
    since <= updated + SKEW_TOLERANCE_MS
  );
}

export interface ViewEntry {
  card: AgentCard;
  blobSha: string;
  /** Local clock when this version was accepted. */
  receivedAt: number;
}

export interface MergedView {
  agents: Record<string, ViewEntry>;
  /**
   * Highest seq (and the updatedAt of that card) for agents whose file has
   * gone (GC'd). Without it, a stale read that still lists the file would
   * re-add an older seq.
   */
  tombstones: Record<string, Tombstone>;
}

export interface Tombstone {
  seq: number;
  /** ms since epoch of the removed card's updatedAt. */
  updatedAt: number;
}

export function emptyView(): MergedView {
  return { agents: {}, tombstones: {} };
}

/** Highest seq this view has accepted for `agentId` (-1 if none). */
export function seqFloor(view: MergedView, agentId: string): number {
  return Math.max(view.agents[agentId]?.card.seq ?? -1, view.tombstones[agentId]?.seq ?? -1);
}

/**
 * LWW-by-seq merge. Returns the same view object when the card is not newer.
 * A live entry needs a strictly greater seq. A tombstone accepts an equal seq:
 * a stale read that briefly dropped the file must not hide the agent until
 * its next push, and re-adding the same seq never moves the view backwards.
 *
 * A tombstone also accepts a lower seq when the card was written after the
 * removed one (beyond the skew tolerance): GC only deletes cards days old, so
 * this is the same session resumed later (or on another machine) that
 * restarted its seq, never a stale read of the deleted file, which carries
 * the old updatedAt (review, Nov 2026).
 */
export function mergeCard(
  view: MergedView,
  card: AgentCard,
  blobSha: string,
  receivedAt: number,
): { view: MergedView; accepted: boolean } {
  const cached = view.agents[card.agentId];
  const tomb = view.tombstones[card.agentId];
  const stale = cached
    ? card.seq <= cached.card.seq
    : tomb !== undefined &&
      card.seq < tomb.seq &&
      !(Date.parse(card.updatedAt) > tomb.updatedAt + SKEW_TOLERANCE_MS);
  if (stale) return { view, accepted: false };
  const { [card.agentId]: _gone, ...tombstones } = view.tombstones;
  return {
    view: { agents: { ...view.agents, [card.agentId]: { card, blobSha, receivedAt } }, tombstones },
    accepted: true,
  };
}

/** Forget an agent whose file was deleted, keeping its seq as a floor. */
export function removeAgent(view: MergedView, agentId: string): MergedView {
  const entry = view.agents[agentId];
  if (!entry) return view;
  const { [agentId]: _gone, ...agents } = view.agents;
  return {
    agents,
    tombstones: {
      ...view.tombstones,
      [agentId]: {
        seq: Math.max(entry.card.seq, seqFloor(view, agentId)),
        updatedAt: Date.parse(entry.card.updatedAt),
      },
    },
  };
}

/** Age against the server clock (Date header), never the local one. */
export function ageSeconds(card: AgentCard, serverNow: number): number {
  const updated = Date.parse(card.updatedAt);
  if (Number.isNaN(updated)) return Number.POSITIVE_INFINITY;
  return Math.max(0, Math.round((serverNow - updated) / 1000));
}

/**
 * Stale = no update for 2 poll intervals + 10 min (+ skew tolerance). Derived
 * from age, not self-reported status: a laptop that went to sleep still says
 * "active" (§4 #12).
 */
export function isStale(card: AgentCard, serverNow: number, pollIntervalMs: number): boolean {
  return (
    ageSeconds(card, serverNow) * 1000 > 2 * pollIntervalMs + STALE_GRACE_MS + SKEW_TOLERANCE_MS
  );
}

export interface ClaimEntry {
  agentId: string;
  claim: Claim;
}

/** Earliest `since` wins; ties go to the lexically smaller agentId (§2.4). Locale-independent. */
export function compareClaims(a: ClaimEntry, b: ClaimEntry): number {
  const d = Date.parse(a.claim.since) - Date.parse(b.claim.since);
  if (d !== 0) return d;
  return a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0;
}

/** Unexpired claims (with skew tolerance) on `path`, winner first. Identical on every reader. */
export function claimsOn(view: MergedView, path: string, now: number): ClaimEntry[] {
  const out: ClaimEntry[] = [];
  for (const { card } of Object.values(view.agents)) {
    for (const claim of card.claims) {
      if (Date.parse(claim.until) + SKEW_TOLERANCE_MS <= now) continue;
      if (matchesClaimGlob(path, claim.glob)) out.push({ agentId: card.agentId, claim });
    }
  }
  return out.sort(compareClaims);
}
