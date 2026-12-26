import { describe, expect, it } from "vitest";
import type { AgentCard } from "../schema.js";
import { MemoryRemote, MemoryTransport } from "./memory.js";
import { METRICS_WINDOW_MS, MeteredTransport } from "./metrics.js";
import {
  COLLABORATING_INTERVAL_MS,
  FOCUSED_INTERVAL_MS,
  LOW_BUDGET_INTERVAL_MS,
  MAX_BLOBS_PER_POLL,
  Poller,
  UNFOCUSED_INTERVAL_MS,
} from "./poller.js";
import {
  agentPath,
  RateLimitedError,
  type SyncTransport,
  TransportUnavailableError,
} from "./transport.js";

// docs/ARCHITECTURE.md §2.4 (Reads, Self-healing reconciliation, rate budget).

const T0 = Date.parse("2026-11-20T10:00:00Z");

const card = (agentId: string, seq: number, intent = "Working"): AgentCard => ({
  v: 1,
  agentId,
  owner: { login: agentId.split("--")[0] as string },
  tool: "claude-code",
  seq,
  updatedAt: new Date(T0).toISOString(),
  status: "active",
  git: { branch: "main", head: "abc1234" },
  intent,
  summary: "",
  tasks: [],
  files: { modified: [], inProgress: [] },
  claims: [],
  decisions: [],
  blockers: [],
  notes: [],
  meta: { distillTier: 1, redactions: 0, engine: "0.1.0" },
});

const A = "alice--7f3a9c1e";
const B = "bob--0badc0de";
const C = "carol--c0ffee00";

function setup(random = () => 0.5) {
  let now = T0;
  const remote = new MemoryRemote(() => now + 5_000); // server clock 5s ahead
  const transport = new MemoryTransport(remote);
  const shas = new Map<string, string | undefined>();
  const put = (id: string, seq: number, intent?: string) => {
    shas.set(id, remote.commit(agentPath(id), JSON.stringify(card(id, seq, intent)), shas.get(id)));
  };
  const poller = new Poller({ transport, clock: () => now, random });
  return {
    remote,
    transport,
    poller,
    put,
    at: (ms: number) => {
      now = T0 + ms;
    },
  };
}

