#!/usr/bin/env node
// Runs `als daemon` with its arguments passed encoded, so the process's command line holds no repo name or path.
//
// In live run auto-20261213-052750 a simulated agent ran `pkill -f "tasklane"` to stop its dev servers, and that
// matched both daemons' `--repo gokulsankar2/tasklane-auto`. In the human runs the daemon lived in VS Code's
// extension host, whose command line no such pattern matches. This is not a security boundary: the arguments are
// only encoded (base64url JSON), so ordinary process-name patterns don't hit them by accident.
//
// Usage: node daemon-host.ts <als.js> <base64url JSON string[]>
// The CLI's own entry point then runs as usual (its SIGINT/SIGTERM handling included).

import { pathToFileURL } from "node:url";

export function encodeArgs(args: string[]): string {
  return Buffer.from(JSON.stringify(args), "utf8").toString("base64url");
}

export function decodeArgs(encoded: string): string[] {
  const parsed: unknown = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  if (!Array.isArray(parsed) || !parsed.every((a) => typeof a === "string")) {
    throw new Error("daemon-host: arguments must be a JSON array of strings");
  }
  return parsed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [alsJs, encoded] = process.argv.slice(2);
  if (!alsJs || !encoded) {
    process.stderr.write("usage: daemon-host.ts <als.js> <base64url JSON args>\n");
    process.exit(2);
  }
  // The CLI reads process.argv when imported. Replacing it here changes nothing in `ps`.
  process.argv = [process.argv[0] ?? process.execPath, alsJs, ...decodeArgs(encoded)];
  await import(pathToFileURL(alsJs).href);
}
