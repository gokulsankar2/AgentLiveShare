import { describe, expect, it } from "vitest";
import {
  buildRecordArgs,
  type PublishDeps,
  type PublishInput,
  publishRun,
  recorderRunId,
  withPublishOutcome,
} from "./publish.ts";
import type { RunResult } from "./result.ts";

const result = { runId: "auto-1", arm: "als", status: "pass" } as unknown as RunResult;
const input = (arm: "als" | "control" = "als"): PublishInput => ({
  arm,
  runId: "auto-1",
  runDir: "/w/runs/auto-1",
  startIso: "2026-12-13T10:00:00.000Z",
  logins: { first: "als-sim-first", second: "als-sim-second" },
  clones: { first: "/w/clones/first", second: "/w/clones/second" },
  dataDir: "/w/eval-data",
  dataRemote: "https://github.com/gokulsankar2/tasklane-auto.git",
  result,
});
const flag = (a: string[], f: string) => a[a.indexOf(f) + 1];

function fakes(o: { code?: (n: number) => number; remoteHead?: string; hasGit?: boolean } = {}) {
  const events: string[] = [];
  const calls: { argv: string[] }[] = [];
  const files = new Map<string, string>();
  const written = new Set<string>();
  const deps: PublishDeps = {
    recordMain: async (argv) => {
      calls.push({ argv });
      events.push(`record:${flag(argv, "--role")}`);
      const rid = `s1-${flag(argv, "--arm")}-${flag(argv, "--attempt")}`;
      written.add(`/w/eval-data/runs/${rid}/${flag(argv, "--role")}/verdict.json`);
      return o.code?.(calls.length) ?? 0;
    },
    git: async (_cwd, args) => {
      events.push(`git:${args.join(" ")}`);
      if (args[0] === "rev-parse") return "abc1234\n";
      if (args[0] === "ls-remote") return `${o.remoteHead ?? "abc1234"}\trefs/heads/eval-data\n`;
      return "";
    },
    commitAndPush: async (_dir, message) => {
      events.push(`push:${message}`);
    },
    exists: (p) => (p === "/w/eval-data/.git" ? (o.hasGit ?? false) : written.has(p)),
    mkdir: async () => {},
    writeFile: async (p, t) => {
      events.push(`write:${p}`);
      files.set(p, t);
    },
    log: () => {},
  };
  return { deps, events, calls, files };
}

describe("buildRecordArgs", () => {
  it("hands the second role the probe's work start, which a replay can't see (agents write through Bash)", () => {
    const withStart = {
      ...input(),
      result: { ...result, workStartedAt: "2026-12-13T10:01:00.000Z" },
    };
    expect(flag(buildRecordArgs(withStart as PublishInput, "second"), "--work-started-at")).toBe(
      "2026-12-13T10:01:00.000Z",
    );
    expect(buildRecordArgs(withStart as PublishInput, "first")).not.toContain("--work-started-at");
    expect(buildRecordArgs(input(), "second")).not.toContain("--work-started-at");
  });

  it("replays a finished als role with its daemon log", () => {
    const a = buildRecordArgs(input(), "second");
    expect(a).toEqual([
      "--scenario",
      "1",
      "--arm",
      "als",
      "--attempt",
      "auto-1",
      "--person",
      "als-sim-second",
      "--role",
      "second",
      "--repo-path",
      "/w/clones/second",
      "--since",
      "2026-12-13T10:00:00.000Z",
      "--once",
      "--skip-preflight",
      "--data-dir",
      "/w/eval-data",
      "--data-remote",
      "https://github.com/gokulsankar2/tasklane-auto.git",
      "--als-log",
      "/w/runs/auto-1/second-daemon.log",
    ]);
  });
  it("gives only the first role the grade file", () => {
    const f = buildRecordArgs(input(), "first");
    expect(flag(f, "--grade-file")).toBe("/w/runs/auto-1/grade.json");
    expect(flag(f, "--als-log")).toBe("/w/runs/auto-1/first-daemon.log");
    expect(buildRecordArgs(input(), "second")).not.toContain("--grade-file");
  });
  it("passes an empty als log for control, so no VS Code log is picked up", () => {
    const a = buildRecordArgs(input("control"), "first");
    expect(flag(a, "--arm")).toBe("control");
    expect(flag(a, "--als-log")).toBe("");
  });
});

describe("publishRun", () => {
  it("runs second, first, second, then writes auto.json and pushes it", async () => {
    const { deps, events, calls, files } = fakes();
    const out = await publishRun(input(), deps);
    expect(out).toEqual({ ok: true, recorderRunId: "s1-als-auto-1" });
    expect(calls.map((c) => flag(c.argv, "--role"))).toEqual(["second", "first", "second"]);
    const rec = events.filter((e) => e.startsWith("record:"));
    expect(rec).toEqual(["record:second", "record:first", "record:second"]);
    const authorAt = events.indexOf("write:/w/eval-data/runs/s1-als-auto-1/auto.json");
    expect(authorAt).toBeGreaterThan(events.lastIndexOf("record:second"));
    expect(events[authorAt + 1]).toBe("push:eval-data: s1-als-auto-1 auto");
    expect(JSON.parse(files.get("/w/eval-data/runs/s1-als-auto-1/auto.json") ?? "")).toEqual(
      result,
    );
  });
  it("sets up the data clone with the gh credential helper and no token", async () => {
    const { deps, events } = fakes();
    await publishRun(input(), deps);
    const gitCalls = events.filter((e) => e.startsWith("git:"));
    expect(gitCalls.slice(0, 2)).toEqual([
      "git:init -q",
      "git:remote add origin https://github.com/gokulsankar2/tasklane-auto.git",
    ]);
    expect(gitCalls).toContain(
      "git:config --local --add credential.helper !gh auth git-credential",
    );
    expect(events.join("\n")).not.toMatch(/ghp_|token|x-access/i);
  });
  it("does not re-init an existing data clone", async () => {
    const { deps, events } = fakes({ hasGit: true });
    await publishRun(input(), deps);
    expect(events).not.toContain("git:init -q");
  });
  it("reports a failing recorder and stops, without throwing", async () => {
    const { deps, calls, files } = fakes({ code: (n) => (n === 2 ? 1 : 0) });
    const out = await publishRun(input(), deps);
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/first exited 1/);
    expect(calls).toHaveLength(2);
    expect(files.size).toBe(0);
  });
  it("reports a push that did not reach the remote", async () => {
    const { deps } = fakes({ remoteHead: "def5678" });
    const out = await publishRun(input(), deps);
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/not at abc1234/);
  });
  it("reports an exception from the recorder", async () => {
    const { deps } = fakes();
    deps.recordMain = async () => {
      throw new Error("boom");
    };
    expect(await publishRun(input(), deps)).toMatchObject({ ok: false, error: "boom" });
  });
});

describe("withPublishOutcome", () => {
  it("records the outcome and leaves status alone", () => {
    const ok = withPublishOutcome(result, { ok: true, recorderRunId: "s1-als-auto-1" });
    expect(ok).toMatchObject({ published: true, status: "pass", recorderRunId: "s1-als-auto-1" });
    expect(ok.publishError).toBeUndefined();
    const bad = withPublishOutcome(result, { ok: false, recorderRunId: "x", error: "nope" });
    expect(bad).toMatchObject({ published: false, publishError: "nope", status: "pass" });
  });
  it("names recorder run ids", () => {
    expect(recorderRunId("control", "auto-1")).toBe("s1-control-auto-1");
  });
});
