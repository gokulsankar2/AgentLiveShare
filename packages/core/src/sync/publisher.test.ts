import { describe, expect, it } from "vitest";
import type { AgentCard, AgentStatus } from "../schema.js";
import { MemoryRemote, MemoryTransport, seededRandom } from "./memory.js";
import {
  CAS_BACKOFF_BASE_MS,
  casBackoffMs,
  HEARTBEAT_MS,
  MAX_CAS_RETRIES,
  Publisher,
  type Rendered,
  semanticHash,
} from "./publisher.js";
import { agentPath, RateLimitedError, type SyncTransport } from "./transport.js";

// docs/ARCHITECTURE.md §2.4 (Writes). Injected clock, sleep and randomness:
// no real timers anywhere.

const AGENT = "alice--7f3a9c1e";
const T0 = Date.parse("2026-11-20T10:00:00Z");

function harness(
  opts: { transport?: SyncTransport; remote?: MemoryRemote; seqFloor?: () => number } = {},
) {
  let now = T0;
  const remote = opts.remote ?? new MemoryRemote(() => now);
  const transport = opts.transport ?? new MemoryTransport(remote, {}, seededRandom(1));
  const state = {
    intent: "Add refresh-token rotation",
    status: "active" as AgentStatus,
    landed: undefined as string | undefined,
  };
  const sleeps: number[] = [];
  const render = (seq: number, at: Date): Rendered => {
    const card: AgentCard = {
      v: 1,
      agentId: AGENT,
      owner: { login: "alice" },
      tool: "claude-code",
      seq,
      updatedAt: at.toISOString(),
      status: state.status,
      git: {
        branch: "main",
        head: "abc1234",
        ...(state.landed
          ? { landed: { branch: "main", head: state.landed, at: at.toISOString() } }
          : {}),
      },
      intent: state.intent,
      summary: "",
      tasks: [],
      files: { modified: [], inProgress: [] },
      claims: [],
      decisions: [],
      blockers: [],
      notes: [],
      meta: { distillTier: 1, redactions: 0, engine: "0.1.0" },
    };
    return { ok: true, card, json: JSON.stringify(card) };
  };
  const publisher = new Publisher({
    transport,
    agentId: AGENT,
    render,
    ...(opts.seqFloor ? { seqFloor: opts.seqFloor } : {}),
    clock: () => now,
    random: () => 0.5, // no jitter: backoff is exactly 250ms·2ⁿ
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
  });
  const at = (sec: number) => {
    now = T0 + sec * 1000;
  };
  const remoteSeq = () => JSON.parse(remote.read(agentPath(AGENT)) ?? "{}").seq as number;
  return { publisher, remote, transport, state, sleeps, at, remoteSeq, now: () => now };
}

