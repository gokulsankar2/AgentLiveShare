import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { hasCommitBy } from "./probes.ts";
import {
  archiveRef,
  baselineFromRefs,
  type Guard,
  insideDir,
  parseLsRemote,
  resetRemote,
  verifyResetRefs,
  wipeState,
} from "./reset.ts";

const SHA = "a".repeat(40);

describe("reset helpers", () => {
  it("parses ls-remote and prefers the peeled tag", () => {
    const refs = parseLsRemote(
      `${SHA}\trefs/heads/main\n${"b".repeat(40)}\trefs/tags/v0-baseline\n${"c".repeat(40)}\trefs/tags/v0-baseline^{}\n`,
    );
    expect(refs.get("refs/heads/main")).toBe(SHA);
    expect(baselineFromRefs(refs)).toBe("c".repeat(40));
    expect(baselineFromRefs(new Map([["refs/tags/v0-baseline", SHA]]))).toBe(SHA);
    expect(baselineFromRefs(new Map())).toBeNull();
  });
  it("names archive refs", () =>
    expect(archiveRef("r1", "feature/x")).toBe("refs/archive/before-r1/feature/x"));
  it("verifies the final ref set", () => {
    const ok = new Map([
      ["refs/heads/main", SHA],
      ["refs/heads/staging", SHA],
      ["refs/tags/t", "z"],
    ]);
    expect(verifyResetRefs(ok, SHA)).toEqual([]);
    const bad = new Map([
      ["refs/heads/main", SHA],
      ["refs/heads/staging", "d".repeat(40)],
      ["refs/heads/agent-sync", SHA],
    ]);
    expect(verifyResetRefs(bad, SHA)).toHaveLength(2);
    const withData = new Map([...ok, ["refs/heads/eval-data", "e".repeat(40)]]);
    expect(verifyResetRefs(withData, SHA)).toEqual([]);
  });
  it("checks paths inside a dir", () => {
    expect(insideDir("/w/state/first", "/w")).toBe(true);
    expect(insideDir("/w", "/w")).toBe(false);
    expect(insideDir("/w-evil/x", "/w")).toBe(false);
    expect(insideDir("/w/../x", "/w")).toBe(false);
  });
  it("refuses to wipe outside the work dir", async () => {
    await expect(wipeState("/tmp/elsewhere", "/tmp/work")).rejects.toThrow();
  });
  it("finds the staging author", () => {
    expect(hasCommitBy("als-sim-second\nals-sim-first\n", "als-sim-first")).toBe(true);
    expect(hasCommitBy("als-sim-second\nals-sim-first-x\n", "als-sim-first")).toBe(false);
    expect(hasCommitBy("", "als-sim-first")).toBe(false);
  });
});

describe("resetRemote against local bare repos", () => {
  const dir = mkdtempSync(join(tmpdir(), "als-reset-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const g = (cwd: string, ...a: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], {
      cwd,
      encoding: "utf8",
    }).trim();
  const guard: Guard = {
    checkTestRepo: (s) => ({ ok: true, slug: s }),
    checkClone: () => ({ ok: true }),
  };

  it("archives, forces, deletes and verifies", async () => {
    const bare = join(dir, "remote.git");
    const clone = join(dir, "work", "clones", "first");
    mkdirSync(join(dir, "work", "clones"), { recursive: true });
    g(dir, "init", "-q", "--bare", "-b", "main", bare);
    const seed = join(dir, "seed");
    g(dir, "clone", "-q", bare, seed);
    writeFileSync(join(seed, "a"), "1");
    g(seed, "add", ".");
    g(seed, "commit", "-qm", "base");
    g(seed, "tag", "-a", "v0-baseline", "-m", "base");
    g(seed, "push", "-q", "origin", "main", "HEAD:refs/heads/staging", "v0-baseline");
    const baseline = g(seed, "rev-parse", "HEAD");
    writeFileSync(join(seed, "a"), "2");
    g(seed, "commit", "-qam", "work");
    const moved = g(seed, "rev-parse", "HEAD");
    g(
      seed,
      "push",
      "-q",
      "--force",
      "origin",
      "HEAD:refs/heads/staging",
      "HEAD:refs/heads/feature/x",
      "HEAD:refs/heads/agent-sync",
    );
    g(dir, "clone", "-q", bare, clone);

    const logs: string[] = [];
    const plan = await resetRemote({
      clone,
      workDir: join(dir, "work"),
      testRepo: "o/n",
      runId: "r1",
      dryRun: false,
      guard,
      log: (m) => logs.push(m),
    });
    expect(plan.deleteBranches.sort()).toEqual(["agent-sync", "feature/x"]);
    const refs = parseLsRemote(g(bare, "for-each-ref", "--format=%(objectname)\t%(refname)"));
    expect(refs.get("refs/heads/staging")).toBe(baseline);
    expect(refs.get("refs/heads/main")).toBe(baseline);
    expect(refs.get("refs/heads/feature/x")).toBeUndefined();
    expect(refs.get("refs/archive/before-r1/staging")).toBe(moved);
    expect(refs.get("refs/archive/before-r1/feature/x")).toBe(moved);
  }, 15_000);

  it("dry run changes nothing", async () => {
    const clone = join(dir, "work", "clones", "first");
    const before = g(dir, "--git-dir", join(dir, "remote.git"), "for-each-ref");
    await resetRemote({
      clone,
      workDir: join(dir, "work"),
      testRepo: "o/n",
      runId: "r2",
      dryRun: true,
      guard,
      log: () => {},
    });
    expect(g(dir, "--git-dir", join(dir, "remote.git"), "for-each-ref")).toBe(before);
  });

  it("stops when the guard fails", async () => {
    const bad: Guard = { ...guard, checkTestRepo: () => ({ ok: false, reason: "nope" }) };
    await expect(
      resetRemote({
        clone: "/x",
        workDir: "/w",
        testRepo: "o/n",
        runId: "r",
        dryRun: false,
        guard: bad,
        log: () => {},
      }),
    ).rejects.toThrow("nope");
  });
});
