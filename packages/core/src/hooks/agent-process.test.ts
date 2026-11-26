import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  hookAgentProcess,
  nearestAncestors,
  type ProcInfo,
  psLookup,
  recordAgentSession,
  recordedAgentSession,
} from "./agent-process.js";

// docs/ARCHITECTURE.md §2.5 (identity after /clear, Nov 2026 review).

const T0 = Date.parse("2026-11-23T10:00:00Z");
const SID = "aaaaaaaa-1111-4111-8111-111111111111";
const START = "Mon Nov 23 09:00:00 2026";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "als-agentproc-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

// launchd(1) → code(100) → claude(200) → zsh(300) → node als(400); claude → node als-mcp(500)
const table: Record<number, ProcInfo> = {
  100: { ppid: 1, started: START, comm: "Code Helper" },
  200: { ppid: 100, started: START, comm: "claude" },
  300: { ppid: 200, started: START, comm: "zsh" },
  400: { ppid: 300, started: START, comm: "node" },
  500: { ppid: 200, started: START, comm: "node" },
  600: { ppid: 100, started: START, comm: "claude" }, // another session in the same editor
  700: { ppid: 600, started: START, comm: "node" }, // its als-mcp
};
const lookup = (pid: number) => table[pid];

describe("hooks: which session an als-mcp server serves", () => {
  it("finds the Claude Code process above a hook's shell, and an MCP server's nearest ancestors", () => {
    expect(hookAgentProcess(lookup, 400)).toEqual({ pid: 200, started: START });
    expect(nearestAncestors(lookup, 500).map((a) => a.pid)).toEqual([200, 100]);
  });

  it("hands each server the session its own Claude Code process recorded, and nothing for a reused pid", async () => {
    await recordAgentSession(root, { pid: 200, started: START }, SID, T0);
    expect(await recordedAgentSession(root, nearestAncestors(lookup, 500))).toBe(SID);
    // The other session's server shares only the editor process: no record of its own, no match.
    expect(await recordedAgentSession(root, nearestAncestors(lookup, 700))).toBeUndefined();
    // Same pid, different process (started later): the record is someone else's.
    expect(
      await recordedAgentSession(root, [{ pid: 200, started: "Tue Nov 24 09:00:00 2026" }]),
    ).toBeUndefined();
    // /clear: the hook runs again with the new session id and replaces the record.
    const next = "bbbbbbbb-2222-4222-8222-222222222222";
    await recordAgentSession(root, { pid: 200, started: START }, next, T0 + 1000);
    expect(await recordedAgentSession(root, nearestAncestors(lookup, 500))).toBe(next);
  });

  it("reads real process info with ps", () => {
    const me = psLookup(process.pid);
    expect(me?.ppid).toBe(process.ppid);
    expect(me?.started).toMatch(/\d{4}$/);
  });
});
