import { describe, expect, it } from "vitest";
import { isNewestRun } from "./rejudge.ts";

describe("rejudge guard", () => {
  it("only the newest run can be re-judged: every later run resets the test repo", () => {
    const runs = ["auto-20261213-053936", "auto-20261213-060039", "auto-20261213-043851"];
    expect(isNewestRun("auto-20261213-060039", runs)).toBe(true);
    expect(isNewestRun("auto-20261213-053936", runs)).toBe(false);
    expect(isNewestRun("auto-20261213-060039", [])).toBe(false);
  });
});