describe("sync: Publisher — when to push", () => {
  it("pushes the first card right away", async () => {
    const h = harness();
    expect(await h.publisher.tick()).toEqual({ pushed: true, reason: "first", seq: 0 });
    expect(h.remoteSeq()).toBe(0);
  });

  it("does not push when the semantic hash (card minus updatedAt/seq) is unchanged", async () => {
    const h = harness();
    await h.publisher.tick();
    h.publisher.mark("HIGH");
    for (const sec of [20, 40, 120, 300]) {
      h.at(sec);
      expect((await h.publisher.tick()).pushed).toBe(false);
    }
    expect(h.publisher.metrics.pushes).toBe(1);
  });

  it("pushes 10s after the last HIGH event (trailing debounce)", async () => {
    const h = harness();
    await h.publisher.tick();
    h.at(20);
    h.state.intent = "Fix the clock-skew tests";
    h.publisher.mark("HIGH");
    h.at(25);
    h.publisher.mark("HIGH"); // a newer HIGH restarts the debounce
    h.at(34);
    expect((await h.publisher.tick()).pushed).toBe(false);
    h.at(35);
    expect(await h.publisher.tick()).toEqual({ pushed: true, reason: "debounce", seq: 1 });
  });

  it("pushes at most 60s after the first unpushed MED+ event (max-wait)", async () => {
    const h = harness();
    await h.publisher.tick();
    h.at(100);
    h.state.intent = "Edited files";
    h.publisher.mark("MED");
    // HIGH events every 5s keep resetting the debounce; max-wait still fires.
    for (let sec = 105; sec < 160; sec += 5) {
      h.at(sec);
      h.publisher.mark("HIGH");
      expect((await h.publisher.tick()).pushed).toBe(false);
    }
    h.at(160);
    expect(await h.publisher.tick()).toEqual({ pushed: true, reason: "max_wait", seq: 1 });
  });

  it("never pushes more often than every 15s", async () => {
    const h = harness();
    await h.publisher.tick(); // t=0
    h.state.intent = "Changed immediately";
    h.publisher.mark("HIGH", T0 - 20_000); // debounce already satisfied
    h.at(14);
    expect((await h.publisher.tick()).pushed).toBe(false);
    h.at(15);
    expect((await h.publisher.tick()).pushed).toBe(true);
  });

  it("treats a status change as a HIGH event", async () => {
    const h = harness();
    await h.publisher.tick();
    h.at(30);
    h.state.status = "waiting_on_user";
    expect((await h.publisher.tick()).pushed).toBe(false); // debounce starts now
    h.at(40);
    expect(await h.publisher.tick()).toMatchObject({ pushed: true, reason: "debounce" });
  });

  it("sends a heartbeat push after 10 min with no push while active, but not while idle", async () => {
    const h = harness();
    await h.publisher.tick();
    h.at(HEARTBEAT_MS / 1000 - 1);
    expect((await h.publisher.tick()).pushed).toBe(false);
    h.at(HEARTBEAT_MS / 1000);
    expect(await h.publisher.tick()).toMatchObject({ pushed: true, reason: "heartbeat" });

    const idle = harness();
    idle.state.status = "idle";
    await idle.publisher.tick();
    idle.at((2 * HEARTBEAT_MS) / 1000);
    expect((await idle.publisher.tick()).pushed).toBe(false);
  });

  it("pushes nothing when the pipeline blocks the card", async () => {
    const remote = new MemoryRemote();
    const transport = new MemoryTransport(remote);
    const p = new Publisher({
      transport,
      agentId: AGENT,
      render: () => ({ ok: false, reason: "egress gate found 1 unredacted hit(s)" }),
      clock: () => T0,
    });
    expect(await p.tick()).toMatchObject({ pushed: false, why: "blocked" });
    expect(transport.calls.writeFile).toBe(0);
  });
});

