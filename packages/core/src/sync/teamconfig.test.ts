import { describe, expect, it } from "vitest";
import type { AgentCard } from "../schema.js";
import { ABANDONED_GC_MS, MAX_GC_PER_RUN, OWN_ENDED_GC_MS, planGc } from "./gc.js";
import { MemoryRemote, MemoryTransport } from "./memory.js";
import { emptyView, mergeCard } from "./merge.js";
import { Poller } from "./poller.js";
import {
  MAX_TEAM_CONFIG_BYTES,
  mergeRedactConfig,
  parseTeamConfig,
  TEAM_CONFIG_PATH,
} from "./teamconfig.js";
import { agentPath } from "./transport.js";

// docs/ARCHITECTURE.md §2.3 layer 5 (team config) and §2.4 (History and GC).

const T0 = Date.parse("2026-11-22T10:00:00Z");
const DAY = 24 * 60 * 60_000;

describe("team config: .agents/config.json", () => {
  it("parses the three lists and ignores unknown keys", () => {
    expect(
      parseTeamConfig(
        JSON.stringify({
          v: 1,
          extraPatterns: ["ACME-[0-9]+"],
          allowlist: ["dev@example.com"],
          neverSyncPaths: ["secrets/**"],
          future: true,
        }),
      ),
    ).toEqual({
      ok: true,
      config: {
        extraPatterns: ["ACME-[0-9]+"],
        allowlist: ["dev@example.com"],
        neverSyncPaths: ["secrets/**"],
      },
    });
    expect(parseTeamConfig("{}")).toEqual({ ok: true, config: {} });
  });

  it("rejects oversized, non-JSON, wrongly shaped configs and unsafe patterns", () => {
    expect(parseTeamConfig("x".repeat(MAX_TEAM_CONFIG_BYTES + 1))).toEqual({
      ok: false,
      reason: "too large",
    });
    expect(parseTeamConfig("{nope")).toEqual({ ok: false, reason: "not valid JSON" });
    expect(parseTeamConfig(JSON.stringify({ neverSyncPaths: "secrets/**" })).ok).toBe(false);
    expect(parseTeamConfig(JSON.stringify({ v: 2 })).ok).toBe(false);
    // Nested quantifiers / groups are outside the Week-1 safe subset (ReDoS).
    expect(parseTeamConfig(JSON.stringify({ extraPatterns: ["(a+)+$"] }))).toEqual({
      ok: false,
      reason: "an extraPatterns entry is outside the safe regex subset",
    });
  });

  it("merges local and team lists", () => {
    expect(
      mergeRedactConfig(
        { neverSyncPaths: ["a"] },
        { neverSyncPaths: ["b"], allowlist: ["c".repeat(8)] },
      ),
    ).toEqual({
      extraPatterns: [],
      allowlist: ["cccccccc"],
      neverSyncPaths: ["a", "b"],
    });
  });

  it("the poller loads it, re-reads it only when it changes, and reports when it's known", async () => {
    let now = T0;
    const remote = new MemoryRemote(() => now);
    const t = new MemoryTransport(remote);
    const p = new Poller({ transport: t, clock: () => now });
    expect(p.configKnown).toBe(false);
    await p.poll();
    expect(p.configKnown).toBe(true);
    expect(p.teamConfig).toEqual({ kind: "none" });

    const sha = remote.commit(TEAM_CONFIG_PATH, JSON.stringify({ neverSyncPaths: ["secrets/**"] }));
    now += 10_000;
    await p.poll();
    expect(p.teamConfig).toMatchObject({ kind: "ok", config: { neverSyncPaths: ["secrets/**"] } });
    const blobs = t.calls.readBlob;
    remote.commit(agentPath("bob--0badc0de"), "{}"); // the branch moves, the config doesn't
    now += 10_000;
    await p.poll();
    expect(t.calls.readBlob).toBe(blobs + 1); // only Bob's blob

    remote.commit(TEAM_CONFIG_PATH, JSON.stringify({ extraPatterns: ["(a+)+"] }), sha);
    now += 10_000;
    await p.poll();
    expect(p.teamConfig).toMatchObject({ kind: "invalid" });
    remote.remove(TEAM_CONFIG_PATH);
    now += 10_000;
    await p.poll();
    // One read without it could be stale: the last config still applies...
    expect(p.teamConfig).toMatchObject({ kind: "invalid" });
    remote.commit(agentPath("dan--0000000d"), "{}");
    now += 10_000;
    await p.poll();
    // ...a second read in a row confirms it's gone.
    expect(p.teamConfig).toEqual({ kind: "none" });
  });

  it("isn't known after a failed first read", async () => {
    const remote = new MemoryRemote(() => T0);
    const p = new Poller({
      transport: new MemoryTransport(remote, { unavailableRate: 1 }),
      clock: () => T0,
    });
    await p.poll();
    expect(p.configKnown).toBe(false);
  });
});

const card = (
  agentId: string,
  ageMs: number,
  status: AgentCard["status"] = "active",
): AgentCard => ({
  v: 1,
  agentId,
  owner: { login: agentId.split("--")[0] as string },
  tool: "claude-code",
  seq: 1,
  updatedAt: new Date(T0 - ageMs).toISOString(),
  status,
  git: { branch: "main", head: "abc1234" },
  intent: "",
  summary: "",
  tasks: [],
  files: { modified: [], inProgress: [] },
  claims: [],
  decisions: [],
  blockers: [],
  notes: [],
  meta: { distillTier: 1, redactions: 0, engine: "0.1.0" },
});

describe("gc: which cards to delete", () => {
  const view = (cards: AgentCard[]) =>
    cards.reduce((v, c) => mergeCard(v, c, `sha-${c.agentId}`, T0).view, emptyView());

  it("deletes our own ended cards after 7 days and anyone's after 30, oldest first", () => {
    const v = view([
      card("me--00000001", OWN_ENDED_GC_MS + DAY, "ended"), // mine, ended 8 days ago
      card("me--00000002", OWN_ENDED_GC_MS + DAY, "idle"), // mine but not ended
      card("me--00000003", 3 * DAY, "ended"), // mine, ended recently
      card("bob--00000004", OWN_ENDED_GC_MS + DAY, "ended"), // someone else's, 8 days
      card("bob--00000005", ABANDONED_GC_MS + DAY), // anyone's, 31 days
      card("me--00000006", ABANDONED_GC_MS + 2 * DAY), // tracked right now
    ]);
    const plan = planGc(v, { login: "ME", serverNow: T0, protect: new Set(["me--00000006"]) });
    expect(plan).toEqual([
      {
        agentId: "bob--00000005",
        path: agentPath("bob--00000005"),
        blobSha: "sha-bob--00000005",
        reason: "abandoned",
      },
      {
        agentId: "me--00000001",
        path: agentPath("me--00000001"),
        blobSha: "sha-me--00000001",
        reason: "own_ended",
      },
    ]);
  });

  it("tolerates clock skew and caps each run", () => {
    const skewed = view([card("me--00000001", OWN_ENDED_GC_MS + 60_000, "ended")]);
    expect(planGc(skewed, { login: "me", serverNow: T0, protect: new Set() })).toEqual([]); // within ±2 min
    const many = view(
      Array.from({ length: 25 }, (_, i) =>
        card(`old--${i.toString(16).padStart(8, "0")}`, ABANDONED_GC_MS + (i + 1) * DAY),
      ),
    );
    expect(planGc(many, { login: "me", serverNow: T0, protect: new Set() })).toHaveLength(
      MAX_GC_PER_RUN,
    );
  });
});
