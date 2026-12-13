import { describe, expect, it } from "vitest";
import { decideLock, parseLock } from "./lock.ts";

const lock = { pid: 42, runId: "r", startedAt: 1 };
describe("decideLock", () => {
  it("takes a free lock", () => expect(decideLock(null, () => true)).toEqual({ action: "take" }));
  it("replaces a stale lock", () =>
    expect(decideLock(lock, () => false)).toEqual({ action: "replace_stale", stale: lock }));
  it("refuses a live lock", () =>
    expect(decideLock(lock, (p) => p === 42)).toEqual({ action: "refuse", holder: lock }));
  it("parses lock files defensively", () => {
    expect(parseLock(JSON.stringify(lock))).toEqual(lock);
    expect(parseLock("junk")).toBeNull();
    expect(parseLock("{}")).toBeNull();
  });
});
