import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { isAbsolutePath } from "../paths.js";
import { type Claim, Claim as ClaimSchema, type Note } from "../schema.js";
import { readJson, writeJsonAtomic } from "./state.js";

// The outbox — docs/ARCHITECTURE.md §1.1 #3 and §2.5. als-mcp never pushes:
// claim_paths / release_paths / post_note drop one small JSON file each into
// `<stateDir>/outbox/`, and the daemon folds them into that session's card
// (claims, notes) and pushes. File-based IPC: no ports, nothing to secure
// beyond the user's own 0700 state directory.
//
// The daemon still validates every entry: it's a file on disk, and a note's
// text ends up on a shared branch (after redaction and the egress gate).

export const OUTBOX_DIR = "outbox";
export const MAX_ENTRY_BYTES = 4096;
/** Entries for a session the daemon never starts tracking are dropped after this long. */
export const ORPHAN_ENTRY_MS = 10 * 60_000;
export const MAX_CLAIMS = 5;
export const MAX_NOTES = 3;
export const MAX_CLAIM_TTL_MINUTES = 120;

let writeSeq = 0;

const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/** A claim glob: repo-relative, no `..` segments, nothing that escapes the repo. */
export function isValidClaimGlob(glob: string): boolean {
  if (!glob || glob.length > 200 || /[\s\\]/.test(glob)) return false;
  // "C:/…" is absolute too, and so is a bare drive.
  if (glob.startsWith("/") || isAbsolutePath(glob)) return false;
  return !glob.split("/").some((seg) => seg === ".." || seg === "");
}

const Glob = z.string().refine(isValidClaimGlob, "invalid claim glob");

export const OutboxEntry = z.discriminatedUnion("op", [
  z.object({
    v: z.literal(1),
    sid8: z.string().regex(/^[0-9a-f]{8}$/),
    at: z.iso.datetime({ offset: true }),
    op: z.literal("claim"),
    globs: z.array(Glob).min(1).max(MAX_CLAIMS),
    ttlMinutes: z.number().int().min(1).max(MAX_CLAIM_TTL_MINUTES),
  }),
  z.object({
    v: z.literal(1),
    sid8: z.string().regex(/^[0-9a-f]{8}$/),
    at: z.iso.datetime({ offset: true }),
    op: z.literal("release"),
    /** Omitted: release every claim. */
    globs: z.array(Glob).max(MAX_CLAIMS).optional(),
  }),
  z.object({
    v: z.literal(1),
    sid8: z.string().regex(/^[0-9a-f]{8}$/),
    at: z.iso.datetime({ offset: true }),
    op: z.literal("note"),
    text: z.string().trim().min(1).max(200),
    to: z.union([z.literal("*"), z.string().regex(GITHUB_LOGIN)]),
  }),
]);
export type OutboxEntry = z.infer<typeof OutboxEntry>;

/** Per-session additions to the Tier-1 card that only als-mcp can make. */
export interface Overlay {
  claims: Claim[];
  notes: Note[];
}

export function emptyOverlay(): Overlay {
  return { claims: [], notes: [] };
}

/** Drop expired claims. */
export function pruneOverlay(o: Overlay, now: number): Overlay {
  const claims = o.claims.filter((c) => Date.parse(c.until) > now);
  return claims.length === o.claims.length ? o : { ...o, claims };
}

/**
 * Apply one entry. Re-claiming a glob extends `until` but keeps the original
 * `since`, so a renewal never loses its place in the claim order (§2.4), for
 * at most the 120-min TTL from `since`: after that a re-claim starts over
 * with a new `since` (security review, Nov 2026: endless renewals kept an
 * old `since` winning forever, and readers drop a claim spanning more than
 * the TTL anyway). At most MAX_CLAIMS: the ones expiring soonest are dropped first.
 */
