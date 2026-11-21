import { describe, expect, it } from "vitest";
import type { AgentCard } from "../schema.js";
import { MemoryRemote, MemoryTransport, seededRandom } from "./memory.js";
import { seqFloor } from "./merge.js";
import { MeteredTransport } from "./metrics.js";
import { Poller } from "./poller.js";
import { Publisher, type Rendered } from "./publisher.js";
import { agentPath } from "./transport.js";

// Sync simulation — docs/ARCHITECTURE.md §3 (Week 2) and §5: N daemons, each
// publishing one agent and polling the branch, over transports with random
// latency (genuinely interleaved calls), stale/reordered reads, spurious
// conflicts, outages and lost responses. Every reader must never move
// backwards, and once the faults stop, every reader must converge to every
// writer's last pushed card within one poll interval.

const T0 = Date.parse("2026-11-20T10:00:00Z");

interface Daemon {
  agentId: string;
  state: { intent: string };
  transport: MemoryTransport;
  metered: MeteredTransport;
  publisher: Publisher;
  poller: Poller;
  nextPollAt: number;
}

function render(agentId: string, state: { intent: string }) {
  return (seq: number, now: Date): Rendered => {
    const card: AgentCard = {
      v: 1,
      agentId,
      owner: { login: agentId.split("--")[0] as string },
      tool: "claude-code",
      seq,
      updatedAt: now.toISOString(),
      status: "active",
      git: { branch: "main", head: "abc1234" },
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
}

async function simulate(seed: number) {
  const rng = seededRandom(seed);
  let now = T0;
  const clock = () => now;
  const remote = new MemoryRemote(clock);
  // A random number of microtask yields before each call reaches the remote.
  const delay = async () => {
    for (let i = Math.floor(rng() * 6); i > 0; i--) await Promise.resolve();
  };
  const faults = {
    staleReadRate: 0.3,
    maxStaleness: 4,
    spuriousConflictRate: 0.1,
    unavailableRate: 0.1,
    lostResponseRate: 0.05,
    delay,
  };
  const ids = ["alice--00000001", "bob--00000002", "carol--00000003", "dave--00000004"];
  const daemons: Daemon[] = ids.map((agentId, i) => {
    const state = { intent: `${agentId} starting` };
    const transport = new MemoryTransport(remote, { ...faults }, seededRandom(seed * 100 + i));
    const metered = new MeteredTransport(transport, clock);
    const publisher = new Publisher({
      transport: metered,
      agentId,
      render: render(agentId, state),
      clock,
      random: seededRandom(seed * 200 + i),
      sleep: delay, // CAS backoff yields instead of moving the shared clock
    });
    const poller = new Poller({
      transport: metered,
      clock,
      random: seededRandom(seed * 300 + i),
      ownAgentIds: () => [agentId],
      onOwnFile: (_id, sha) => publisher.reconcile(sha),
    });
    return { agentId, state, transport, metered, publisher, poller, nextPollAt: T0 };
  });

  const floors = new Map<string, number>(); // `${reader}/${agent}` → highest seq seen
  const checkMonotonic = () => {
    for (const r of daemons) {
      for (const id of ids) {
        const key = `${r.agentId}/${id}`;
        const floor = seqFloor(r.poller.view, id);
        expect(floor).toBeGreaterThanOrEqual(floors.get(key) ?? -1);
        floors.set(key, floor);
      }
    }
  };

  let lastPushAt = T0;
  const step = async (changes: boolean) => {
    if (changes) {
      for (const d of daemons) {
        const r = rng();
        if (r < 0.04) {
          d.state.intent = `${d.agentId} task ${Math.floor(rng() * 1e6)}`;
          d.publisher.mark("HIGH");
        } else if (r < 0.08) {
          d.publisher.mark("MED");
        }
      }
    }
    // Every daemon's publisher and (when due) poller run concurrently.
    const work: Promise<unknown>[] = [];
    for (const d of daemons) {
      work.push(
        d.publisher.tick().then((t) => {
          if (t.pushed) lastPushAt = now;
        }),
      );
      if (now >= d.nextPollAt) {
        work.push(
          d.poller.poll().then(() => {
            d.nextPollAt = now + d.poller.nextDelay({ focused: true, localActive: true });
          }),
        );
      }
    }
    await Promise.all(work);
    checkMonotonic();
    now += 1000;
  };

  // 30 simulated minutes of activity under faults.
  for (let s = 0; s < 30 * 60; s++) await step(true);

  // Faults stop and edits stop; let backoffs and the max-wait drain.
  for (const d of daemons) d.transport.faults = { delay };
  const converged = () =>
    daemons.every((r) =>
      daemons.every((w) => {
        const remoteContent = remote.read(agentPath(w.agentId));
        const entry = r.poller.view.agents[w.agentId];
        return (
          remoteContent !== undefined &&
          remoteContent === w.publisher.lastPushed &&
          entry !== undefined &&
          JSON.stringify(entry.card) === remoteContent
        );
      }),
    );
  let convergedAt: number | undefined;
  for (let s = 0; s < 15 * 60; s++) {
    await step(false);
    if (converged()) {
      convergedAt ??= now;
    } else {
      convergedAt = undefined;
    }
  }
  return { daemons, remote, convergedAt, lastPushAt, converged: converged() };
}

describe("sync: simulation", () => {
  for (const seed of [1, 2, 3]) {
    it(`converges to each writer's last seq under random latency, drops and reordering (seed ${seed})`, async () => {
      const { daemons, remote, convergedAt, lastPushAt, converged } = await simulate(seed);
      expect(converged).toBe(true);
      for (const w of daemons) {
        const seq = JSON.parse(remote.read(agentPath(w.agentId)) ?? "{}").seq;
        for (const r of daemons) expect(r.poller.view.agents[w.agentId]?.card.seq).toBe(seq);
        expect(JSON.parse(remote.read(agentPath(w.agentId)) ?? "{}").intent).toBe(w.state.intent);
      }
      // Deliverable: readers catch up within one (jittered) poll interval of the last push.
      expect(convergedAt).toBeDefined();
      expect((convergedAt as number) - lastPushAt).toBeLessThanOrEqual(12_000 + 1_000);
      // Faults really happened.
      const conflicts = daemons.reduce((n, d) => n + d.publisher.metrics.conflicts, 0);
      const failures = daemons.reduce((n, d) => n + d.publisher.metrics.failures, 0);
      expect(conflicts).toBeGreaterThan(0);
      expect(failures).toBeGreaterThan(0);
    }, 30_000);
  }

  it("respects the poll interval and the 15s push floor (metrics)", async () => {
    const { daemons } = await simulate(4);
    const elapsedMs = 45 * 60_000; // 30 min active + 15 min quiet
    for (const d of daemons) {
      const h = d.metered.perHour();
      // Polls: one per jittered 10s interval (≥ 8s apart), i.e. ~360/hr as in §2.4.
      expect(h.poll).toBeLessThanOrEqual(Math.ceil(elapsedMs / 8_000));
      expect(h.poll304).toBeGreaterThan(0);
      // Pushes can never beat the 15s floor (240/hr cap, §2.4). ~60/hr is the
      // typical rate; this workload changes intent every ~25s per agent.
      expect(d.publisher.metrics.pushes).toBeLessThanOrEqual(elapsedMs / 15_000);
    }
  }, 30_000);
});
