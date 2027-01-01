import { describe, expect, it } from "vitest";
import { canKeepBoth, keepBothAttributes } from "./keep-both.js";

// docs/ARCHITECTURE.md §2.6, What breaks.

const conflict = (ours: string, theirs: string, base = "") =>
  `<<<<<<< a\n${ours}||||||| b\n${base}=======\n${theirs}>>>>>>> c\n`;
const CARD = ".card {\n  display: inline-flex;\n}\n";
const PICKER = ".picker {\n  display: inline-flex;\n}\n";
const css = (merged: string, base: string | undefined = "a {\n}\n") =>
  canKeepBoth("client/src/styles.css", merged, base);
const ts = (merged: string, base = "const old = 1;\n") => canKeepBoth("src/a.ts", merged, base);

describe("canKeepBoth", () => {
  it("is true when both sides only added whole blocks", () => {
    expect(css(`a {\n}\n${conflict(CARD, PICKER)}`)).toBe(true);
    expect(
      ts(
        conflict('it("adds", () => {\n  add(1);\n});\n', 'it("drops", () => {\n  drop(1);\n});\n'),
      ),
    ).toBe(true);
  });

  it("is false when either changed or removed a line", () => {
    expect(ts(conflict("const old = 2;\n", "const old = 3;\n", "const old = 1;\n"))).toBe(false);
    expect(ts(conflict("", "const old = 3;\n", "const old = 1;\n"))).toBe(false);
  });

  it("is false when one of several conflicts isn't that simple", () => {
    const hard = conflict("let b = 2;\n", "let b = 3;\n", "let b = 1;\n");
    expect(ts(`${conflict("one();\n", "two();\n")}${hard}`)).toBe(false);
  });

  it("is false when both add the same name, also at different places", () => {
    expect(ts(conflict("  dueDate: string;\n", "  dueDate: Date | null;\n"))).toBe(false);
    expect(
      ts(`${conflict("dueDate();\n", "two();\n")}x\n${conflict("three();\n", "dueDate();\n")}`),
    ).toBe(false);
    expect(css(conflict(CARD, ".card {\n  color: red;\n}\n"))).toBe(false);
    expect(css(conflict("  --gap: 1rem;\n", "  --gap: 2rem;\n"))).toBe(false);
  });

  it("is false when both add the same line, even of known words", () => {
    const same = "const old = 1;\n";
    expect(ts(conflict(`${same}one();\n`, `${same}two();\n`))).toBe(false);
  });

  it("is false for half a block", () => {
    expect(css(conflict(".card {\n  gap: 1rem;\n", ".picker {\n  gap: 2rem;\n"))).toBe(false);
  });

  it("is false when the markers can't be told from the text", () => {
    expect(ts(conflict("Title\n=======\n", "two\n"))).toBe(false);
    // Without diff3 there is no telling whether lines were changed.
    expect(ts("<<<<<<< a\none\n=======\ntwo\n>>>>>>> c\n")).toBe(false);
    expect(ts("<<<<<<< a\none\n||||||| b\n")).toBe(false);
    expect(ts("no conflict\n")).toBe(false);
  });

  it("is false for a file both added, and for ones where commas or tools matter", () => {
    const simple = conflict("one\n", "two\n");
    expect(canKeepBoth("a.md", simple, undefined)).toBe(false);
    for (const f of ["package.json", "yarn.lock", "x/pnpm-lock.yaml", "go.sum", "app/[id].tsx"])
      expect(canKeepBoth(f, simple, "")).toBe(false);
    expect(canKeepBoth("a.md", simple, "")).toBe(true);
  });
});

it("keepBothAttributes names exactly these files", () => {
  expect(keepBothAttributes(["README.md", "a/b.css", "a b.css", "*.ts"])).toBe(
    "/README.md merge=union\n/a/b.css merge=union\n",
  );
});
