import type { AgentCard, ViewFile } from "@als/core";
import { describe, expect, it } from "vitest";
import { mcpAddArgs, mcpAddCommand, setupMcp } from "./mcp-setup.js";
import { activeCount, describeAge, rowDescription, teammateRows } from "./teammates.js";

const card = (agentId: string, extra: Partial<AgentCard> = {}): AgentCard => ({
  v: 1,
  agentId,
  owner: { login: agentId.split("--")[0] as string },
  tool: "claude-code",
  seq: 1,
  updatedAt: "2026-11-21T10:00:00Z",
  status: "active",
  git: { branch: "main", head: "abc1234" },
  intent: "Add refresh-token rotation",
  summary: "",
  tasks: [
    { text: "Done thing", state: "done" },
    { text: "Doing thing", state: "in_progress" },
  ],
  files: { modified: [], inProgress: ["src/a.ts", "+2 more"] },
  claims: [],
  decisions: [],
  blockers: [],
  notes: [],
  meta: { distillTier: 1, redactions: 0, engine: "0.1.0" },
  ...extra,
});

const view = (entries: [AgentCard, boolean][], own: string[] = []): ViewFile => ({
  v: 1,
  repoId: "github.com/acme/widgets",
  fetchedAt: null,
  serverOffsetMs: 0,
  pollIntervalMs: 10_000,
  ownAgentIds: own,
  agents: Object.fromEntries(
    entries.map(([c, stale]) => [c.agentId, { card: c, ageSeconds: stale ? 5000 : 12, stale }]),
  ),
});

describe("extension: Teammates tree and status bar", () => {
  it("lists teammates (not own agents, not ended), live and active first", () => {
    const rows = teammateRows(
      view(
        [
          [card("me--00000001"), false],
          [card("zed--00000002", { status: "idle" }), false],
          [card("amy--00000003", { status: "waiting_on_user" }), false],
          [card("bob--00000004"), false],
          [card("old--00000005"), true],
          [card("gone--00000006", { status: "ended" }), false],
        ],
        ["me--00000001"],
      ),
    );
    expect(rows.map((r) => r.login)).toEqual(["bob", "amy", "zed", "old"]);
    expect(rows[0]?.inProgress).toEqual(["src/a.ts"]);
    expect(rows[0]?.nextTasks).toEqual([{ text: "Doing thing", state: "in_progress" }]);
    expect(activeCount(rows)).toBe(2); // bob + amy; zed is idle, old is stale
    expect(teammateRows(undefined)).toEqual([]);
  });

  it("describes a teammate in one line", () => {
    const [bob, old] = teammateRows(
      view([
        [card("bob--00000004"), false],
        [card("old--00000005"), true],
      ]),
    );
    expect(rowDescription(bob as never)).toBe("working · Add refresh-token rotation");
    expect(rowDescription(old as never)).toBe("no update 1 h ago · Add refresh-token rotation");
    expect(describeAge(45)).toBe("45s ago");
    expect(describeAge(600)).toBe("10 min ago");
  });
});

describe("extension: Set up MCP", () => {
  it("registers the bundled server at local scope via the claude CLI", async () => {
    const calls: string[][] = [];
    const r = await setupMcp(
      async (cmd, args) => {
        calls.push([cmd, ...args]);
        return args[1] === "remove"
          ? { ok: false, notFound: false, stderr: "not found" }
          : { ok: true, stdout: "" };
      },
      "/ext/dist/mcp.js",
      "acme/widgets",
      "/work/widgets",
    );
    expect(r).toEqual({ ok: true });
    expect(calls).toEqual([
      ["claude", "mcp", "remove", "als", "--scope", "local"],
      [
        "claude",
        "mcp",
        "add",
        "als",
        "--scope",
        "local",
        "--",
        "node",
        "/ext/dist/mcp.js",
        "--repo",
        "acme/widgets",
      ],
    ]);
  });

  it("falls back to a copyable command when claude isn't installed or fails", async () => {
    const missing = await setupMcp(
      async () => ({ ok: false, notFound: true, stderr: "" }),
      "/a b/mcp.js",
      "acme/widgets",
      "/w",
    );
    expect(missing).toEqual({
      ok: false,
      reason: "claude_not_found",
      command: "claude mcp add als --scope local -- node '/a b/mcp.js' --repo acme/widgets",
    });
    const failed = await setupMcp(
      async (_c, args) =>
        args[1] === "add"
          ? { ok: false, notFound: false, stderr: " boom \n" }
          : { ok: true, stdout: "" },
      "/x/mcp.js",
      "acme/widgets",
      "/w",
    );
    expect(failed).toMatchObject({ ok: false, reason: "failed", detail: "boom" });
    expect(mcpAddArgs("/x", "a/b")).toContain("--scope");
    expect(mcpAddCommand("/it's/mcp.js", "a/b")).toContain("'/it'\\''s/mcp.js'");
    // Windows: cmd.exe doesn't treat single quotes as quotes.
    expect(mcpAddCommand(String.raw`c:\Users\Dev User\ext\dist\mcp.js`, "a/b", "win32")).toBe(
      String.raw`claude mcp add als --scope local -- node "c:\Users\Dev User\ext\dist\mcp.js" --repo a/b`,
    );
  });
});