describe("sync: Publisher — writes and seq", () => {
  it("increments seq on every push", async () => {
    const h = harness();
    for (let i = 0; i < 4; i++) {
      h.at(i * 20);
      h.state.intent = `Intent number ${i}`;
      h.publisher.mark("HIGH", h.now() - 10_000);
      expect(await h.publisher.tick()).toMatchObject({ pushed: true, seq: i });
    }
    expect(h.remoteSeq()).toBe(3);
  });

  it("on startup, recovers seq from the remote card (seq = remote.seq + 1)", async () => {
    const remote = new MemoryRemote(() => T0);
    remote.commit(agentPath(AGENT), JSON.stringify({ seq: 41 }));
    const h = harness({ remote });
    expect(await h.publisher.tick()).toMatchObject({ pushed: true, seq: 42 });
    expect(h.remoteSeq()).toBe(42);
  });

  it("passes the last known blob sha as a compare-and-swap guard", async () => {
    const h = harness();
    await h.publisher.tick();
    const sha = h.publisher.blobSha;
    expect(sha).toBe(h.remote.head.files.get(agentPath(AGENT)));
    const writes: (string | undefined)[] = [];
    const spy: SyncTransport = {
      readIndex: (e) => h.transport.readIndex(e),
      readBlob: (s) => h.transport.readBlob(s),
      rateLimit: () => h.transport.rateLimit(),
      writeFile: (p, c, expected) => {
        writes.push(expected);
        return h.transport.writeFile(p, c, expected);
      },
    };
    (h.publisher as unknown as { deps: { transport: SyncTransport } }).deps.transport = spy;
    h.at(30);
    h.state.intent = "Next";
    h.publisher.mark("HIGH", h.now() - 10_000);
    await h.publisher.tick();
    expect(writes).toEqual([sha]);
  });

  it("on conflict, refetches its own blob sha and retries with jittered backoff (max 4)", async () => {
    const h = harness();
    await h.publisher.tick();
    // Someone else rewrote our file: our known sha is stale.
    const path = agentPath(AGENT);
    h.remote.commit(path, JSON.stringify({ seq: 0, intruder: true }), h.publisher.blobSha);
    h.at(30);
    h.state.intent = "Next";
    h.publisher.mark("HIGH", h.now() - 10_000);
    expect(await h.publisher.tick()).toMatchObject({ pushed: true, seq: 1 });
    expect(h.sleeps).toEqual([CAS_BACKOFF_BASE_MS]);
    expect(h.publisher.metrics.conflicts).toBe(1);

    // Permanent conflicts: 1 try + 4 retries, then give up until later.
    const t = h.transport as MemoryTransport;
    t.faults = { spuriousConflictRate: 1 };
    h.sleeps.length = 0;
    h.at(60);
    h.state.intent = "Again";
    h.publisher.mark("HIGH", h.now() - 10_000);
    expect(await h.publisher.tick()).toMatchObject({ pushed: false, why: "conflict" });
    expect(h.sleeps).toEqual([250, 500, 1000, 2000]);
    expect(h.sleeps).toHaveLength(MAX_CAS_RETRIES);
    expect(await h.publisher.tick()).toMatchObject({ pushed: false, why: "backoff" });
    t.faults = {};
    h.at(90);
    expect(await h.publisher.tick()).toMatchObject({ pushed: true, seq: 2 });
  });

  it("jitters CAS backoff between 50% and 150% of 250ms·2ⁿ", () => {
    expect(casBackoffMs(0, () => 0)).toBe(125);
    expect(casBackoffMs(3, () => 0.999999)).toBe(3000);
  });

  it("queues only the latest card while offline and flushes it on reconnect", async () => {
    const h = harness();
    await h.publisher.tick();
    const t = h.transport as MemoryTransport;
    t.faults = { unavailableRate: 1 };
    for (let i = 1; i <= 5; i++) {
      h.at(i * 30);
      h.state.intent = `Offline change ${i}`;
      h.publisher.mark("HIGH", h.now() - 10_000);
      expect((await h.publisher.tick()).pushed).toBe(false);
    }
    t.faults = {};
    h.at(1000);
    const writesBefore = h.remote.writes.length;
    expect((await h.publisher.tick()).pushed).toBe(true);
    expect(h.remote.writes.length - writesBefore).toBe(1);
    expect(JSON.parse(h.remote.read(agentPath(AGENT)) ?? "{}").intent).toBe("Offline change 5");
  });

  it("never reuses a seq whose write may have landed (lost response)", async () => {
    const h = harness();
    await h.publisher.tick(); // seq 0
    const t = h.transport as MemoryTransport;
    t.faults = { lostResponseRate: 1 };
    h.at(30);
    h.state.intent = "Landed but unacknowledged";
    h.publisher.mark("HIGH", h.now() - 10_000);
    expect((await h.publisher.tick()).pushed).toBe(false);
    expect(h.remoteSeq()).toBe(1); // it did land
    t.faults = {};
    h.at(100);
    h.state.intent = "Newer content";
    h.publisher.mark("HIGH", h.now() - 10_000);
    // Stale sha → conflict → refetch → push with a seq readers will accept.
    expect(await h.publisher.tick()).toMatchObject({ pushed: true, seq: 2 });
    expect(h.remoteSeq()).toBe(2);
  });

  it("switches to read-only mode when the token cannot push", async () => {
    const remote = new MemoryRemote(() => T0);
    const transport = new MemoryTransport(remote, { readOnly: true });
    const h = harness({ remote, transport });
    expect(await h.publisher.tick()).toEqual({ pushed: false, why: "read_only" });
    expect(h.publisher.readOnly).toBe(true);
    h.at(60);
    expect(await h.publisher.tick()).toEqual({ pushed: false, why: "read_only" });
    expect(transport.calls.writeFile).toBe(1);
  });

  it("waits out retry-after on a rate-limit error", async () => {
    const h = harness();
    await h.publisher.tick();
    const real = h.transport;
    let limited = true;
    (h.publisher as unknown as { deps: { transport: SyncTransport } }).deps.transport = {
      ...real,
      readIndex: (e) => real.readIndex(e),
      readBlob: (s) => real.readBlob(s),
      rateLimit: () => real.rateLimit(),
      writeFile: async (p, c, s) => {
        if (limited) throw new RateLimitedError(60_000);
        return real.writeFile(p, c, s);
      },
    };
    h.at(30);
    h.state.intent = "Next";
    h.publisher.mark("HIGH", h.now() - 10_000);
    expect(await h.publisher.tick()).toMatchObject({ pushed: false, why: "rate_limited" });
    limited = false;
    h.at(89);
    expect(await h.publisher.tick()).toMatchObject({ pushed: false, why: "backoff" });
    h.at(90);
    expect((await h.publisher.tick()).pushed).toBe(true);
  });

  it("recovers seq even if the first read happens while offline", async () => {
    const remote = new MemoryRemote(() => T0);
    remote.commit(agentPath(AGENT), JSON.stringify({ seq: 9 }));
    const transport = new MemoryTransport(remote, { unavailableRate: 1 });
    const h = harness({ remote, transport });
    expect(await h.publisher.tick()).toMatchObject({ pushed: false, why: "unavailable" });
    expect(transport.calls.writeFile).toBe(0); // never pushes before seq is known
    transport.faults = {};
    h.at(600);
    expect(await h.publisher.tick()).toMatchObject({ pushed: true, seq: 10 });
  });

  it("re-pushes its own card when the remote copy differs from the last push", async () => {
    const h = harness();
    await h.publisher.tick();
    h.remote.remove(agentPath(AGENT)); // e.g. lost to a compaction race
    h.publisher.reconcile(undefined);
    h.at(20);
    expect((await h.publisher.tick()).pushed).toBe(false); // one poll could be a stale read
    h.publisher.reconcile(undefined); // second poll agrees
    expect(await h.publisher.tick()).toMatchObject({ pushed: true, reason: "reconcile", seq: 1 });
    expect(h.remoteSeq()).toBe(1);
    h.publisher.reconcile(h.publisher.blobSha); // matches: nothing to do
    h.at(40);
    expect((await h.publisher.tick()).pushed).toBe(false);
  });

  it("hashes everything except seq and updatedAt", async () => {
    const h = harness();
    const a = await h.publisher.tick();
    expect(a.pushed).toBe(true);
    const card = JSON.parse(h.publisher.lastPushed ?? "{}") as AgentCard;
    expect(semanticHash({ ...card, seq: 99, updatedAt: "2030-01-01T00:00:00Z" })).toBe(
      semanticHash(card),
    );
    expect(semanticHash({ ...card, intent: "x" })).not.toBe(semanticHash(card));
  });
});

