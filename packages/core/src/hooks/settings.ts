import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeJsonAtomic } from "../daemon/state.js";

// Installing the hooks — Week-4 decision: they go into the repo's
// `.claude/settings.local.json` (per user, not shared), not the committed
// `.claude/settings.json` the spec names, because the CLI isn't published and
// its path only exists on this machine. Merging never touches anything else in
// the file; our entries are recognised by a marker argument.

export const HOOK_MARKER = "--als-hook";
export const SESSION_START_MATCHER = "startup|resume|clear|compact";
export const EDIT_TOOLS_MATCHER = "Edit|Write|MultiEdit|NotebookEdit";
/** Hooks block the session while they run (SessionStart, a prompt, before or after a tool call). */
export const STATUS_TIMEOUT_S = 15;
export const CHECK_TIMEOUT_S = 10;
export const UPDATES_TIMEOUT_S = 10;

/** Head Start (§2.6) is installed and removed on its own, so it has its own marker. */
export const HEADSTART_MARKER = "--head-start-hook";
/** One fetch, one push and now and then a clean-up, each limited to 5 s. */
export const HEADSTART_TIMEOUT_S = 20;

export class HooksSettingsError extends Error {
  override name = "HooksSettingsError";
}

export function shellQuote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;
}

export interface HookCommands {
  status: string;
  check: string;
  /**
   * UserPromptSubmit and PostToolUse (stdin names the event): teammates' agents
   * that finished or started since this session last heard.
   */
  updates: string;
}

/** `node <als.js> status --brief --repo <owner/name> --als-hook`, and the same for `check` and `updates`. */
export function alsHookCommands(alsScript: string, repo: string, node = "node"): HookCommands {
  const base = [node, alsScript].map(shellQuote).join(" ");
  const tail = `--repo ${shellQuote(repo)} ${HOOK_MARKER}`;
  return {
    status: `${base} status --brief ${tail}`,
    check: `${base} check ${tail}`,
    updates: `${base} updates ${tail}`,
  };
}

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isOurs = (h: unknown, marker: string) =>
  isRecord(h) && typeof h.command === "string" && h.command.includes(marker);

/** Remove our hook entries from one event's matcher groups, dropping groups left empty. */
function withoutOurs(groups: unknown, marker = HOOK_MARKER): unknown[] {
  if (!Array.isArray(groups)) return [];
  return groups.flatMap((g) => {
    if (!isRecord(g) || !Array.isArray(g.hooks)) return [g];
    const hooks = g.hooks.filter((h) => !isOurs(h, marker));
    if (hooks.length === g.hooks.length) return [g];
    return hooks.length ? [{ ...g, hooks }] : [];
  });
}

function checkShape(settings: unknown): Json {
  if (settings === undefined) return {};
  if (!isRecord(settings)) throw new HooksSettingsError("settings file is not a JSON object");
  if (settings.hooks !== undefined && !isRecord(settings.hooks)) {
    throw new HooksSettingsError('"hooks" in the settings file is not an object');
  }
  return settings;
}

/** Add (or replace) the Agent Live Share hooks, leaving every other setting and hook as it was. */
export function mergeAlsHooks(settings: unknown, cmds: HookCommands): Json {
  const s = checkShape(settings);
  const hooks: Json = { ...((s.hooks as Json | undefined) ?? {}) };
  hooks.SessionStart = [
    ...withoutOurs(hooks.SessionStart),
    {
      matcher: SESSION_START_MATCHER,
      hooks: [{ type: "command", command: cmds.status, timeout: STATUS_TIMEOUT_S }],
    },
  ];
  hooks.PreToolUse = [
    ...withoutOurs(hooks.PreToolUse),
    {
      matcher: EDIT_TOOLS_MATCHER,
      hooks: [{ type: "command", command: cmds.check, timeout: CHECK_TIMEOUT_S }],
    },
  ];
  // UserPromptSubmit takes no matcher.
  hooks.UserPromptSubmit = [
    ...withoutOurs(hooks.UserPromptSubmit),
    { hooks: [{ type: "command", command: cmds.updates, timeout: UPDATES_TIMEOUT_S }] },
  ];
  // The same command after every tool call (no matcher means all tools).
  hooks.PostToolUse = [
    ...withoutOurs(hooks.PostToolUse),
    { hooks: [{ type: "command", command: cmds.updates, timeout: UPDATES_TIMEOUT_S }] },
  ];
  return { ...s, hooks };
}

