import { z } from "zod";
import { assertValidRedactConfig, type RedactConfig } from "../redact/redact.js";

// Team redaction config — docs/ARCHITECTURE.md §2.3 layer 5. Lives on the
// sync branch at `.agents/config.json`, so any collaborator can write it:
// it's untrusted input. Size-capped, schema-checked, and every extra pattern
// must be in the Week-1 safe regex subset. An invalid config FAILS CLOSED:
// the daemon pushes nothing until it's fixed (§2.3: "a pattern outside the
// subset fails closed"). The redactor's own guards (allowlist entries ≥8
// chars and whole-token only; built-in never-sync paths that can't be
// switched off) still apply on top.

export const TEAM_CONFIG_PATH = ".agents/config.json";
export const MAX_TEAM_CONFIG_BYTES = 16 * 1024;

const TeamConfigSchema = z.looseObject({
  v: z.literal(1).optional(),
  extraPatterns: z.array(z.string()).max(50).optional(),
  allowlist: z.array(z.string()).max(200).optional(),
  neverSyncPaths: z.array(z.string().min(1).max(200)).max(200).optional(),
});

export type TeamConfigState =
  /** No `.agents/config.json` on the branch. */
  | { kind: "none" }
  | { kind: "ok"; config: RedactConfig; blobSha: string }
  | { kind: "invalid"; reason: string; blobSha: string };

export function parseTeamConfig(
  content: string,
): { ok: true; config: RedactConfig } | { ok: false; reason: string } {
  if (Buffer.byteLength(content, "utf8") > MAX_TEAM_CONFIG_BYTES)
    return { ok: false, reason: "too large" };
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    return { ok: false, reason: "not valid JSON" };
  }
  const parsed = TeamConfigSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: "doesn't match the config schema" };
  const { extraPatterns, allowlist, neverSyncPaths } = parsed.data;
  const config: RedactConfig = {
    ...(extraPatterns ? { extraPatterns } : {}),
    ...(allowlist ? { allowlist } : {}),
    ...(neverSyncPaths ? { neverSyncPaths } : {}),
  };
  try {
    assertValidRedactConfig(config);
  } catch {
    return { ok: false, reason: "an extraPatterns entry is outside the safe regex subset" };
  }
  return { ok: true, config };
}

/** Local config plus the team's: every list is the union. */
export function mergeRedactConfig(
  base: RedactConfig | undefined,
  team: RedactConfig | undefined,
): RedactConfig {
  const join = (a?: readonly string[], b?: readonly string[]) => [...(a ?? []), ...(b ?? [])];
  return {
    extraPatterns: join(base?.extraPatterns, team?.extraPatterns),
    allowlist: join(base?.allowlist, team?.allowlist),
    neverSyncPaths: join(base?.neverSyncPaths, team?.neverSyncPaths),
  };
}
