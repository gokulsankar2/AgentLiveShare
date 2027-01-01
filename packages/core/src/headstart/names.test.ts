import { describe, expect, it } from "vitest";
import { countWords, goneWords, removedWords } from "./names.js";

const diff = (...lines: string[]) =>
  ["--- a/x.ts", "+++ b/x.ts", "@@ -1 +1 @@", ...lines].join("\n");
const theirs = diff(
  "-  priority: TaskPriority;",
  "-const rank = tasks.map((t) => t.priority);",
  "+  urgency: number;",
  "+const rank = tasks.map((t) => t.urgency);",
);

describe("names that a teammate removed", () => {
  it("finds the ones that new lines here use", () => {
    const mine = diff("+sort(tasks, (t) => t.priority + t.rank);", "-old(priority);");
    expect([...removedWords(mine, theirs)]).toEqual([["priority", 2]]);
  });

  it("ignores names that only moved, that went once, or that lines here remove too", () => {
    expect(removedWords(diff("+rank(tasks);"), theirs).size).toBe(0);
    expect(removedWords(diff("+let x: TaskPriority;"), theirs).size).toBe(0);
    expect(removedWords(diff("-f(priority);"), theirs).size).toBe(0);
  });

  it("keeps the ones of which at most half are left", () => {
    const removed = new Map([
      ["ownerId", 98],
      ["priority", 40],
      ["format", 3],
      ["gone", 2],
    ]);
    const left = new Map([
      // Another type has a field of that name, and old data is still read.
      ["ownerId", 38],
      ["priority", 2],
      ["format", 90],
    ]);
    expect(goneWords(removed, left)).toEqual(["ownerId", "priority", "gone"]);
  });

  it("counts words, not parts of them, numbers or very long strings", () => {
    const counts = countWords(`a.assigneeId !== assigneeIds[0] // 1234 ${"x".repeat(200)} $el`);
    expect(counts.get("assigneeId")).toBe(1);
    expect([...counts.keys()].every((w) => w.length <= 60 && !/^\d/.test(w))).toBe(true);
    expect(counts.get("$el")).toBe(1);
  });
});
