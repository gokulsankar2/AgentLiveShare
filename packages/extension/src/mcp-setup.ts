// "Set up MCP for Claude Code" — registers the als-mcp server bundled in the
// extension with Claude Code at *local* scope (this user, this project), via
// `claude mcp add`. Nothing is written to the repo: the packages aren't on
// npm, so the server path only exists on this machine (Week-3 decision; the
// spec's committed `.mcp.json` waits for a published package).

export const MCP_NAME = "als";

export type Exec = (
  cmd: string,
  args: string[],
  cwd: string,
) => Promise<{ ok: true; stdout: string } | { ok: false; notFound: boolean; stderr: string }>;

export function mcpAddArgs(serverPath: string, repo: string): string[] {
  return ["mcp", "add", MCP_NAME, "--scope", "local", "--", "node", serverPath, "--repo", repo];
}

/**
 * The same command, quoted for a shell, for users without the `claude` CLI on
 * PATH. On Windows the user may paste it into cmd.exe, which doesn't treat
 * single quotes as quotes; double quotes work there, in PowerShell and in Git
 * Bash, and a Windows path can't contain one.
 */
export function mcpAddCommand(
  serverPath: string,
  repo: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const quote = (a: string) => {
    if (/^[\w@%+=:,./-]+$/.test(a)) return a;
    return platform === "win32" ? `"${a}"` : `'${a.replaceAll("'", "'\\''")}'`;
  };
  return ["claude", ...mcpAddArgs(serverPath, repo)].map(quote).join(" ");
}

export type SetupResult =
  | { ok: true }
  | { ok: false; reason: "claude_not_found"; command: string }
  | { ok: false; reason: "failed"; detail: string; command: string };

/** Replace any previous `als` registration for this project, then add the bundled server. */
export async function setupMcp(
  exec: Exec,
  serverPath: string,
  repo: string,
  cwd: string,
): Promise<SetupResult> {
  const command = mcpAddCommand(serverPath, repo);
  await exec("claude", ["mcp", "remove", MCP_NAME, "--scope", "local"], cwd); // fine if absent
  const r = await exec("claude", mcpAddArgs(serverPath, repo), cwd);
  if (r.ok) return { ok: true };
  if (r.notFound) return { ok: false, reason: "claude_not_found", command };
  return { ok: false, reason: "failed", detail: r.stderr.trim().slice(0, 300), command };
}
