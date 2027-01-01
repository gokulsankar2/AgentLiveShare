import { expect, it } from "vitest";
import { ARMS, endedRight, PAIRS, verdict } from "./step1-verdict.mjs";

/** Three equal runs per cell, at the given cost per arm. */
const runs = (cost, wrong = () => false) =>
  PAIRS.flatMap((pair) =>
    ARMS.flatMap((arm) =>
      [0, 1, 2].map((i) => ({ pair, arm, tokens: cost[arm], right: !wrong(pair, arm, i) })),
    ),
  );

it("builds the hook only when it beats both", () => {
  expect(verdict(runs({ nothing: 100, lines: 90, hook: 70 })).next).toBe("build the hook");
  expect(verdict(runs({ nothing: 100, lines: 80, hook: 70 })).next).toBe("publish the lines");
  expect(verdict(runs({ nothing: 100, lines: 90, hook: 80 })).next).toBe("stop");
  expect(verdict(runs({ nothing: 100, lines: 100, hook: 100 })).next).toBe("stop");
});
it("counts a wrong ending as the highest cost of its pair", () => {
  const v = verdict(
    runs(
      { nothing: 100, lines: 90, hook: 50 },
      (p, a, i) => p === "clash" && a === "hook" && i < 2,
    ),
  );
  expect(v.cells["clash hook"]).toEqual({ n: 3, right: 1, median: 100 });
  expect(v.hook).toEqual(["late", "duplicate"]);
});
it("leaves the duplicate endings to a person, and calls stopping elsewhere wrong", () => {
  const end = (pair, outcome) => endedRight({ pair, attempts: [{ outcome }] });
  expect(end("duplicate", "no_work")).toBeNull();
  expect(end("duplicate", "landed")).toBeNull();
  expect(end("duplicate", "conflict")).toBe(false);
  expect(end("clash", "no_work")).toBe(false);
  expect(end("late", "landed")).toBe(true);
});
