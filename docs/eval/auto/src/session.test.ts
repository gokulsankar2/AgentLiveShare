import { describe, expect, it } from "vitest";
import { daemonEnv, isReadyLine } from "./daemon.ts";
import { appendTail, cleanSessionEnv } from "./session.ts";

describe("cleanSessionEnv", () => {
  const dirty = {
    PATH: "/bin",
    HOME: "/h",
    CLAUDE_CODE_ENTRYPOINT: "claude-desktop",
    CLAUDE_EFFORT: "high",
    CLAUDECODE: "1",
    CLAUDE_CODE_SESSION_ID: "x",
    ANTHROPIC_API_KEY: "sk",
    ANTHROPIC_BASE_URL: "u",
    MCP_FOO: "1",
    ENABLE_TOOL_SEARCH: "1",
    ALS_GITHUB_TOKEN: "t",
    ALS_LOGIN: "x",
    GITHUB_TOKEN: "t",
    GH_TOKEN: "t",
    GIT_AUTHOR_NAME: "keep",
  };
  it("strips session env, API keys and tokens", () => {
    expect(cleanSessionEnv(dirty)).toEqual({ PATH: "/bin", HOME: "/h", GIT_AUTHOR_NAME: "keep" });
  });
  it("daemon env adds only the token", () => {
    expect(daemonEnv(dirty, "tok")).toEqual({
      PATH: "/bin",
      HOME: "/h",
      GIT_AUTHOR_NAME: "keep",
      ALS_GITHUB_TOKEN: "tok",
    });
  });
});

describe("helpers", () => {
  it("keeps the tail of stderr", () => {
    expect(appendTail("abcd", "efgh", 5)).toBe("defgh");
  });
  it("detects the daemon ready line", () => {
    expect(isReadyLine("als daemon: syncing a/b as alice")).toBe(true);
    expect(isReadyLine("starting")).toBe(false);
  });
});
