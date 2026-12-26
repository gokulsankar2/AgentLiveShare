import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  type AgentProcess,
  alsHookCommands,
  checkConflicts,
  defaultStateDir,
  HOOK_MARKER,
  type HookInput,
  hookAgentProcess,
  hookOutput,
  installHooks,
  LANDED_GIT_TIMEOUT_MS,
  loadView,
  parseHookInput,
  postToolUseContext,
  preToolUseContext,
  promptSubmitContext,
  psLookup,
  recordAgentSession,
  sessionStartContext,
  teamStatus,
  uninstallHooks,
} from "@als/core";
import { defaultIo, type Io, SAFE_GIT } from "./distill.js";

// `als status`, `als check` and `als hooks` — docs/ARCHITECTURE.md §2.5
// "Making it live" (Week 4). The first two run as Claude Code hooks (JSON on
// stdin, `hookSpecificOutput` on stdout) or by hand in a terminal.
// In hook mode they never fail the session: any problem means print nothing
// and exit 0.

export interface HookIo extends Io {
  /** All of stdin, or undefined when it's a terminal. */
  stdin: () => Promise<string | undefined>;
  clock?: () => number;
  /** The Claude Code process this hook runs for (injected in tests). */
  agentProcess?: () => AgentProcess | undefined;
}

/** PostToolUse input carries the tool's whole result, which can be large (images). */
const MAX_STDIN = 16 * 1024 * 1024;

/**
 * The stream's text, or undefined past `max` bytes. It's read to the end either
 * way, so Claude Code never writes into a closed pipe.
 */
export async function readCapped(
  stream: AsyncIterable<unknown>,
  max: number,
): Promise<string | undefined> {
  let chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += (chunk as Buffer).length;
    if (size > max) chunks = [];
    else chunks.push(chunk as Buffer);
  }
  return size > max ? undefined : Buffer.concat(chunks).toString("utf8");
}

export const hookIo: HookIo = {
  ...defaultIo,
  stdin: async () => (process.stdin.isTTY ? undefined : readCapped(process.stdin, MAX_STDIN)),
};

const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

const common = {
  repo: { type: "string" },
  "state-dir": { type: "string" },
  [HOOK_MARKER.slice(2)]: { type: "boolean" },
} as const;

function stateDirFrom(values: {
  repo?: string | undefined;
  "state-dir"?: string | undefined;
}): string | undefined {
  if (values["state-dir"]) return resolve(values["state-dir"]);
  if (values.repo && REPO_RE.test(values.repo))
    return defaultStateDir(`github.com/${values.repo}`.toLowerCase());
  return undefined;
}

async function readHookInput(io: HookIo): Promise<HookInput | undefined> {
  const raw = await io.stdin().catch(() => undefined);
  return raw ? parseHookInput(raw) : undefined;
}

function repoRootFor(io: HookIo, cwd: string | undefined): string {
  const start = cwd ?? io.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  return io.exec("git", [...SAFE_GIT, "rev-parse", "--show-toplevel"], start) ?? start;
}

/** git for the `landed` check: safety flags, no shell, a short timeout. */
const hookGit = (io: HookIo) => (args: string[], cwd: string) =>
  io.execAsync
    ? io.execAsync("git", [...SAFE_GIT, ...args], cwd, LANDED_GIT_TIMEOUT_MS)
    : Promise.resolve(io.exec("git", [...SAFE_GIT, ...args], cwd));

export const STATUS_USAGE =
  "Usage: als status [--brief] (--repo <owner/name> | --state-dir <dir>)\n";
export const CHECK_USAGE = "Usage: als check [<path>] (--repo <owner/name> | --state-dir <dir>)\n";
export const UPDATES_USAGE =
  "Usage: als updates --session <session-id> (--repo <owner/name> | --state-dir <dir>)\n" +
  "Runs as the UserPromptSubmit hook (teammates' agents that finished or started since this session last heard)\n" +
  "and the PostToolUse hook (mid-task: finished or pushed, and one early notice when a teammate starts).\n";

