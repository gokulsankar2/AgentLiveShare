import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOOK_MARKER, mergeAlsHooks } from "@als/core";
import { describe, expect, it } from "vitest";
import {
  buildClaudeArgs,
  buildDaemonArgs,
  buildFetchHookCommand,
  buildHookCommands,
  buildHookSettings,
  buildMcpConfig,
  buildSettings,
  daemonCliArgs,
  missingBinaries,
  resolveBinaries,
  transcriptPath,
  writeRoleConfigs,
} from "./als-config.ts";
import { DEV_EFFORT, DEV_MODEL } from "./config.ts";
import { decodeArgs } from "./daemon-host.ts";

const o = { settingsPath: "/r/s.json", mcpPath: "/r/m.json", sessionBudgetUsd: 15 };
const req = {
  role: "second" as const,
  phase: "task" as const,
  prompt: "do it",
  sessionId: "sid-1",
  resume: false,
};
const flag = (a: string[], f: string) => a[a.indexOf(f) + 1];

describe("buildClaudeArgs", () => {
  it("fixes model and effort and uses --session-id for a new session", () => {
    const a = buildClaudeArgs(req, o);
    expect(a.slice(0, 2)).toEqual(["-p", "do it"]);
    expect(flag(a, "--model")).toBe(DEV_MODEL);
    expect(flag(a, "--effort")).toBe(DEV_EFFORT);
    expect(flag(a, "--max-budget-usd")).toBe("15");
    expect(flag(a, "--permission-mode")).toBe("auto");
    expect(flag(a, "--output-format")).toBe("stream-json");
    expect(a).toContain("--strict-mcp-config");
    expect(flag(a, "--disallowed-tools")).toBe("AskUserQuestion");
    expect(flag(a, "--session-id")).toBe("sid-1");
    expect(a).not.toContain("--resume");
  });
  it("resumes with --resume", () => {
    const a = buildClaudeArgs({ ...req, resume: true, phase: "followup" }, o);
    expect(flag(a, "--resume")).toBe("sid-1");
    expect(a).not.toContain("--session-id");
  });
  it("carries no token", () => {
    expect(buildClaudeArgs(req, o).join(" ")).not.toMatch(/token|ghp_|ALS_GITHUB/i);
  });
});

describe("buildDaemonArgs", () => {
  const d = {
    alsJs: "/a.js",
    testRepo: "gokulsankar2/tasklane-auto",
    login: "als-sim-first",
    clone: "/home/x/clones/first",
    stateDir: "/s",
    projectsDir: "/p",
    sessionId: "1234abcd-0000-4000-8000-000000000000",
  };
  it("runs the CLI through daemon-host.ts with the CLI arguments encoded", () => {
    const a = buildDaemonArgs(d);
    expect(a).toHaveLength(3);
    expect(a[0]).toMatch(/\/docs\/eval\/auto\/src\/daemon-host\.ts$/);
    expect(a[1]).toBe("/a.js");
    expect(decodeArgs(a[2] ?? "")).toEqual(daemonCliArgs(d));
    expect(daemonCliArgs(d)).toEqual([
      "daemon",
      "--repo",
      "gokulsankar2/tasklane-auto",
      "--login",
      "als-sim-first",
      "--repo-root",
      "/home/x/clones/first",
      "--state-dir",
      "/s",
      "--projects-dir",
      "/p",
      "--session",
      "/p/-home-x-clones-first/1234abcd-0000-4000-8000-000000000000.jsonl",
    ]);
  });
  it("keeps the repo name out of the command line, so `pkill -f tasklane` misses the daemon", () => {
    const cmdline = buildDaemonArgs(d).join(" ");
    expect(cmdline).not.toMatch(/tasklane/i);
    expect(cmdline).not.toContain("gokulsankar2");
  });
});

describe("transcriptPath", () => {
  it("uses Claude Code's project slug: every non-alphanumeric character becomes -", () => {
    expect(transcriptPath("/p", "/Users/a/.als-eval-auto/clones/first", "sid")).toBe(
      "/p/-Users-a--als-eval-auto-clones-first/sid.jsonl",
    );
  });
});

