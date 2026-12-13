import { describe, expect, it } from "vitest";
import { checkClone, checkTestRepo, parseGitHubRemote, planRemoteReset } from "./guard.ts";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);

describe("checkTestRepo", () => {
  it("accepts the allowlisted repo case-insensitively", () => {
    expect(checkTestRepo("gokulsankar2/tasklane-auto")).toEqual({
      ok: true,
      slug: "gokulsankar2/tasklane-auto",
    });
    expect(checkTestRepo("GokulSankar2/TaskLane-Auto")).toEqual({
      ok: true,
      slug: "gokulsankar2/tasklane-auto",
    });
  });
  it.each([
    "gokulsankar2/tasklane",
    "gokulsankar2/AgentLiveShare",
    "GOKULSANKAR2/TASKLANE",
    "gokulsankar2/agentliveshare",
  ])("rejects forbidden %s", (s) => {
    const r = checkTestRepo(s);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("protected");
  });
  it.each(["", "foo", "a/b/c", "a/ b", "../x", "a/b;rm", "other/repo"])("rejects %j", (s) => {
    expect(checkTestRepo(s).ok).toBe(false);
  });
});

describe("parseGitHubRemote", () => {
  it.each([
    "https://github.com/Owner/Name",
    "https://github.com/Owner/Name.git",
    "https://github.com/Owner/Name/",
    "git@github.com:Owner/Name.git",
    "git@github.com:Owner/Name",
    "ssh://git@github.com/Owner/Name.git",
  ])("parses %s", (u) => {
    expect(parseGitHubRemote(u)).toBe("owner/name");
  });
  it.each([
    "https://gitlab.com/o/n.git",
    "https://github.com.evil.com/o/n",
    "git@evil.com:o/n.git",
    "https://github.com/o",
    "https://github.com/o/n/extra",
    "file:///tmp/x",
    "",
  ])("returns null for %s", (u) => {
    expect(parseGitHubRemote(u)).toBeNull();
  });
});

describe("checkClone", () => {
  const base = {
    workDir: "/w/work",
    originUrl: "git@github.com:gokulsankar2/tasklane-auto.git",
    testRepo: "gokulsankar2/tasklane-auto",
  };
  it("accepts a clone inside workDir", () => {
    expect(checkClone({ ...base, path: "/w/work/first" })).toEqual({ ok: true });
  });
  it.each([
    "/w/work",
    "/w/work/",
    "/w/work/../other",
    "/w/work-evil/first",
    "/w",
    "/w/work/first/../..",
  ])("rejects path %s", (path) => {
    expect(checkClone({ ...base, path }).ok).toBe(false);
  });
  it("rejects origin mismatch and bad origin", () => {
    expect(
      checkClone({
        ...base,
        path: "/w/work/a",
        originUrl: "https://github.com/gokulsankar2/tasklane.git",
      }).ok,
    ).toBe(false);
    expect(
      checkClone({ ...base, path: "/w/work/a", originUrl: "https://example.com/x/y" }).ok,
    ).toBe(false);
  });
  it("rejects a non-allowlisted testRepo", () => {
    expect(checkClone({ ...base, path: "/w/work/a", testRepo: "gokulsankar2/tasklane" }).ok).toBe(
      false,
    );
  });
});

describe("planRemoteReset", () => {
  it("plans a reset of a finished run", () => {
    const refs = new Map([
      ["refs/heads/main", OTHER],
      ["refs/heads/staging", OTHER],
      ["refs/heads/feature/x", OTHER],
      ["refs/heads/agent-sync", OTHER],
      ["refs/tags/v1", OTHER],
    ]);
    const plan = planRemoteReset(refs, SHA);
    expect(plan.forceToBaseline).toEqual(["staging", "main"]);
    expect(plan.archive.map((a) => a.branch).sort()).toEqual([
      "agent-sync",
      "feature/x",
      "main",
      "staging",
    ]);
    expect(plan.deleteBranches.sort()).toEqual(["agent-sync", "feature/x"]);
  });
  it("leaves the eval-data branch alone", () => {
    const refs = new Map([
      ["refs/heads/main", SHA],
      ["refs/heads/staging", SHA],
      ["refs/heads/eval-data", OTHER],
    ]);
    expect(planRemoteReset(refs, SHA)).toEqual({
      archive: [],
      forceToBaseline: [],
      deleteBranches: [],
    });
  });
  it("is a no-op on a clean repo", () => {
    const refs = new Map([
      ["refs/heads/main", SHA],
      ["refs/heads/staging", SHA],
    ]);
    expect(planRemoteReset(refs, SHA)).toEqual({
      archive: [],
      forceToBaseline: [],
      deleteBranches: [],
    });
  });
  it("forces a missing staging", () => {
    expect(planRemoteReset(new Map([["refs/heads/main", SHA]]), SHA).forceToBaseline).toEqual([
      "staging",
    ]);
  });
  it("throws on a bad baseline", () => {
    expect(() => planRemoteReset(new Map(), "abc")).toThrow();
    expect(() => planRemoteReset(new Map(), "z".repeat(40))).toThrow();
  });
});
