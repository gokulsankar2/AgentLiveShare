import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeProjectSlug } from "@als/core";
import { describe, expect, it } from "vitest";
import { parseHandoffArgs, setAsideMemory } from "./run-handoff.ts";

const opts = { home: "/h", now: 0 };

describe("run-handoff flags", () => {
  it("has its own time and turn defaults, which the command line overrides", () => {
    const r = parseHandoffArgs(["--step", "first", "--work-dir", "/w", "--yes"], opts);
    expect(r).toMatchObject({
      ok: true,
      step: "first",
      config: {
        arm: "als",
        publish: false,
        limits: {
          sessionTimeoutMs: 45 * 60_000,
          runTimeoutMs: 60 * 60_000,
          maxTurnsPerSession: 300,
          sessionBudgetUsd: 15,
          totalBudgetUsd: 40,
        },
      },
    });
    expect(
      parseHandoffArgs(
        ["--step", "second", "--arm", "control", "--work-dir", "/w", "--max-turns", "5"],
        opts,
      ),
    ).toMatchObject({ ok: true, config: { arm: "control", limits: { maxTurnsPerSession: 5 } } });
  });
  it.each([
    [["--work-dir", "/w"]],
    [["--step", "second", "--work-dir", "/w"]],
    [["--step", "second", "--arm", "fetch", "--work-dir", "/w"]],
    [["--step", "first", "--arm", "control", "--work-dir", "/w"]],
    [["--step", "first"]],
    [["--step", "first", "--work-dir", "/w", "--model", "x"]],
  ])("refuses %j", (argv) => {
    expect(parseHandoffArgs(argv, opts).ok).toBe(false);
  });
});

it("takes the second prompt with or without the spec, with it by default", () => {
  const base = ["--step", "second", "--arm", "als", "--work-dir", "/w"];
  expect(parseHandoffArgs(base, opts)).toMatchObject({ ok: true, promptKind: "full" });
  expect(parseHandoffArgs([...base, "--prompt", "brief"], opts)).toMatchObject({
    ok: true,
    promptKind: "brief",
  });
  expect(parseHandoffArgs([...base, "--prompt", "note"], opts).ok).toBe(false);
  const first = ["--step", "first", "--work-dir", "/w", "--prompt"];
  expect(parseHandoffArgs([...first, "note"], opts)).toMatchObject({
    ok: true,
    promptKind: "note",
  });
  expect(parseHandoffArgs([...first, "plain"], opts)).toMatchObject({
    ok: true,
    promptKind: "plain",
  });
  expect(parseHandoffArgs([...base, "--prompt", "plain"], opts).ok).toBe(false);
  expect(parseHandoffArgs([...first, "brief"], opts).ok).toBe(false);
});

it("takes the state of the second developer's clone, stale by default", () => {
  const base = ["--step", "second", "--arm", "control", "--work-dir", "/w"];
  expect(parseHandoffArgs(base, opts)).toMatchObject({ ok: true, clone: "stale" });
  expect(parseHandoffArgs([...base, "--clone", "fetched"], opts)).toMatchObject({
    ok: true,
    clone: "fetched",
  });
  expect(parseHandoffArgs([...base, "--clone", "new"], opts).ok).toBe(false);
  expect(
    parseHandoffArgs(["--step", "first", "--work-dir", "/w", "--clone", "fetched"], opts).ok,
  ).toBe(false);
});

it("adds the CLAUDE.md line in the first step only; the second gets it from the saved state", () => {
  const first = ["--step", "first", "--work-dir", "/w"];
  expect(parseHandoffArgs(first, opts)).toMatchObject({ ok: true, claudeMd: "baseline" });
  expect(parseHandoffArgs([...first, "--claude-md", "line"], opts)).toMatchObject({
    ok: true,
    claudeMd: "line",
  });
  expect(parseHandoffArgs([...first, "--claude-md", "x"], opts).ok).toBe(false);
  const second = ["--step", "second", "--arm", "control", "--work-dir", "/w"];
  expect(parseHandoffArgs([...second, "--claude-md", "line"], opts).ok).toBe(false);
});

it("moves a clone's Claude memory out of the way, once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "als-handoff-"));
  const projects = join(dir, "projects");
  const memory = join(projects, claudeProjectSlug("/w/clones/second"), "memory");
  await mkdir(memory, { recursive: true });
  expect(await setAsideMemory(projects, "/w/clones/second", dir)).toBe(false);
  await writeFile(join(memory, "MEMORY.md"), "the feature is half done");
  expect(await setAsideMemory(projects, "/w/clones/second", dir)).toBe(true);
  expect(await readdir(join(dir, "previous-memory"))).toEqual(["MEMORY.md"]);
  expect(await setAsideMemory(projects, "/w/clones/second", dir)).toBe(false);
  await rm(dir, { recursive: true, force: true });
});