describe("sync: Poller", () => {
  it("sends If-None-Match and does nothing on 304", async () => {
    const s = setup();
    s.put(A, 1);
    expect(await s.poller.poll()).toMatchObject({ ok: true, changed: true, updated: [A] });
    const before = { ...s.transport.calls };
    expect(await s.poller.poll()).toMatchObject({ ok: true, changed: false });
    expect(s.transport.calls.notModified).toBe(before.notModified + 1);
    expect(s.transport.calls.readBlob).toBe(before.readBlob);
    expect(s.poller.metrics).toMatchObject({ polls: 2, notModified: 1, blobsFetched: 1 });
  });

  it("on a new head, fetches the tree and only the blobs whose sha changed", async () => {
    const s = setup();
    s.put(A, 1);
    s.put(B, 1);
    s.put(C, 1);
    await s.poller.poll();
    expect(s.transport.calls.readBlob).toBe(3);
    s.put(B, 2, "Bob moved on");
    expect(await s.poller.poll()).toMatchObject({ changed: true, updated: [B] });
    expect(s.transport.calls.readBlob).toBe(4);
    expect(s.poller.view.agents[B]?.card.intent).toBe("Bob moved on");
  });

  it("skips non-card files and invalid cards, and doesn't refetch a rejected blob", async () => {
    const s = setup();
    s.remote.commit(".agents/config.json", "{}");
    s.remote.commit(agentPath(A), "not json");
    s.remote.commit(agentPath(B), JSON.stringify(card(C, 1))); // wrong path for this agentId
    expect(await s.poller.poll()).toMatchObject({
      updated: [],
      rejected: { not_json: 1, mismatch: 1 },
    });
    s.put(C, 1);
    await s.poller.poll();
    // A and B weren't fetched again; the 4th blob is .agents/config.json (the team config, read once).
    expect(s.transport.calls.readBlob).toBe(4);
    expect(s.poller.teamConfig.kind).toBe("ok");
    expect(Object.keys(s.poller.view.agents)).toEqual([C]);
  });

  it("removes an agent whose file was deleted, and brings it back if it reappears", async () => {
    const s = setup();
    s.put(A, 4);
    await s.poller.poll();
    s.remote.remove(agentPath(A));
    expect(await s.poller.poll()).toMatchObject({ removed: [A] });
    expect(s.poller.view.agents[A]).toBeUndefined();
    // A stale read can list the file again with the same seq: it comes back.
    s.remote.commit(agentPath(A), JSON.stringify(card(A, 4)));
    expect(await s.poller.poll()).toMatchObject({ updated: [A] });
  });

  it("keeps cards merged before a mid-poll failure and fetches only the rest next time", async () => {
    const s = setup();
    s.put(A, 1);
    s.put(B, 1);
    let fail = true;
    const flaky: SyncTransport = {
      readIndex: (e) => s.transport.readIndex(e),
      rateLimit: () => s.transport.rateLimit(),
      writeFile: (p, c, x) => s.transport.writeFile(p, c, x),
      readBlob: async (sha) => {
        if (fail && s.transport.calls.readBlob >= 1) throw new TransportUnavailableError("drop");
        return s.transport.readBlob(sha);
      },
    };
    let now = T0;
    const p = new Poller({ transport: flaky, clock: () => now });
    expect(await p.poll()).toMatchObject({ ok: false, why: "unavailable" });
    expect(Object.keys(p.view.agents)).toHaveLength(1);
    fail = false;
    now += 60_000;
    expect(await p.poll()).toMatchObject({ ok: true, changed: true });
    expect(Object.keys(p.view.agents).sort()).toEqual([A, B]);
    expect(s.transport.calls.readBlob).toBe(2);
  });

  it("caps blob downloads per poll and fetches the rest on the next poll", async () => {
    const s = setup();
    for (let i = 0; i < MAX_BLOBS_PER_POLL + 10; i++) {
      s.put(`u${i}--${i.toString(16).padStart(8, "0")}`, 1);
    }
    await s.poller.poll();
    expect(s.transport.calls.readBlob).toBe(MAX_BLOBS_PER_POLL);
    expect((await s.poller.poll()).ok).toBe(true); // not a 304: the etag didn't advance
    expect(s.transport.calls.readBlob).toBe(MAX_BLOBS_PER_POLL + 10);
    expect(Object.keys(s.poller.view.agents)).toHaveLength(MAX_BLOBS_PER_POLL + 10);
    expect(await s.poller.poll()).toMatchObject({ changed: false });
  });

  it("polls every 10s when focused or a local agent is active, 30s otherwise", () => {
    const s = setup();
    expect(s.poller.nextDelay({ focused: true, localActive: false })).toBe(FOCUSED_INTERVAL_MS);
    expect(s.poller.nextDelay({ focused: false, localActive: true })).toBe(FOCUSED_INTERVAL_MS);
    expect(s.poller.nextDelay({ focused: false, localActive: false })).toBe(UNFOCUSED_INTERVAL_MS);
  });

  it("slows to 120s when rate-limit remaining drops below 10%", () => {
    const s = setup();
    s.transport.rateLimit = () => ({ remaining: 499, limit: 5000, resetAt: T0 });
    expect(s.poller.nextDelay({ focused: true, localActive: true })).toBe(LOW_BUDGET_INTERVAL_MS);
    s.transport.rateLimit = () => ({ remaining: 500, limit: 5000, resetAt: T0 });
    expect(s.poller.nextDelay({ focused: true, localActive: true })).toBe(FOCUSED_INTERVAL_MS);
  });

  it("honors retry-after on 403/429 secondary rate limits", async () => {
    const s = setup();
    s.transport.readIndex = async () => {
      throw new RateLimitedError(90_000);
    };
    expect(await s.poller.poll()).toEqual({ ok: false, why: "rate_limited" });
    expect(s.poller.nextDelay({ focused: true, localActive: true })).toBe(90_000);
    s.at(89_000);
    expect(await s.poller.poll()).toEqual({ ok: false, why: "backoff" });
  });

  it("backs off exponentially while unavailable", async () => {
    const s = setup();
    s.transport.faults = { unavailableRate: 1 };
    await s.poller.poll();
    expect(s.poller.nextDelay({ focused: true, localActive: true })).toBe(10_000);
    s.at(10_000);
    await s.poller.poll();
    s.at(10_001);
    expect(s.poller.nextDelay({ focused: true, localActive: true })).toBe(19_999);
  });

  it("adds ±20% jitter to the interval", () => {
    const low = setup(() => 0).poller.nextDelay({ focused: true, localActive: false });
    const high = setup(() => 0.999999).poller.nextDelay({ focused: true, localActive: false });
    expect(low).toBe(8_000);
    expect(high).toBe(12_000);
  });

  it("estimates the server clock from the Date header", async () => {
    const s = setup();
    await s.poller.poll();
    expect(s.poller.serverNow()).toBe(T0 + 5_000);
    expect(s.poller.fetchedAt).toBe(T0);
  });

  it("reports our own agents' remote blob shas for reconciliation", async () => {
    let now = T0;
    const remote = new MemoryRemote(() => now);
    const transport = new MemoryTransport(remote);
    const seen: [string, string | undefined][] = [];
    const p = new Poller({
      transport,
      clock: () => now,
      ownAgentIds: () => [A, B],
      onOwnFile: (id, sha) => {
        seen.push([id, sha]);
      },
    });
    const sha = remote.commit(agentPath(A), JSON.stringify(card(A, 1)));
    await p.poll();
    expect(seen).toEqual([
      [A, sha],
      [B, undefined],
    ]);
    now += 10_000;
    await p.poll(); // 304: nothing new to report
    expect(seen).toHaveLength(2);
  });
});

