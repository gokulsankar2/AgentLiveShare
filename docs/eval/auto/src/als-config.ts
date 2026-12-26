import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  claudeProjectSlug,
  HOOK_MARKER,
  type HookCommands,
  mergeAlsHooks,
  shellQuote,
} from "@als/core";
import { type Arm, DEV_EFFORT, DEV_MODEL } from "./config.ts";
import { encodeArgs } from "./daemon-host.ts";
import type { LaunchRequest } from "./orchestrate.ts";
import { PLAN_SERVER_NAME } from "./plan-tool-server.ts";

/** Same shape as core's alsHookCommands, but each simulated developer has its own state dir instead of --repo. */
export function buildHookCommands(node: string, alsJs: string, stateDir: string): HookCommands {
  const base = [node, alsJs].map(shellQuote).join(" ");
  const tail = `--state-dir ${shellQuote(stateDir)} ${HOOK_MARKER}`;
  return {
    status: `${base} status --brief ${tail}`,
    check: `${base} check ${tail}`,
    updates: `${base} updates ${tail}`,
  };
}

export const buildHookSettings = (cmds: HookCommands) => mergeAlsHooks({}, cmds);

export const FETCH_HOOK_TIMEOUT_S = 10;

/** The fetch arm's only hook (fetch-hook.ts), after every tool call and with every prompt. */
export function buildFetchSettings(command: string) {
  const groups = [{ hooks: [{ type: "command", command, timeout: FETCH_HOOK_TIMEOUT_S }] }];
  return { hooks: { UserPromptSubmit: groups, PostToolUse: groups } };
}

export function buildFetchHookCommand(
  node: string,
  stateDir: string,
  clone: string,
  hookJs: string = join(dirname(fileURLToPath(import.meta.url)), "fetch-hook.ts"),
): string {
  return [node, hookJs, "--repo-root", clone, "--state-dir", stateDir].map(shellQuote).join(" ");
}

/** The control arm has no hooks at all (an empty settings object); the fetch arm has only its own. */
export function buildSettings(arm: Arm, cmds: HookCommands, fetchCommand = ""): object {
  if (arm === "control") return {};
  if (arm === "als") return buildHookSettings(cmds);
  if (!fetchCommand) throw new Error("the fetch arm needs its hook command");
  return buildFetchSettings(fetchCommand);
}

/** The server must be named exactly "als": export-usage recognises ALS tools as mcp__als__*. */
/**
 * The session's MCP servers: ALS, plus the stub task-list server (plan-tool-server.ts) registered as "ccd_turn" so
 * its calls carry the tool names ALS maps to card tasks, as the desktop app's did in the human runs.
 */
export function buildMcpConfig(
  node: string,
  mcpJs: string,
  stateDir: string,
  repoRoot: string,
  planToolJs: string,
  arm: Arm = "als",
) {
  const plan = { type: "stdio", command: node, args: [planToolJs] };
  const als = {
    type: "stdio",
    command: node,
    args: [mcpJs, "--state-dir", stateDir, "--repo-root", repoRoot],
  };
  // The plan tool is not ALS: it stays in the control arm so the two arms stay comparable.
  return { mcpServers: { ...(arm === "als" ? { als } : {}), [PLAN_SERVER_NAME]: plan } };
}

export function buildClaudeArgs(
  req: LaunchRequest,
  o: { settingsPath: string; mcpPath: string; sessionBudgetUsd: number },
): string[] {
  return [
    "-p",
    req.prompt,
    "--model",
    DEV_MODEL,
    "--effort",
    DEV_EFFORT,
    "--permission-mode",
    "auto",
    "--output-format",
    "stream-json",
    "--verbose",
    "--max-budget-usd",
    String(o.sessionBudgetUsd),
    "--settings",
    o.settingsPath,
    "--mcp-config",
    o.mcpPath,
    "--strict-mcp-config",
    "--disallowed-tools",
    "AskUserQuestion",
    ...(req.resume ? ["--resume", req.sessionId] : ["--session-id", req.sessionId]),
  ];
}

/** Where Claude Code writes a session's transcript: `<projects>/<slug of its cwd>/<session id>.jsonl`. */
export function transcriptPath(projectsDir: string, cwd: string, sessionId: string): string {
  return join(projectsDir, claudeProjectSlug(cwd), `${sessionId}.jsonl`);
}

/**
 * The `als daemon` arguments, as the CLI takes them. `--session` limits the daemon to this run's own transcript.
 * Without it the daemon publishes every transcript in the clone's folder touched in the last 30 minutes, so a run
 * started soon after another showed the old run's sessions to the agents as idle teammates
 * (auto-20261213-053936). The file need not exist yet: the daemon retries it on every scan.
 */
export function daemonCliArgs(o: {
  testRepo: string;
  login: string;
  clone: string;
  stateDir: string;
  projectsDir: string;
  sessionId: string;
}): string[] {
  return [
    "daemon",
    "--repo",
    o.testRepo,
    "--login",
    o.login,
    "--repo-root",
    o.clone,
    "--state-dir",
    o.stateDir,
    "--projects-dir",
    o.projectsDir,
    "--session",
    transcriptPath(o.projectsDir, o.clone, o.sessionId),
  ];
}

/**
 * The daemon's node arguments: daemon-host.ts with the CLI arguments encoded, so that an agent's
 * `pkill -f <repo name>` cannot match the daemon (see daemon-host.ts).
 */
export function buildDaemonArgs(o: {
  alsJs: string;
  testRepo: string;
  login: string;
  clone: string;
  stateDir: string;
  projectsDir: string;
  sessionId: string;
}): string[] {
  return [
    join(dirname(fileURLToPath(import.meta.url)), "daemon-host.ts"),
    o.alsJs,
    encodeArgs(daemonCliArgs(o)),
  ];
}

/** `<repo>/packages/...` resolved from this file (docs/eval/auto/src). */
export function resolveBinaries(here: string = fileURLToPath(import.meta.url)) {
  const root = join(here, "..", "..", "..", "..", "..");
  return {
    repoRoot: root,
    alsJs: join(root, "packages", "cli", "dist", "index.js"),
    mcpJs: join(root, "packages", "mcp-server", "dist", "index.js"),
    planToolJs: join(dirname(here), "plan-tool-server.ts"),
  };
}

export function missingBinaries(
  b: { alsJs: string; mcpJs: string; planToolJs: string },
  exists = existsSync,
): string[] {
  return [b.alsJs, b.mcpJs, b.planToolJs].filter((p) => !exists(p));
}

export type Role = "first" | "second";

/** Per-role settings and MCP config files in the run folder. Returns their paths. */
export async function writeRoleConfigs(o: {
  arm?: Arm;
  runDir: string;
  role: Role;
  node: string;
  alsJs: string;
  mcpJs: string;
  planToolJs: string;
  stateDir: string;
  clone: string;
}): Promise<{ settingsPath: string; mcpPath: string }> {
  await mkdir(o.runDir, { recursive: true });
  const settingsPath = join(o.runDir, `${o.role}-settings.json`);
  const mcpPath = join(o.runDir, `${o.role}-mcp.json`);
  const arm = o.arm ?? "als";
  const settings = buildSettings(
    arm,
    buildHookCommands(o.node, o.alsJs, o.stateDir),
    buildFetchHookCommand(o.node, o.stateDir, o.clone),
  );
  await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  await writeFile(
    mcpPath,
    `${JSON.stringify(buildMcpConfig(o.node, o.mcpJs, o.stateDir, o.clone, o.planToolJs, arm), null, 2)}\n`,
  );
  return { settingsPath, mcpPath };
}
