#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  type AgentProcess,
  defaultStateDir,
  nearestAncestors,
  psLookup,
  recordedAgentSession,
} from "@als/core";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server.js";

// `als-mcp --repo <owner/name>` — spawned by Claude Code over stdio (one per
// session). stdout belongs to the MCP protocol: nothing else may write there.

const USAGE = `Usage: als-mcp (--repo <owner/name> | --state-dir <dir>) [--repo-root <dir>] [--projects-dir <dir>]
`;

function main(): number | undefined {
  let values: Record<string, string | undefined>;
  try {
    values = parseArgs({
      args: process.argv.slice(2),
      strict: true,
      options: {
        repo: { type: "string" },
        "state-dir": { type: "string" },
        "repo-root": { type: "string" },
        "projects-dir": { type: "string" },
      },
    }).values;
  } catch (err) {
    process.stderr.write(`als-mcp: ${(err as Error).message}\n${USAGE}`);
    return 2;
  }
  const repo = values.repo;
  if (!values["state-dir"] && !(repo && /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo))) {
    process.stderr.write(USAGE);
    return 2;
  }
  const stateDir = values["state-dir"]
    ? resolve(values["state-dir"])
    : defaultStateDir(`github.com/${repo}`.toLowerCase());
  const projectDir = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  let repoRoot = values["repo-root"];
  if (!repoRoot) {
    try {
      repoRoot = execFileSync(
        "git",
        [
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.hooksPath=/dev/null",
          "rev-parse",
          "--show-toplevel",
        ],
        { cwd: projectDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 },
      ).trim();
    } catch {
      repoRoot = projectDir;
    }
  }
  const server = createServer({
    stateDir,
    repoRoot: resolve(repoRoot),
    env: process.env,
    projectDir,
    // Resolved once: this server's parent processes don't change.
    recordedSession: (() => {
      let ancestors: AgentProcess[] | undefined;
      return () => {
        ancestors ??= nearestAncestors(psLookup, process.pid);
        return recordedAgentSession(stateDir, ancestors);
      };
    })(),
    projectsDir: values["projects-dir"]
      ? resolve(values["projects-dir"])
      : join(homedir(), ".claude", "projects"),
  });
  server.connect(new StdioServerTransport()).catch(() => {
    process.stderr.write("als-mcp: failed to start\n");
    process.exit(1);
  });
  return undefined;
}

const code = main();
if (code !== undefined) process.exitCode = code;