export function applyEntry(overlay: Overlay, entry: OutboxEntry, now: number): Overlay {
  const o = pruneOverlay(overlay, now);
  const nowIso = new Date(now).toISOString();
  switch (entry.op) {
    case "claim": {
      const until = new Date(now + entry.ttlMinutes * 60_000).toISOString();
      const claims = [...o.claims];
      for (const glob of entry.globs) {
        const i = claims.findIndex((c) => c.glob === glob);
        const held = i >= 0 ? (claims[i] as Claim) : undefined;
        const cap = held ? Date.parse(held.since) + MAX_CLAIM_TTL_MINUTES * 60_000 : Number.NaN;
        if (held && cap > now) {
          const renewed = Math.min(now + entry.ttlMinutes * 60_000, cap);
          claims[i] = { ...held, until: new Date(renewed).toISOString() };
        } else if (held) claims[i] = { glob, since: nowIso, until };
        else claims.push({ glob, since: nowIso, until });
      }
      claims.sort((a, b) => Date.parse(b.until) - Date.parse(a.until));
      return { ...o, claims: claims.slice(0, MAX_CLAIMS) };
    }
    case "release": {
      if (!entry.globs) return { ...o, claims: [] };
      const drop = new Set(entry.globs);
      return { ...o, claims: o.claims.filter((c) => !drop.has(c.glob)) };
    }
    case "note":
      return {
        ...o,
        notes: [...o.notes, { to: entry.to, text: entry.text, at: nowIso }].slice(-MAX_NOTES),
      };
  }
}

/** Write one entry (als-mcp side). Atomic, so the daemon never reads half a file. */
export async function writeOutboxEntry(stateDir: string, entry: OutboxEntry): Promise<string> {
  const dir = join(stateDir, OUTBOX_DIR);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // Sortable name: entries apply in the order they were written. The
  // per-process sequence keeps two writes in the same millisecond in order
  // (a claim immediately followed by a release must not apply reversed).
  const seq = (writeSeq++).toString().padStart(9, "0");
  const name = `${Date.now().toString().padStart(15, "0")}-${seq}-${randomBytes(4).toString("hex")}.json`;
  const path = join(dir, name);
  await writeJsonAtomic(path, OutboxEntry.parse(entry));
  return path;
}

export interface DrainedEntry {
  file: string;
  entry: OutboxEntry;
}

/**
 * Read pending entries (daemon side), oldest first. Invalid or oversized
 * files are deleted. Valid entries are returned, and the caller deletes each
 * one it applies (or that's been orphaned too long).
 */
export async function readOutbox(
  stateDir: string,
  opts: { removeInvalid?: boolean } = {},
): Promise<{ entries: DrainedEntry[]; rejected: number }> {
  const dir = join(stateDir, OUTBOX_DIR);
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return { entries: [], rejected: 0 };
  }
  const entries: DrainedEntry[] = [];
  let rejected = 0;
  for (const name of names) {
    const file = join(dir, name);
    try {
      if ((await stat(file)).size > MAX_ENTRY_BYTES) throw new Error("too large");
      const parsed = OutboxEntry.safeParse(JSON.parse(await readFile(file, "utf8")));
      if (!parsed.success) throw new Error("invalid");
      entries.push({ file, entry: parsed.data });
    } catch {
      rejected++;
      if (opts.removeInvalid !== false) await rm(file, { force: true });
    }
  }
  return { entries, rejected };
}

/**
 * The claim globs a session holds as the daemon will see them: its claims
 * in local.json with the session's queued outbox entries applied. For
 * als-mcp's claim limit, which the published card alone gets wrong while a
 * claim is still on its way (review, Nov 2026). Undefined when the daemon
 * has nothing for this session. Read-only: never removes an entry.
 */
export async function localClaims(
  stateDir: string,
  sid8: string,
  now: number,
): Promise<string[] | undefined> {
  const local = (await readJson(join(stateDir, "local.json"))) as
    | { sessions?: Record<string, { claims?: unknown }> }
    | undefined;
  let overlay: Overlay | undefined;
  for (const [id, s] of Object.entries(local?.sessions ?? {})) {
    if (!id.endsWith(`--${sid8}`) || !Array.isArray(s?.claims)) continue;
    const claims = s.claims.flatMap((c) => {
      const r = ClaimSchema.safeParse(c);
      return r.success ? [r.data] : [];
    });
    overlay = { claims, notes: [] };
  }
  const { entries } = await readOutbox(stateDir, { removeInvalid: false });
  for (const { entry } of entries) {
    if (entry.sid8 !== sid8 || entry.op === "note") continue;
    overlay = applyEntry(overlay ?? emptyOverlay(), entry, now);
  }
  return overlay && pruneOverlay(overlay, now).claims.map((c) => c.glob);
}
