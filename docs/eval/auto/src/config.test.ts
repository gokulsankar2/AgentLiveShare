import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, parseRunArgs } from "./config.ts";

const opts = { home: "/home/u", now: Date.UTC(2026, 11, 12, 3, 4, 5) };
const parse = (a: string[]) => parseRunArgs(a, opts);

describe("parseRunArgs", () => {
  it("defaults to the start-together rule and accepts the human one", () => {
    const parse = (a: string[]) => parseRunArgs(a, { home: "/h", now: 0 });
    const d = parse([]);
    const w = parse(["--start-rule", "work"]);
    expect(d.ok && d.config.startRule).toBe("together");
    expect(w.ok && w.config.startRule).toBe("work");
    expect(parse(["--start-rule", "later"]).ok).toBe(false);
  });
  it("applies defaults", () => {
    const r = parse([]);
    if (!r.ok) throw new Error(r.error);
    expect(r.config).toMatchObject({
      testRepo: "gokulsankar2/tasklane-auto",
      workDir: "/home/u/.als-eval-auto",
      runId: "auto-20261212-030405",
      limits: DEFAULT_LIMITS,
      logins: { first: "als-sim-first", second: "als-sim-second" },
      goFallbackMs: 120_000,
      dryRun: false,
      grade: true,
      yes: false,
      arm: "als",
      publish: true,
    });
  });

  it("parses --arm and --no-publish", () => {
    const r = parse(["--arm", "control", "--no-publish"]);
    if (!r.ok) throw new Error(r.error);
    expect(r.config).toMatchObject({
      arm: "control",
      publish: false,
      runId: "auto-20261212-030405",
    });
    const a = parse(["--arm=als"]);
    if (!a.ok) throw new Error(a.error);
    expect(a.config.arm).toBe("als");
  });

  it("rejects an unknown arm", () => {
    const r = parse(["--arm", "both"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/--arm must be als or control/);
  });

  it("parses numeric flags and booleans", () => {
    const r = parse([
      "--max-turns=50",
      "--session-timeout-min",
      "10",
      "--session-budget-usd",
      "2.5",
      "--total-budget-usd",
      "9",
      "--run-timeout-min",
      "60",
      "--go-fallback-sec",
      "30",
      "--run-id",
      "my.run-1",
      "--dry-run",
      "--no-grade",
      "--yes",
    ]);
    if (!r.ok) throw new Error(r.error);
    expect(r.config.limits).toEqual({
      maxTurnsPerSession: 50,
      sessionTimeoutMs: 600_000,
      sessionBudgetUsd: 2.5,
      totalBudgetUsd: 9,
      runTimeoutMs: 3_600_000,
      maxFiveHour: 0.95,
      maxWeekly: 0.9,
    });
    expect(r.config).toMatchObject({
      goFallbackMs: 30_000,
      runId: "my.run-1",
      dryRun: true,
      grade: false,
      yes: true,
    });
  });

  it.each([
    ["--max-turns", "0"],
    ["--max-turns", "1.5"],
    ["--max-turns", "2001"],
    ["--max-turns", "abc"],
    ["--session-budget-usd", "-1"],
    ["--session-budget-usd", "Infinity"],
    ["--total-budget-usd", "201"],
    ["--session-timeout-min", "601"],
    ["--run-timeout-min", "0"],
    ["--go-fallback-sec", "NaN"],
    ["--run-id", "../evil"],
    ["--run-id", "-x"],
  ])("rejects %s %s", (flag, v) => {
    expect(parse([flag, v]).ok).toBe(false);
  });

  it("rejects session budget above total", () => {
    const r = parse(["--session-budget-usd", "50", "--total-budget-usd", "40"]);
    expect(r.ok).toBe(false);
  });

  it.each([["--model", "x"], ["--model=opus"], ["--effort", "high"], ["--effort=low"]])(
    "rejects %s as fixed",
    (...a) => {
      const r = parse(a);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain("fixed at claude-sonnet-5-5/medium");
    },
  );

  it("rejects unknown flags", () => {
    expect(parse(["--bogus"]).ok).toBe(false);
  });

  it("does not validate the repo here", () => {
    expect(parse(["--test-repo", "someone/else"]).ok).toBe(true);
  });
});

describe("plan usage flags", () => {
  it("defaults and parses percentages into fractions", () => {
    const d = parse([]);
    if (!d.ok) throw new Error(d.error);
    expect(d.config.limits).toMatchObject({ maxFiveHour: 0.95, maxWeekly: 0.9 });
    const r = parse(["--max-five-hour-pct", "50", "--max-weekly-pct=60"]);
    if (!r.ok) throw new Error(r.error);
    expect(r.config.limits).toMatchObject({ maxFiveHour: 0.5, maxWeekly: 0.6 });
  });
  it("rejects bad values", () => {
    expect(parse(["--max-five-hour-pct", "101"]).ok).toBe(false);
    expect(parse(["--max-weekly-pct", "0"]).ok).toBe(false);
  });
});