describe("hooks and mcp config", () => {
  const cmds = buildHookCommands("/usr/bin/node", "/x y/als.js", "/state/first");
  it("uses --state-dir and the marker", () => {
    for (const c of Object.values(cmds)) {
      expect(c).toContain("--state-dir /state/first");
      expect(c).toContain(HOOK_MARKER);
      expect(c).not.toContain("--repo ");
    }
    expect(cmds.status).toContain("'/x y/als.js' status --brief");
  });
  it("produces the same events and matchers as mergeAlsHooks", () => {
    const s = buildHookSettings(cmds) as { hooks: Record<string, { matcher?: string }[]> };
    const ref = mergeAlsHooks({}, cmds) as typeof s;
    expect(s).toEqual(ref);
    expect(Object.keys(s.hooks).sort()).toEqual([
      "PostToolUse",
      "PreToolUse",
      "SessionStart",
      "UserPromptSubmit",
    ]);
  });
  it("names the MCP servers exactly als and ccd_turn", () => {
    const m = buildMcpConfig("node", "/m.js", "/s", "/c", "/plan.ts");
    expect(Object.keys(m.mcpServers)).toEqual(["als", "ccd_turn"]);
    expect(m.mcpServers.als?.args).toEqual(["/m.js", "--state-dir", "/s", "--repo-root", "/c"]);
    // ALS maps mcp__ccd_turn__update_plan / wrap_up to card tasks (core TODO_TOOLS).
    expect(m.mcpServers.ccd_turn).toEqual({ type: "stdio", command: "node", args: ["/plan.ts"] });
  });
});

describe("control arm configs", () => {
  const cmds = buildHookCommands("node", "/als.js", "/s");
  it("has no ALS hooks", () => {
    expect(buildSettings("control", cmds)).toEqual({});
    expect(JSON.stringify(buildSettings("control", cmds))).not.toContain("--als-hook");
    expect(buildSettings("als", cmds)).toEqual(buildHookSettings(cmds));
  });
  it("has the plan server but no als server", () => {
    const m = buildMcpConfig("node", "/m.js", "/s", "/c", "/plan.ts", "control");
    expect(Object.keys(m.mcpServers)).toEqual(["ccd_turn"]);
  });
  it("writeRoleConfigs writes them to disk, and still writes both servers for als", async () => {
    const base = {
      role: "first" as const,
      node: "node",
      alsJs: "/als.js",
      mcpJs: "/m.js",
      planToolJs: "/plan.ts",
      stateDir: "/s",
      clone: "/c",
    };
    const dir = await mkdtemp(join(tmpdir(), "als-cfg-"));
    const ctl = await writeRoleConfigs({ ...base, arm: "control", runDir: join(dir, "c") });
    const ctlSettings = await readFile(ctl.settingsPath, "utf8");
    const ctlMcp = JSON.parse(await readFile(ctl.mcpPath, "utf8"));
    expect(ctlSettings).not.toContain("--als-hook");
    expect(JSON.parse(ctlSettings)).toEqual({});
    expect(ctlMcp.mcpServers.als).toBeUndefined();
    expect(ctlMcp.mcpServers.ccd_turn).toBeDefined();
    const als = await writeRoleConfigs({ ...base, arm: "als", runDir: join(dir, "a") });
    expect(await readFile(als.settingsPath, "utf8")).toContain("--als-hook");
    expect(Object.keys(JSON.parse(await readFile(als.mcpPath, "utf8")).mcpServers)).toEqual([
      "als",
      "ccd_turn",
    ]);
  });
});

describe("binaries", () => {
  it("resolves repo paths and reports missing ones", () => {
    const b = resolveBinaries("/repo/docs/eval/auto/src/als-config.ts");
    expect(b.alsJs).toBe("/repo/packages/cli/dist/index.js");
    expect(b.mcpJs).toBe("/repo/packages/mcp-server/dist/index.js");
    expect(b.planToolJs).toBe("/repo/docs/eval/auto/src/plan-tool-server.ts");
    expect(missingBinaries(b, () => false)).toHaveLength(3);
    expect(missingBinaries(b, (p) => p !== b.mcpJs)).toEqual([b.mcpJs]);
  });
});

describe("fetch arm", () => {
  const cmds = buildHookCommands("node", "als.js", "/s");

  it("has only the fetch hook, after tools and with prompts, and no ALS server", () => {
    const command = buildFetchHookCommand("node", "/s", "/c", "/x/fetch-hook.ts");
    const json = JSON.stringify(buildSettings("fetch", cmds, command));
    expect(Object.keys(JSON.parse(json).hooks)).toEqual(["UserPromptSubmit", "PostToolUse"]);
    expect(json).toContain("fetch-hook.ts");
    expect(json).not.toContain("als.js");
    expect(() => buildSettings("fetch", cmds)).toThrow();
    const mcp = buildMcpConfig("node", "mcp.js", "/s", "/c", "plan.js", "fetch");
    expect(Object.keys(mcp.mcpServers)).not.toContain("als");
  });
});
