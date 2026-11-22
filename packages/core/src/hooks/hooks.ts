import { join } from "node:path";
import { z } from "zod";
import { checkConflicts, type ToolContext, teamStatus } from "../teamview/tools.js";
import { loadView } from "../teamview/view.js";

// Claude Code hooks — docs/ARCHITECTURE.md §2.5 "Making it live". Teammate
// awareness without relying on the agent to remember to ask:
//   SessionStart → `als status --brief`: the framed team summary goes into
//                  the new session's context.
//   PreToolUse on Edit|Write|MultiEdit|NotebookEdit → `als check`: if a
//                  teammate is editing or has claimed the file, the model gets
//                  a heads-up.
//
// Both answer with `hookSpecificOutput.additionalContext` and NOTHING else.
// In particular `als check` never sets `permissionDecision`: "allow" would
// skip the user's permission prompt, and a conflict warning must never
// approve an edit. (Claude Code 2.1.312's schema has both fields optional and
// independent.) Teammate text keeps the same untrusted-data framing as
// als-mcp. A hook never fails the session: any problem means "say nothing".

/** Hook stdin (the subset we use). Unknown fields are ignored. */
export const HookInput = z.looseObject({
  session_id: z.string().optional(),
  cwd: z.string().optional(),
  hook_event_name: z.string().optional(),
  source: z.string().optional(),
  tool_name: z.string().optional(),
  tool_input: z.record(z.string(), z.unknown()).optional(),
});
export type HookInput = z.infer<typeof HookInput>;

/** Stay well under Claude Code's 10,000-character cap on additionalContext. */
export const MAX_HOOK_CONTEXT = 8_000;

export function parseHookInput(raw: string): HookInput | undefined {
  try {
    const r = HookInput.safeParse(JSON.parse(raw));
    return r.success ? r.data : undefined;
  } catch {
    return undefined;
  }
}

const SESSION_ID = /^([0-9a-f]{8})[0-9a-f-]*$/i;

async function context(
  stateDir: string,
  input: HookInput,
  repoRoot: string,
  now: number,
): Promise<ToolContext> {
  const view = await loadView(join(stateDir, "view.json"), now);
  const sid8 = SESSION_ID.exec(input.session_id ?? "")?.[1]?.toLowerCase();
  const self =
    view.ok && sid8 ? view.ownAgentIds.find((id) => id.endsWith(`--${sid8}`)) : undefined;
  return { view, self, now, repoRoot };
}

/** SessionStart: the framed list of active teammate agents, or undefined when there's nothing to say. */
export async function sessionStartContext(opts: {
  stateDir: string;
  input: HookInput;
  now: number;
}): Promise<string | undefined> {
  const ctx = await context(opts.stateDir, opts.input, "", opts.now);
  if (!ctx.view.ok) return undefined; // daemon not set up for this repo: stay quiet
  const r = teamStatus(ctx, false);
  if (r.isError || !r.matches) return undefined;
  const intro =
    "Agent Live Share: what teammates' coding agents in this repository are doing (from the agent-sync branch).";
  const outro =
    "Before editing files a teammate is working on, call check_conflicts (als MCP server); get_team_status refreshes this list.";
  const full = `${intro}\n${r.text}\n${outro}`;
  if (full.length <= MAX_HOOK_CONTEXT) return full;
  // Never cut inside the framed block: fall back to a count.
  return `${intro}\n${r.matches} teammate agents are active; the list is too long to include. Call get_team_status (als MCP server) to see it.`;
}

/** PreToolUse: a heads-up when a teammate is on the file about to be edited, else undefined. */
export async function preToolUseContext(opts: {
  stateDir: string;
  input: HookInput;
  repoRoot: string;
  now: number;
}): Promise<string | undefined> {
  const ti = opts.input.tool_input ?? {};
  const path =
    typeof ti.file_path === "string"
      ? ti.file_path
      : typeof ti.notebook_path === "string"
        ? ti.notebook_path
        : undefined;
  if (!path) return undefined;
  const ctx = await context(opts.stateDir, opts.input, opts.repoRoot, opts.now);
  if (!ctx.view.ok) return undefined;
  const r = checkConflicts(ctx, [path]);
  if (r.isError || !r.matches) return undefined;
  const text = `Agent Live Share heads-up: a teammate's agent is working on this file. This is advisory and the edit has not been blocked; consider coordinating first (post_note, or ask the user).\n${r.text}`;
  return text.length <= MAX_HOOK_CONTEXT ? text : undefined;
}

/** The JSON a hook prints on stdout. */
export function hookOutput(
  event: "SessionStart" | "PreToolUse",
  additionalContext: string,
): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext } });
}
