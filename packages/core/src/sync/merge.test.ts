import { describe, expect, it } from "vitest";
import type { AgentCard } from "../schema.js";
import { MemoryRemote, MemoryTransport, seededRandom } from "./memory.js";
import {
  ageSeconds,
  claimsOn,
  emptyView,
  isStale,
  MAX_REMOTE_CARD_BYTES,
  mergeCard,
  parseRemoteCard,
  removeAgent,
  seqFloor,
} from "./merge.js";
import { agentIdFromPath, agentPath, gitBlobSha } from "./transport.js";

// docs/ARCHITECTURE.md §2.4 (Merge rules, Clock skew) and §2.5 (stale).

const T0 = Date.parse("2026-11-20T10:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

const card = (agentId: string, seq: number, extra: Partial<AgentCard> = {}): AgentCard => ({
  v: 1,
  agentId,
  owner: { login: agentId.split("--")[0] as string },
  tool: "claude-code",
  seq,
  updatedAt: iso(T0),
  status: "active",
  git: { branch: "main", head: "abc1234" },
  intent: "Add refresh-token rotation",
  summary: "",
  tasks: [],
  files: { modified: [], inProgress: [] },
  claims: [],
  decisions: [],
  blockers: [],
  notes: [],
  meta: { distillTier: 1, redactions: 0, engine: "0.1.0" },
  ...extra,
});

describe("sync: card paths", () => {
  it("maps agentIds to .agents/sessions/<agentId>.json and back", () => {
    expect(agentPath("alice--7f3a9c1e")).toBe(".agents/sessions/alice--7f3a9c1e.json");
    expect(agentIdFromPath(".agents/sessions/alice--7f3a9c1e.json")).toBe("alice--7f3a9c1e");
    expect(agentIdFromPath(".agents/config.json")).toBeUndefined();
    expect(agentIdFromPath(".agents/sessions/x/y.json")).toBeUndefined();
    expect(agentIdFromPath(".agents/sessions/.json")).toBeUndefined();
  });

  it("computes git blob shas (the id GitHub reports for file contents)", () => {
    // `printf 'hello\n' | git hash-object --stdin`
    expect(gitBlobSha("hello\n")).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
  });
});

describe("sync: remote cards are untrusted", () => {
  const path = agentPath("alice--7f3a9c1e");

  it("accepts a valid card at its own path", () => {
    const r = parseRemoteCard(path, JSON.stringify(card("alice--7f3a9c1e", 3)));
    expect(r.ok && r.card.seq).toBe(3);
  });

  it("rejects oversized, non-JSON and schema-invalid content", () => {
    expect(parseRemoteCard(path, "x".repeat(MAX_REMOTE_CARD_BYTES + 1))).toEqual({
      ok: false,
      reason: "too_large",
    });
    expect(parseRemoteCard(path, "{nope")).toEqual({ ok: false, reason: "not_json" });
    const bad = { ...card("alice--7f3a9c1e", 1), intent: "x".repeat(500) };
    expect(parseRemoteCard(path, JSON.stringify(bad))).toEqual({ ok: false, reason: "invalid" });
    expect(parseRemoteCard(path, "null")).toEqual({ ok: false, reason: "invalid" });
  });

  it("ignores unknown schema majors instead of failing", () => {
    const v2 = { ...card("alice--7f3a9c1e", 1), v: 2, somethingNew: true };
    expect(parseRemoteCard(path, JSON.stringify(v2))).toEqual({
      ok: false,
      reason: "unknown_version",
    });
  });

  it("rejects a card whose agentId doesn't match its path, or whose owner doesn't match its agentId", () => {
    const other = JSON.stringify(card("mallory--deadbeef", 99));
    expect(parseRemoteCard(path, other)).toEqual({ ok: false, reason: "mismatch" });
    const spoofed = JSON.stringify({ ...card("alice--7f3a9c1e", 1), owner: { login: "bob" } });
    expect(parseRemoteCard(path, spoofed)).toEqual({ ok: false, reason: "mismatch" });
    expect(parseRemoteCard(".agents/config.json", other)).toEqual({
      ok: false,
      reason: "not_a_card_path",
    });
  });
});

describe("sync: Merger", () => {
  it("accepts a card only if its seq is greater than the cached seq for that agent", () => {
    let v = emptyView();
    let r = mergeCard(v, card("alice--7f3a9c1e", 5), "sha5", T0);
    expect(r.accepted).toBe(true);
    v = r.view;
    r = mergeCard(v, card("alice--7f3a9c1e", 5, { intent: "different" }), "sha5b", T0);
    expect(r.accepted).toBe(false);
    expect(r.view).toBe(v);
    r = mergeCard(v, card("alice--7f3a9c1e", 4), "sha4", T0);
    expect(r.accepted).toBe(false);
    r = mergeCard(v, card("alice--7f3a9c1e", 6), "sha6", T0);
    expect(r.accepted).toBe(true);
    expect(r.view.agents["alice--7f3a9c1e"]?.blobSha).toBe("sha6");
    expect(v.agents["alice--7f3a9c1e"]?.blobSha).toBe("sha5"); // immutable
  });

  it("keeps a seq floor for removed agents so a stale read can't resurrect an older card", () => {
    let v = mergeCard(emptyView(), card("alice--7f3a9c1e", 7), "s7", T0).view;
    v = removeAgent(v, "alice--7f3a9c1e");
    expect(v.agents).toEqual({});
    expect(seqFloor(v, "alice--7f3a9c1e")).toBe(7);
    expect(mergeCard(v, card("alice--7f3a9c1e", 6), "s6", T0).accepted).toBe(false);
    // The same seq may come back (a stale read had briefly dropped the file).
    const same = mergeCard(v, card("alice--7f3a9c1e", 7), "s7", T0);
    expect(same.accepted).toBe(true);
    expect(seqFloor(same.view, "alice--7f3a9c1e")).toBe(7);
    expect(mergeCard(same.view, card("alice--7f3a9c1e", 7), "s7", T0).accepted).toBe(false);
    const back = mergeCard(v, card("alice--7f3a9c1e", 8), "s8", T0);
    expect(back.accepted).toBe(true);
    expect(back.view.tombstones).toEqual({});
  });

  it("accepts a resumed session's lower seq over a tombstone only if it was written later", () => {
    const old = card("alice--7f3a9c1e", 30);
    let v = mergeCard(emptyView(), old, "s30", T0).view;
    v = removeAgent(v, "alice--7f3a9c1e"); // GC'd
    // A stale read of the deleted file: same updatedAt, lower seq.
    expect(mergeCard(v, card("alice--7f3a9c1e", 29), "s29", T0).accepted).toBe(false);
    // The session resumed a week later and restarted at seq 0.
    const later = new Date(Date.parse(old.updatedAt) + 7 * 24 * 3600_000).toISOString();
    const resumed = mergeCard(v, card("alice--7f3a9c1e", 0, { updatedAt: later }), "r0", T0);
    expect(resumed.accepted).toBe(true);
    expect(resumed.view.tombstones).toEqual({});
  });

  it("never moves backwards when merging reads from a lagging, reordering remote", async () => {
    const remote = new MemoryRemote(() => T0);
    const random = seededRandom(7);
    const reader = new MemoryTransport(remote, { staleReadRate: 0.5, maxStaleness: 5 }, random);
    const agents = ["alice--7f3a9c1e", "bob--0badc0de", "carol--c0ffee00"];
    const lastSha = new Map<string, string | undefined>();
    const lastSeq = new Map<string, number>();
    let view = emptyView();
    for (let step = 0; step < 400; step++) {
      const id = agents[Math.floor(random() * agents.length)] as string;
      const seq = (lastSeq.get(id) ?? 0) + 1;
      const sha = remote.commit(agentPath(id), JSON.stringify(card(id, seq)), lastSha.get(id));
      lastSha.set(id, sha);
      lastSeq.set(id, seq);

      const index = await reader.readIndex();
      if (index.notModified) continue;
      for (const f of index.files) {
        const parsed = parseRemoteCard(f.path, await reader.readBlob(f.blobSha));
        if (!parsed.ok) continue;
        const before = seqFloor(view, parsed.card.agentId);
        view = mergeCard(view, parsed.card, f.blobSha, T0).view;
        expect(seqFloor(view, parsed.card.agentId)).toBeGreaterThanOrEqual(before);
      }
    }
    // Once reads stop lagging, every reader converges to each writer's last seq.
    reader.faults = {};
    const index = await reader.readIndex();
    if (index.notModified) throw new Error("expected a full index");
    for (const f of index.files) {
      const parsed = parseRemoteCard(f.path, await reader.readBlob(f.blobSha));
      if (parsed.ok) view = mergeCard(view, parsed.card, f.blobSha, T0).view;
    }
    for (const id of agents) expect(view.agents[id]?.card.seq).toBe(lastSeq.get(id));
  });

  it("marks agents stale from age against the server clock, not self-reported status", () => {
    const c = card("alice--7f3a9c1e", 1, { status: "active", updatedAt: iso(T0) });
    const poll = 10_000;
    expect(ageSeconds(c, T0 + 90_000)).toBe(90);
    expect(ageSeconds(c, T0 - 5_000)).toBe(0); // writer clock ahead of the server
    const limit = 2 * poll + 10 * 60_000 + 2 * 60_000;
    expect(isStale(c, T0 + limit, poll)).toBe(false);
    expect(isStale(c, T0 + limit + 1000, poll)).toBe(true);
  });

  it("picks the same claim winner on every reader: earliest since, then lexical agentId", () => {
    const claim = (since: number, glob = "src/auth/**") => ({
      glob,
      since: iso(since),
      until: iso(T0 + 3_600_000),
    });
    const cards = [
      card("zed--00000001", 1, { claims: [claim(T0 - 60_000)] }),
      card("amy--00000002", 1, { claims: [claim(T0 - 60_000)] }),
      card("bob--00000003", 1, { claims: [claim(T0 - 30_000)] }),
      card("cat--00000004", 1, { claims: [claim(T0 - 90_000, "docs/**")] }),
      card("dan--00000005", 1, {
        claims: [{ glob: "src/**", since: iso(T0 - 7_200_000), until: iso(T0 - 600_000) }],
      }),
    ];
    const orders = [
      cards,
      [...cards].reverse(),
      [cards[2], cards[0], cards[4], cards[1], cards[3]],
    ];
    const winners = orders.map((order) => {
      let v = emptyView();
      for (const c of order) if (c) v = mergeCard(v, c, "sha", T0).view;
      return claimsOn(v, "src/auth/refresh.ts", T0).map((e) => e.agentId);
    });
    // dan's claim expired more than the skew tolerance ago; cat's glob doesn't cover the path.
    for (const w of winners) expect(w).toEqual(["amy--00000002", "zed--00000001", "bob--00000003"]);
  });

  it("keeps a just-expired claim within the ±2 min skew tolerance", () => {
    const c = card("amy--00000002", 1, {
      claims: [{ glob: "src/**", since: iso(T0 - 600_000), until: iso(T0 - 60_000) }],
    });
    const v = mergeCard(emptyView(), c, "sha", T0).view;
    expect(claimsOn(v, "src/a.ts", T0)).toHaveLength(1);
    expect(claimsOn(v, "src/a.ts", T0 + 60_000)).toHaveLength(0);
  });
});

describe("sync: in-memory transport", () => {
  it("returns notModified for the current etag and counts it as a free poll", async () => {
    const remote = new MemoryRemote(() => T0);
    const t = new MemoryTransport(remote);
    const first = await t.readIndex();
    if (first.notModified) throw new Error("expected index");
    const again = await t.readIndex(first.etag);
    expect(again.notModified).toBe(true);
    expect(again.serverDate).toBe(T0);
    remote.commit(agentPath("alice--7f3a9c1e"), "{}");
    expect((await t.readIndex(first.etag)).notModified).toBeFalsy();
    expect(t.calls).toEqual({
      readIndex: 3,
      notModified: 1,
      readBlob: 0,
      writeFile: 0,
      deleteFile: 0,
    });
  });

  it("enforces compare-and-swap on writes", async () => {
    const remote = new MemoryRemote();
    const t = new MemoryTransport(remote);
    const path = agentPath("alice--7f3a9c1e");
    const w1 = await t.writeFile(path, "a");
    if ("conflict" in w1) throw new Error("expected write");
    expect(await t.writeFile(path, "b")).toEqual({ conflict: true }); // exists, no sha given
    expect(await t.writeFile(path, "b", "0".repeat(40))).toEqual({ conflict: true });
    const w2 = await t.writeFile(path, "b", w1.blobSha);
    expect("blobSha" in w2 && remote.read(path)).toBe("b");
  });
});

describe("sync: claim globs are anchored at the repo root (Nov 2026 review)", () => {
  it("README.md claims the top-level README only; a directory claims what's below it", () => {
    const until = new Date(T0 + 3_600_000).toISOString();
    const withClaim = (glob: string) =>
      card("alice--7f3a9c1e", 1, { claims: [{ glob, since: iso(T0), until }] });
    const on = (glob: string, path: string) =>
      claimsOn(mergeCard(emptyView(), withClaim(glob), "s", T0).view, path, T0).length > 0;
    expect(on("README.md", "README.md")).toBe(true);
    expect(on("README.md", "docs/README.md")).toBe(false);
    expect(on("src/auth", "src/auth/refresh.ts")).toBe(true);
    expect(on("src/auth/**", "src/auth/deep/x.ts")).toBe(true);
    expect(on("src/*.ts", "src/a.ts")).toBe(true);
    expect(on("src/*.ts", "lib/src/a.ts")).toBe(false);
  });
});

describe("sync: future-dated cards (security review, Nov 2026)", () => {
  it("re-dates a card from the future to the server's now, so it goes stale and its claims are checked", () => {
    const future = new Date(T0 + 365 * 24 * 3600_000).toISOString();
    const c = card("alice--7f3a9c1e", 1, {
      updatedAt: future,
      claims: [
        {
          glob: "src/**",
          since: future,
          until: new Date(Date.parse(future) + 60_000).toISOString(),
        },
      ],
    });
    const path = agentPath("alice--7f3a9c1e");
    const r = parseRemoteCard(path, JSON.stringify(c), T0);
    if (!r.ok) throw new Error("expected a card");
    expect(r.card.updatedAt).toBe(iso(T0));
    expect(r.card.claims).toEqual([]); // starts after the (re-dated) card was written
    expect(isStale(r.card, T0 + 3600_000, 10_000)).toBe(true);
    // Within the skew tolerance, the writer's clock is trusted.
    const near = parseRemoteCard(
      path,
      JSON.stringify({ ...c, updatedAt: iso(T0 + 60_000), claims: [] }),
      T0,
    );
    expect(near.ok && near.card.updatedAt).toBe(iso(T0 + 60_000));
  });
});