/** `als status --brief`: the SessionStart hook (or a team summary in a terminal). */
export async function statusCommand(argv: string[], io: HookIo = hookIo): Promise<number> {
  let values: Record<string, unknown>;
  try {
    values = parseArgs({
      args: argv,
      strict: true,
      options: { ...common, brief: { type: "boolean" } },
    }).values;
  } catch {
    io.stderr(STATUS_USAGE);
    return 2;
  }
  const stateDir = stateDirFrom(values as never);
  const clock = io.clock ?? Date.now;
  const input = await readHookInput(io);
  if (input?.hook_event_name || values[HOOK_MARKER.slice(2)]) {
    try {
      if (!stateDir || !input) return 0;
      // Tell this session's als-mcp which session it serves now (after
      // /clear its spawn-time CLAUDE_CODE_SESSION_ID is stale).
      if (input.session_id) {
        const proc = (io.agentProcess ?? (() => hookAgentProcess(psLookup, process.pid)))();
        if (proc)
          await recordAgentSession(stateDir, proc, input.session_id, clock()).catch(() => {});
      }
      const ctx = await sessionStartContext({ stateDir, input, now: clock() });
      if (ctx) io.stdout(`${hookOutput("SessionStart", ctx)}\n`);
    } catch {
      // a hook must never break session start
    }
    return 0;
  }
  if (!stateDir) {
    io.stderr(STATUS_USAGE);
    return 2;
  }
  const view = await loadView(join(stateDir, "view.json"), clock());
  const r = teamStatus(
    { view, self: undefined, now: clock(), repoRoot: process.cwd() },
    !values.brief,
  );
  (r.isError ? io.stderr : io.stdout)(`${r.text}\n`);
  return r.isError ? 1 : 0;
}

/** `als check`: the PreToolUse hook on edits (or a conflict check in a terminal). */
export async function checkCommand(argv: string[], io: HookIo = hookIo): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: true,
      options: { ...common },
    });
  } catch {
    io.stderr(CHECK_USAGE);
    return 2;
  }
  const { values, positionals } = parsed;
  const stateDir = stateDirFrom(values as never);
  const clock = io.clock ?? Date.now;
  const input = await readHookInput(io);
  if (input?.hook_event_name || values[HOOK_MARKER.slice(2)]) {
    try {
      if (!stateDir || !input) return 0;
      const repoRoot = repoRootFor(io, input.cwd);
      const ctx = await preToolUseContext({ stateDir, input, repoRoot, now: clock() });
      if (ctx) io.stdout(`${hookOutput("PreToolUse", ctx)}\n`);
    } catch {
      // a hook must never block or break an edit
    }
    return 0;
  }
  const path = positionals[0];
  if (!stateDir || !path || positionals.length > 1) {
    io.stderr(CHECK_USAGE);
    return 2;
  }
  const repoRoot = repoRootFor(io, process.cwd());
  const view = await loadView(join(stateDir, "view.json"), clock());
  const r = checkConflicts({ view, self: undefined, now: clock(), repoRoot }, [resolve(path)]);
  (r.isError ? io.stderr : io.stdout)(`${r.text}\n`);
  return r.isError ? 1 : 0;
}

/**
 * `als updates`: the UserPromptSubmit and PostToolUse hooks. Tells a running
 * agent which teammates' agents finished or started since it last heard
 * (mid-task, "started" only as a rate-limited early notice). By hand,
 * `--session <id>` runs the prompt check for that session.
 */