/** Added to Head Start's command for the hook that runs in the background. */
export const WATCH_FLAG = "--watch";

/**
 * Add (or replace) Head Start's hooks (§2.6): at the prompt, after git commands
 * (it acts on pushes), and in the background after whatever changes files.
 * Leaves everything else as it was.
 */
export function mergeHeadStartHook(settings: unknown, command: string): Json {
  const s = checkShape(settings);
  const hooks: Json = { ...((s.hooks as Json | undefined) ?? {}) };
  hooks.UserPromptSubmit = [
    ...withoutOurs(hooks.UserPromptSubmit, HEADSTART_MARKER),
    { hooks: [{ type: "command", command, timeout: HEADSTART_TIMEOUT_S }] },
  ];
  hooks.PostToolUse = [
    ...withoutOurs(hooks.PostToolUse, HEADSTART_MARKER),
    {
      matcher: "Bash",
      // Any git command inside a longer one matches too.
      hooks: [{ type: "command", if: "Bash(git *)", command, timeout: HEADSTART_TIMEOUT_S }],
    },
    {
      matcher: `Bash|${EDIT_TOOLS_MATCHER}`,
      // The agent doesn't wait for it, and hears what it says at its next step.
      hooks: [{ type: "command", command: `${command} ${WATCH_FLAG}`, async: true }],
    },
  ];
  return { ...s, hooks };
}

/** Remove the hooks with this marker, by default the Agent Live Share ones (and any event left with no groups). */
export function removeAlsHooks(settings: unknown, marker = HOOK_MARKER): Json {
  const s = checkShape(settings);
  if (!s.hooks) return s;
  const hooks: Json = {};
  for (const [event, groups] of Object.entries(s.hooks as Json)) {
    const kept = withoutOurs(groups, marker);
    if (kept.length) hooks[event] = kept;
  }
  const { hooks: _old, ...rest } = s;
  return Object.keys(hooks).length ? { ...rest, hooks } : rest;
}

export const LOCAL_SETTINGS = join(".claude", "settings.local.json");

async function readSettings(path: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  try {
    return JSON.parse(raw);
  } catch {
    // Never overwrite a file we can't read back: the user's settings would be lost.
    throw new HooksSettingsError(`${path} is not valid JSON; fix it or remove it first`);
  }
}

async function rewriteSettings(repoRoot: string, change: (settings: unknown) => Json) {
  const path = join(repoRoot, LOCAL_SETTINGS);
  const changed = change(await readSettings(path));
  await mkdir(join(repoRoot, ".claude"), { recursive: true });
  await writeJsonAtomic(path, changed);
  return path;
}

/** Write the hooks into `<repoRoot>/.claude/settings.local.json`. Returns the file's path. */
export const installHooks = (repoRoot: string, cmds: HookCommands): Promise<string> =>
  rewriteSettings(repoRoot, (s) => mergeAlsHooks(s, cmds));
export const installHeadStartHook = (repoRoot: string, command: string): Promise<string> =>
  rewriteSettings(repoRoot, (s) => mergeHeadStartHook(s, command));

export async function uninstallHooks(
  repoRoot: string,
  marker = HOOK_MARKER,
): Promise<string | undefined> {
  const path = join(repoRoot, LOCAL_SETTINGS);
  const current = await readSettings(path);
  if (current === undefined) return undefined;
  await writeJsonAtomic(path, removeAlsHooks(current, marker));
  return path;
}
