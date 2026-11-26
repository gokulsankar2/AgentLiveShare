import type { ToolContext, ToolResult } from "@als/core";
import { isValidClaimGlob, MAX_CLAIMS, type OutboxEntry } from "@als/core";

// The als-mcp tools that change your own card — docs/ARCHITECTURE.md §2.5.
// They never push: each drops one entry in the daemon's outbox, and the
// daemon folds it into this session's card (claims are advisory; notes are
// redacted and egress-gated like every other card field) and pushes.

export interface WriteContext extends ToolContext {
  /** This session's 8-hex id, if known. Entries are addressed by it. */
  sid8: string | undefined;
  /**
   * This session's claims as the daemon holds them (local.json plus queued
   * outbox entries), which the published card may not show yet.
   */
  localClaims?: readonly string[];
  write: (entry: OutboxEntry) => Promise<void>;
}

const NO_SESSION: ToolResult = {
  text: "Can't tell which Claude Code session this is (no CLAUDE_CODE_SESSION_ID and no transcript found), so nothing was queued.",
  isError: true,
};

function pending(ctx: WriteContext, what: string): ToolResult {
  const lines = [
    `${what} The als daemon adds it to your card and publishes it, usually within ~15 s.`,
  ];
  if (!ctx.view.ok || !ctx.view.daemonFresh) {
    lines.push(
      "Warning: the als daemon doesn't seem to be running for this repo; it will be published when the daemon next runs (or dropped after 10 min).",
    );
  }
  return { text: lines.join("\n") };
}

/**
 * Claims this session holds or has queued. The published card alone lags
 * (review, Nov 2026: two quick claim_paths calls passed the check against the
 * card, and the daemon then dropped the extras without telling anyone).
 */
function ownClaims(ctx: WriteContext): string[] {
  const local = ctx.localClaims ?? [];
  if (!ctx.view.ok || !ctx.self) return [...local];
  const me = ctx.view.agents.find((a) => a.card.agentId === ctx.self);
  const published = (me?.card.claims ?? [])
    .filter((c) => Date.parse(c.until) > ctx.now)
    .map((c) => c.glob);
  // The daemon's copy is newer whenever it has one (a release isn't published yet).
  return ctx.localClaims ? [...local] : published;
}

export async function claimPaths(
  ctx: WriteContext,
  globs: readonly string[],
  ttlMinutes: number,
): Promise<ToolResult> {
  if (!ctx.sid8) return NO_SESSION;
  const bad = globs.filter((g) => !isValidClaimGlob(g));
  if (bad.length) {
    return {
      text: `Not valid repo-relative globs (no absolute paths, \`..\`, backslashes or spaces): ${bad.join(", ")}`,
      isError: true,
    };
  }
  const unique = [...new Set(globs)];
  const total = new Set([...ownClaims(ctx), ...unique]).size;
  if (total > MAX_CLAIMS) {
    return {
      text: `A card holds at most ${MAX_CLAIMS} claims; this would make ${total}. Release some first (release_paths).`,
      isError: true,
    };
  }
  await ctx.write({
    v: 1,
    sid8: ctx.sid8,
    at: new Date(ctx.now).toISOString(),
    op: "claim",
    globs: unique,
    ttlMinutes,
  });
  return pending(
    ctx,
    `Queued a claim on ${unique.join(", ")} for ${ttlMinutes} min. Claims are advisory: teammates see a warning, not a block.`,
  );
}

export async function releasePaths(
  ctx: WriteContext,
  globs: readonly string[] | undefined,
): Promise<ToolResult> {
  if (!ctx.sid8) return NO_SESSION;
  if (globs?.some((g) => !isValidClaimGlob(g)))
    return { text: "Not valid claim globs.", isError: true };
  await ctx.write({
    v: 1,
    sid8: ctx.sid8,
    at: new Date(ctx.now).toISOString(),
    op: "release",
    ...(globs?.length ? { globs: [...new Set(globs)] } : {}),
  });
  return pending(
    ctx,
    globs?.length ? `Queued release of ${globs.join(", ")}.` : "Queued release of all your claims.",
  );
}

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export async function postNote(
  ctx: WriteContext,
  text: string,
  to: string | undefined,
): Promise<ToolResult> {
  if (!ctx.sid8) return NO_SESSION;
  const body = text.trim();
  if (!body) return { text: "The note is empty.", isError: true };
  const recipient = to ?? "*";
  if (recipient !== "*" && !LOGIN.test(recipient)) {
    return { text: '`to` must be a GitHub login or "*".', isError: true };
  }
  await ctx.write({
    v: 1,
    sid8: ctx.sid8,
    at: new Date(ctx.now).toISOString(),
    op: "note",
    text: body,
    to: recipient,
  });
  return pending(
    ctx,
    `Queued a note to ${recipient === "*" ? "all teammates" : recipient}. Everyone with access to the repo can read it; secrets and personal data are redacted before it's published, and your card keeps only the 3 newest notes.`,
  );
}
