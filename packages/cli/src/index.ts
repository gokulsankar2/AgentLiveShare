#!/usr/bin/env node
import { MAX_CARD_BYTES } from "@als/core";
import { DAEMON_USAGE, daemonCommand } from "./daemon.js";
import { DISTILL_USAGE, defaultIo, distillCommand } from "./distill.js";

const USAGE = `Usage: als <command> [args]

Commands:
  distill <transcript.jsonl>   Print the redacted card for a Claude Code transcript (≤${MAX_CARD_BYTES} bytes)
  daemon --repo <owner/name>   Sync this repo's sessions with teammates via the agent-sync branch
  check <path>                 (Week 4, not implemented yet) Warn if a teammate's agent is editing or has claimed <path>

Run "als distill --help" or "als daemon --help" for options.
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
    case "check":
      if (!rest[0]) {
        process.stderr.write(USAGE);
        return 2;
      }
      process.stderr.write(
        "als check: not implemented yet (planned for Week 4; use the check_conflicts MCP tool meanwhile)\n",
      );
      return 1;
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
