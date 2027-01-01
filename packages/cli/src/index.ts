#!/usr/bin/env node
import { MAX_CARD_BYTES } from "@als/core";
import { DAEMON_USAGE, daemonCommand } from "./daemon.js";
import { DISTILL_USAGE, defaultIo, distillCommand } from "./distill.js";
import { HEADSTART_USAGE, headstartCommand } from "./headstart.js";
import {
  CHECK_USAGE,
  checkCommand,
  HOOKS_USAGE,
  hooksCommand,
  STATUS_USAGE,
  statusCommand,
  UPDATES_USAGE,
  updatesCommand,
} from "./hooks.js";

const USAGE = `Usage: als <command> [args]

Commands:
  distill <transcript.jsonl>   Print the redacted card for a Claude Code transcript (≤${MAX_CARD_BYTES} bytes)
  daemon --repo <owner/name>   Sync this repo's sessions with teammates via the agent-sync branch
  status --repo <owner/name>   What teammates' agents are doing (SessionStart hook with --brief)
  check <path> --repo <o/n>    Warn if a teammate's agent is editing or has claimed <path> (PreToolUse hook)
  updates --repo <o/n>         Teammates' agents that finished or started (UserPromptSubmit and PostToolUse hooks)
  hooks install --repo <o/n>   Add the status/check/updates hooks to .claude/settings.local.json
  headstart on|off|preview     Share requests with teammates' agents at the first prompt (needs only git)

Run "als <command> --help" for options.
`;

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case "distill":
      if (rest.includes("-h") || rest.includes("--help")) {
        process.stdout.write(DISTILL_USAGE);
        return 0;
      }
      return distillCommand(rest);
    case "daemon": {
      if (rest.includes("-h") || rest.includes("--help")) {
        process.stdout.write(DAEMON_USAGE);
        return 0;
      }
      const controller = new AbortController();
      for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => controller.abort());
      return daemonCommand(rest, { ...defaultIo, signal: controller.signal });
    }
    case "status":
      if (rest.includes("-h") || rest.includes("--help")) {
        process.stdout.write(STATUS_USAGE);
        return 0;
      }
      return statusCommand(rest);
    case "check":
      if (rest.includes("-h") || rest.includes("--help")) {
        process.stdout.write(CHECK_USAGE);
        return 0;
      }
      return checkCommand(rest);
    case "updates":
      if (rest.includes("-h") || rest.includes("--help")) {
        process.stdout.write(UPDATES_USAGE);
        return 0;
      }
      return updatesCommand(rest);
    case "hooks":
      if (rest.includes("-h") || rest.includes("--help")) {
        process.stdout.write(HOOKS_USAGE);
        return 0;
      }
      return hooksCommand(rest);
    case "headstart":
      if (rest.includes("-h") || rest.includes("--help")) {
        process.stdout.write(HEADSTART_USAGE);
        return 0;
      }
      return headstartCommand(rest);
    case undefined:
    case "-h":
    case "--help":
      process.stdout.write(USAGE);
      return 0;
    default:
      process.stderr.write(`als: unknown command "${command}"\n\n${USAGE}`);
      return 2;
  }
}

process.exitCode = await main(process.argv.slice(2));
