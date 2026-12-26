import { describe, expect, it } from "vitest";
import { parseLandingArgs } from "./run-landing.ts";

const opts = { home: "/h", now: 0 };

describe("run-landing flags", () => {
  it("takes the three arms and run-scenario's limits, and never publishes", () => {
    for (const arm of ["als", "control", "fetch"]) {
      const r = parseLandingArgs(
        ["--arm", arm, "--work-dir", "/w", "--max-five-hour-pct", "50", "--yes"],
        opts,
      );
      expect(r).toMatchObject({
        ok: true,
        config: { arm, workDir: "/w", publish: false, yes: true, limits: { maxFiveHour: 0.5 } },
      });
    }
  });
  it("needs an arm and a work dir, and keeps the model fixed", () => {
    expect(parseLandingArgs(["--work-dir", "/w"], opts).ok).toBe(false);
    expect(parseLandingArgs(["--arm", "als"], opts).ok).toBe(false);
    expect(parseLandingArgs(["--arm", "als", "--work-dir", "/w", "--model", "x"], opts).ok).toBe(
      false,
    );
    expect(parseLandingArgs(["--arm", "als", "--work-dir", "/w", "--no-publish"], opts).ok).toBe(
      false,
    );
  });
});
