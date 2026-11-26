import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyEntry,
  emptyOverlay,
  isValidClaimGlob,
  MAX_ENTRY_BYTES,
  type OutboxEntry,
  pruneOverlay,
  readOutbox,
  writeOutboxEntry,
} from "./outbox.js";

// docs/ARCHITECTURE.md §1.1 #3 / §2.5: the file-based outbox between als-mcp and the daemon.

const T0 = Date.parse("2026-11-21T10:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const base = { v: 1 as const, sid8: "aaaaaaaa", at: iso(T0) };

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "als-outbox-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("outbox: entries", () => {
  it("accepts repo-relative claim globs only", () => {
    for (const g of ["src/auth/**", "README.md", "*.ts", "a/b/c.json"])
      expect(isValidClaimGlob(g)).toBe(true);
    for (const g of [
      "",
      "/etc/**",
      "../x",
      "a/../b",
      "a//b",
      "a\\b",
      "has space",
      "x".repeat(201),
    ]) {
      expect(isValidClaimGlob(g)).toBe(false);
    }
  });

  it("renews a claim without losing its place in the claim order", () => {
    let o = applyEntry(
      emptyOverlay(),
      { ...base, op: "claim", globs: ["src/**"], ttlMinutes: 30 },
      T0,
    );
    expect(o.claims).toEqual([{ glob: "src/**", since: iso(T0), until: iso(T0 + 30 * 60_000) }]);
    o = applyEntry(
      o,
      { ...base, op: "claim", globs: ["src/**"], ttlMinutes: 60 },
      T0 + 10 * 60_000,
    );
    expect(o.claims).toEqual([{ glob: "src/**", since: iso(T0), until: iso(T0 + 70 * 60_000) }]);
  });

  it("keeps a renewed claim's place for at most the 120-min TTL, then starts it over", () => {
    const claim = { ...base, op: "claim" as const, globs: ["src/**"], ttlMinutes: 120 };
    let o = applyEntry(emptyOverlay(), claim, T0);
    o = applyEntry(o, claim, T0 + 60 * 60_000);
    // Capped at since + 120 min: readers drop a claim spanning more than the TTL.
    expect(o.claims).toEqual([{ glob: "src/**", since: iso(T0), until: iso(T0 + 120 * 60_000) }]);
    o = applyEntry(o, claim, T0 + 119 * 60_000);
    expect(o.claims[0]?.since).toBe(iso(T0));
    // Past the cap (the claim lapsed): a re-claim is a new claim, at the back of the order.
    o = applyEntry(o, claim, T0 + 121 * 60_000);
    expect(o.claims).toEqual([
      { glob: "src/**", since: iso(T0 + 121 * 60_000), until: iso(T0 + 241 * 60_000) },
    ]);
  });

  it("keeps at most 5 claims, dropping the ones expiring soonest", () => {
    let o = emptyOverlay();
    for (let i = 0; i < 6; i++) {
      o = applyEntry(o, { ...base, op: "claim", globs: [`d${i}/**`], ttlMinutes: 10 + i }, T0);
    }
    expect(o.claims.map((c) => c.glob).sort()).toEqual([
      "d1/**",
      "d2/**",
      "d3/**",
      "d4/**",
      "d5/**",
    ]);
  });

  it("releases some or all claims, and drops expired ones", () => {
    let o = applyEntry(
      emptyOverlay(),
      { ...base, op: "claim", globs: ["a/**", "b/**"], ttlMinutes: 5 },
      T0,
    );
    o = applyEntry(o, { ...base, op: "release", globs: ["a/**"] }, T0);
    expect(o.claims.map((c) => c.glob)).toEqual(["b/**"]);
    expect(applyEntry(o, { ...base, op: "release" }, T0).claims).toEqual([]);
    expect(pruneOverlay(o, T0 + 5 * 60_000).claims).toEqual([]);
    expect(pruneOverlay(o, T0)).toBe(o);
  });

  it("keeps the 3 newest notes", () => {
    let o = emptyOverlay();
    for (let i = 0; i < 4; i++)
      o = applyEntry(o, { ...base, op: "note", text: `note ${i}`, to: "*" }, T0 + i);
    expect(o.notes.map((n) => n.text)).toEqual(["note 1", "note 2", "note 3"]);
    expect(o.notes[2]).toEqual({ to: "*", text: "note 3", at: iso(T0 + 3) });
  });
});

describe("outbox: files", () => {
  it("round-trips entries in the order they were written", async () => {
    const entries: OutboxEntry[] = [
      { ...base, op: "claim", globs: ["src/**"], ttlMinutes: 60 },
      { ...base, op: "note", text: "Refactoring session.ts", to: "bob" },
    ];
    for (const e of entries) await writeOutboxEntry(root, e);
    const { entries: read, rejected } = await readOutbox(root);
    expect(rejected).toBe(0);
    expect(read.map((r) => r.entry.op)).toEqual(["claim", "note"]);
  });

  it("keeps many writes in the same millisecond in order", async () => {
    for (let i = 0; i < 30; i++) {
      await writeOutboxEntry(root, { ...base, op: "note", text: `n${i}`, to: "*" });
    }
    const { entries } = await readOutbox(root);
    expect(entries.map((e) => (e.entry.op === "note" ? e.entry.text : ""))).toEqual(
      Array.from({ length: 30 }, (_, i) => `n${i}`),
    );
  });

  it("refuses to write an invalid entry", async () => {
    await expect(
      writeOutboxEntry(root, { ...base, op: "claim", globs: ["/etc/passwd"], ttlMinutes: 60 }),
    ).rejects.toThrow();
  });

  it("deletes invalid, oversized and non-JSON files instead of applying them", async () => {
    const dir = join(root, "outbox");
    await mkdir(dir);
    await writeFile(join(dir, "1-bad.json"), "{nope");
    await writeFile(
      join(dir, "2-wrong.json"),
      JSON.stringify({ ...base, op: "claim", globs: ["../x"], ttlMinutes: 5 }),
    );
    await writeFile(
      join(dir, "3-huge.json"),
      JSON.stringify({ ...base, op: "note", to: "*", text: "x".repeat(MAX_ENTRY_BYTES) }),
    );
    await writeFile(
      join(dir, "4-ttl.json"),
      JSON.stringify({ ...base, op: "claim", globs: ["a/**"], ttlMinutes: 999 }),
    );
    await writeFile(join(dir, "5-ok.json.tmp"), "{}"); // an in-flight temp file is left alone
    const { entries, rejected } = await readOutbox(root);
    expect(entries).toEqual([]);
    expect(rejected).toBe(4);
    expect(await readdir(dir)).toEqual(["5-ok.json.tmp"]);
  });

  it("returns nothing when there's no outbox yet", async () => {
    expect(await readOutbox(join(root, "missing"))).toEqual({ entries: [], rejected: 0 });
  });
});