export async function updatesCommand(argv: string[], io: HookIo = hookIo): Promise<number> {
  let values: Record<string, unknown>;
  try {
    values = parseArgs({
      args: argv,
      strict: true,
      options: { ...common, session: { type: "string" } },
    }).values;
  } catch {
    // As a hook, exit 2 would hand stderr to the model (after every tool call).
    if (argv.includes(HOOK_MARKER)) return 0;
    io.stderr(UPDATES_USAGE);
    return 2;
  }
  const stateDir = stateDirFrom(values as never);
  const clock = io.clock ?? Date.now;
  const input = await readHookInput(io);
  if (input?.hook_event_name || values[HOOK_MARKER.slice(2)]) {
    try {
      if (!stateDir || !input) return 0;
      const midTask = input.hook_event_name === "PostToolUse";
      const run = midTask ? postToolUseContext : promptSubmitContext;
      const ctx = await run({ stateDir, input, now: clock(), git: hookGit(io) });
      if (ctx) io.stdout(`${hookOutput(midTask ? "PostToolUse" : "UserPromptSubmit", ctx)}\n`);
    } catch {
      // a hook must never block a prompt or disturb a tool call
    }
    return 0;
  }
  const session = typeof values.session === "string" ? values.session : undefined;
  if (!stateDir || !session) {
    io.stderr(UPDATES_USAGE);
    return 2;
  }
  const ctx = await promptSubmitContext({
    stateDir,
    input: { session_id: session },
    now: clock(),
    git: hookGit(io),
  });
  io.stdout(`${ctx ?? "No teammate updates since the last check."}\n`);
  return 0;
}

/** The node-runnable CLI entry: dist/index.js, also when running from src via tsx. */
export function alsScriptPath(): string {
  const here = fileURLToPath(import.meta.url);
  return here.endsWith(".ts")
    ? join(dirname(here), "..", "dist", "index.js")
    : join(dirname(here), "index.js");
}

export const HOOKS_USAGE = `Usage: als hooks install --repo <owner/name> [--repo-root <dir>] [--script <als.js>]
       als hooks uninstall [--repo-root <dir>]

Installs the Agent Live Share Claude Code hooks into <repo-root>/.claude/settings.local.json
(per user, not shared): SessionStart → als status --brief, PreToolUse on edits → als check,
UserPromptSubmit → als updates (teammates' agents that finished or started since the last prompt),
PostToolUse → als updates (the same mid-task, for an agent working by itself; "started" once per
teammate session, at most one such notice every 10 minutes).
`;

/** `als hooks install|uninstall`. */
export async function hooksCommand(argv: string[], io: HookIo = hookIo): Promise<number> {
  const [sub, ...rest] = argv;
  let values: Record<string, string | boolean | undefined>;
  try {
    values = parseArgs({
      args: rest,
      strict: true,
      options: {
        repo: { type: "string" },
        "repo-root": { type: "string" },
        script: { type: "string" },
      },
    }).values;
  } catch {
    io.stderr(HOOKS_USAGE);
    return 2;
  }
  const repoRoot =
    typeof values["repo-root"] === "string"
      ? resolve(values["repo-root"])
      : repoRootFor(io, process.cwd());
  try {
    if (sub === "uninstall") {
      const path = await uninstallHooks(repoRoot);
      io.stderr(path ? `als hooks: removed from ${path}\n` : "als hooks: nothing to remove\n");
      return 0;
    }
    if (sub !== "install" || typeof values.repo !== "string" || !REPO_RE.test(values.repo)) {
      io.stderr(HOOKS_USAGE);
      return 2;
    }
    const script = typeof values.script === "string" ? resolve(values.script) : alsScriptPath();
    if (!existsSync(script)) {
      io.stderr(`als hooks: ${script} doesn't exist; build the CLI first (pnpm typecheck)\n`);
      return 1;
    }
    const path = await installHooks(repoRoot, alsHookCommands(script, values.repo));
    io.stderr(
      `als hooks: installed in ${path}. They apply to Claude Code sessions started from now on.\n`,
    );
    const ignored = io.exec(
      "git",
      [...SAFE_GIT, "check-ignore", ".claude/settings.local.json"],
      repoRoot,
    );
    if (!ignored) {
      io.stderr(
        "als hooks: warning: .claude/settings.local.json isn't gitignored in this repo; it holds a path only valid on your machine, so don't commit it.\n",
      );
    }
    return 0;
  } catch (err) {
    io.stderr(
      `als hooks: ${err instanceof Error && err.name === "HooksSettingsError" ? err.message : "failed"}\n`,
    );
    return 1;
  }
}