describe("sync: Publisher — Nov 2026 review fixes", () => {
  it("on a conflict with a higher remote seq, re-renders above it instead of going backwards", async () => {
    const h = harness();
    await h.publisher.tick(); // seq 0
    // Another writer (the session resumed on a second machine) pushed seq 7.
    const path = agentPath(AGENT);
    h.remote.commit(path, JSON.stringify({ seq: 7 }), h.publisher.blobSha);
    h.at(30);
    h.state.intent = "Next";
    h.publisher.mark("HIGH", h.now() - 10_000);
    expect(await h.publisher.tick()).toMatchObject({ pushed: true, seq: 8 });
    expect(h.remoteSeq()).toBe(8); // the pushed bytes carry the new seq, not 1
    expect(h.publisher.seq).toBe(9);
  });

  it("starts no lower than the seq floor (local.json, a reader's tombstone) when the remote file is gone", async () => {
    const h = harness({ seqFloor: () => 12 });
    expect(await h.publisher.tick()).toMatchObject({ pushed: true, seq: 12 });
    expect(h.remoteSeq()).toBe(12);
  });

  it("keeps a HIGH mark that arrives while a push is in flight", async () => {
    const h = harness();
    await h.publisher.tick();
    const real = h.transport;
    let midPush: (() => void) | undefined;
    (h.publisher as unknown as { deps: { transport: SyncTransport } }).deps.transport = {
      readIndex: (e) => real.readIndex(e),
      readBlob: (s) => real.readBlob(s),
      rateLimit: () => real.rateLimit(),
      writeFile: async (p, c, s) => {
        midPush?.();
        return real.writeFile(p, c, s);
      },
    };
    h.at(30);
    h.state.intent = "Next";
    h.publisher.mark("HIGH", h.now() - 10_000);
    midPush = () => {
      // e.g. a Tier-2 summary lands: the card changes after this push's render.
      h.state.intent = "Changed during the push";
      h.publisher.mark("HIGH", h.now());
    };
    expect(await h.publisher.tick()).toMatchObject({ pushed: true, seq: 1 });
    midPush = undefined;
    h.at(45); // 15s floor and 10s debounce since the late mark
    expect(await h.publisher.tick()).toMatchObject({ pushed: true, reason: "debounce", seq: 2 });
    expect(JSON.parse(h.remote.read(agentPath(AGENT)) ?? "{}").intent).toBe(
      "Changed during the push",
    );
  });

  it("lets a GC'd ended card go instead of re-creating it, and publishes again if the session resumes", async () => {
    const h = harness();
    h.state.status = "ended";
    await h.publisher.tick();
    h.remote.remove(agentPath(AGENT)); // another daemon's GC
    h.publisher.reconcile(undefined);
    h.publisher.reconcile(undefined); // confirmed
    for (const sec of [20, 600, 3600]) {
      h.at(sec);
      expect((await h.publisher.tick()).pushed).toBe(false);
    }
    expect(h.remote.read(agentPath(AGENT))).toBeUndefined();
    h.publisher.reconcile(undefined); // still gone: nothing to do
    h.state.status = "active";
    h.state.intent = "Resumed";
    h.at(3700);
    expect(await h.publisher.tick()).toMatchObject({ pushed: true, seq: 1 });
    expect(h.remoteSeq()).toBe(1);
  });
});