describe("sync: rate-budget metrics", () => {
  it("counts calls per kind over a sliding hour", async () => {
    let now = T0;
    const remote = new MemoryRemote(() => now);
    const m = new MeteredTransport(new MemoryTransport(remote), () => now);
    const first = await m.readIndex();
    if (first.notModified) throw new Error("expected index");
    await m.readIndex(first.etag);
    const w = await m.writeFile(agentPath(A), "{}");
    await m.writeFile(agentPath(A), "{}"); // conflict: no sha
    if ("blobSha" in w) await m.readBlob(w.blobSha);
    await expect(m.readBlob("0".repeat(40))).rejects.toThrow();
    expect(m.perHour()).toEqual({
      poll: 2,
      poll304: 1,
      blob: 2,
      write: 2,
      delete: 0,
      conflict: 1,
      deleteConflict: 0,
      error: 1,
      gated: 0,
    });
    now += METRICS_WINDOW_MS;
    expect(m.perHour()).toEqual({
      poll: 0,
      poll304: 0,
      blob: 0,
      write: 0,
      delete: 0,
      conflict: 0,
      deleteConflict: 0,
      error: 0,
      gated: 0,
    });
  });
});

describe("sync: Poller — interval while collaborating", () => {
  const delay = (ctx: Partial<Parameters<Poller["nominalDelay"]>[0]>, remaining = 5_000) =>
    new Poller({
      transport: { rateLimit: () => ({ remaining, limit: 5_000, resetAt: 0 }) } as never,
    }).nominalDelay({ focused: false, localActive: false, ...ctx });

  it("polls every 5 s only with a local agent active and a teammate working", () => {
    expect(delay({ localActive: true, teammateWorking: true })).toBe(COLLABORATING_INTERVAL_MS);
    expect(delay({ localActive: true })).toBe(FOCUSED_INTERVAL_MS);
    expect(delay({ teammateWorking: true })).toBe(UNFOCUSED_INTERVAL_MS);
    expect(delay({ teammateWorking: true, focused: true })).toBe(FOCUSED_INTERVAL_MS);
  });

  it("lets a low rate limit win", () => {
    expect(delay({ localActive: true, teammateWorking: true }, 10)).toBe(LOW_BUDGET_INTERVAL_MS);
  });
});