describe("sync: Publisher — a push landed", () => {
  const land = (h: ReturnType<typeof harness>, head: string) => {
    h.state.landed = head;
    h.publisher.markLanded(head);
  };

  it("pushes at once, skipping the debounce and the minimum interval", async () => {
    const h = harness();
    await h.publisher.tick();
    h.at(1);
    land(h, "1111111");
    expect(await h.publisher.tick()).toEqual({ pushed: true, reason: "landed", seq: 1 });
  });

  it("caps immediate pushes at one per 5 s; one inside it goes when it's over", async () => {
    const h = harness();
    await h.publisher.tick();
    h.at(1);
    land(h, "1111111");
    await h.publisher.tick();
    h.at(3);
    land(h, "2222222");
    expect(await h.publisher.tick()).toMatchObject({ pushed: false });
    h.at(5);
    expect(await h.publisher.tick()).toMatchObject({ pushed: false });
    h.at(6);
    expect(await h.publisher.tick()).toMatchObject({ pushed: true, reason: "landed" });
    h.at(12);
    expect(await h.publisher.tick()).toMatchObject({ pushed: false }); // once
    h.at(13);
    land(h, "3333333");
    expect(await h.publisher.tick()).toMatchObject({ pushed: true, reason: "landed" });
  });

  it("never pushes more than one landed card per 5 s, and loses none", async () => {
    const h = harness();
    await h.publisher.tick();
    const at: number[] = [];
    for (let sec = 1; sec <= 30; sec++) {
      h.at(sec);
      if (sec <= 20) land(h, `${1000000 + sec}`);
      if ((await h.publisher.tick()).pushed) at.push(sec);
    }
    expect(at).toEqual([1, 6, 11, 16, 21]);
    expect(JSON.parse(h.remote.read(agentPath(AGENT)) as string).git.landed.head).toBe("1000020");
  });

  it("is immediate once per head", async () => {
    const h = harness();
    await h.publisher.tick();
    h.at(1);
    land(h, "1111111");
    await h.publisher.tick();
    h.at(10);
    h.state.intent = "Something else";
    h.publisher.markLanded("1111111");
    expect(await h.publisher.tick()).toMatchObject({ pushed: false });
  });

  it("pushes nothing when the card is unchanged", async () => {
    const h = harness();
    await h.publisher.tick();
    h.at(1);
    h.publisher.markLanded("1111111");
    expect(await h.publisher.tick()).toEqual({ pushed: false, why: "idle" });
  });

  it("waits out a retry-after, then pushes", async () => {
    let limited = false;
    const remote = new MemoryRemote(() => T0);
    const inner = new MemoryTransport(remote, {}, seededRandom(1));
    const transport: SyncTransport = {
      readIndex: (etag) => inner.readIndex(etag),
      readBlob: (sha) => inner.readBlob(sha),
      rateLimit: () => inner.rateLimit(),
      writeFile: (p, c, sha) =>
        limited ? Promise.reject(new RateLimitedError(60_000)) : inner.writeFile(p, c, sha),
    };
    const h = harness({ transport, remote });
    await h.publisher.tick();
    limited = true;
    h.at(1);
    land(h, "1111111");
    expect(await h.publisher.tick()).toMatchObject({ why: "rate_limited" });
    limited = false;
    h.at(30);
    expect(await h.publisher.tick()).toMatchObject({ why: "backoff" });
    h.at(62);
    expect(await h.publisher.tick()).toMatchObject({ pushed: true, reason: "landed" });
  });
});
