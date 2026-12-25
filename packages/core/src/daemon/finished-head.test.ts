import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryRemote, MemoryTransport } from "../sync/memory.js";
import { agentPath } from "../sync/transport.js";
import type { RemotePush } from "./checkout.js";
import { Daemon } from "./daemon.js";
import type { Checkout } from "./session.js";

// docs/ARCHITECTURE.md §2.4: the finished card names the commit the turn ended on.

const T0 = Date.parse("2026-12-20T10:00:00Z");
const SID = "aaaaaaaa-1111-4111-8111-111111111111";
const REPO = "/work/widgets";
const BEFORE = "aaaaaaa";
const AGENT = "bbbbbbb";
const USER = "ccccccc";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "als-head-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const entry = (sec: number, extra: Record<string, unknown>) =>
  `${JSON.stringify({
    sessionId: SID,
    cwd: REPO,
    gitBranch: "main",
    timestamp: new Date(T0 + sec * 1000).toISOString(),
    ...extra,
  })}\n`;
const prompt = (sec: number) =>
  entry(sec, { type: "user", message: { role: "user", content: "Commit the new totals" } });
const bash = (sec: number, id: string, command = "git commit -m totals") =>
  entry(sec, {
    type: "assistant",
    message: {
      role: "assistant",
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id, name: "Bash", input: { command } }],
    },
  });
const result = (sec: number, id: string) =>
  entry(sec, {
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id }] },
  });
const done = (sec: number) =>
  entry(sec, {
    type: "assistant",
    message: {
      role: "assistant",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Done." }],
    },
  });

/** The repo's HEAD, and a resolver whose answers can be held back. */
function fakeCheckout() {
  const state = {
    head: BEFORE,
    hold: false,
    fail: false,
    calls: 0,
    inFlight: 0,
    maxInFlight: 0,
    release: [] as (() => void)[],
  };
  const resolve = (): Promise<Checkout | undefined> => {
    state.calls++;
    state.maxInFlight = Math.max(state.maxInFlight, ++state.inFlight);
    // HEAD is read when git runs, not when the answer arrives.
    const answer = state.fail ? undefined : { root: REPO, head: state.head };
    const settle = () => {
      state.inFlight--;
      return answer;
    };
    if (!state.hold) return Promise.resolve(settle());
    return new Promise((r) => state.release.push(() => r(settle())));
  };
  return { state, resolve };
}

async function harness(initial = prompt(0), pushes?: () => Promise<RemotePush[]>) {
  let now = T0;
  const remote = new MemoryRemote(() => now);
  const file = join(root, `${SID}.jsonl`);
  await writeFile(file, initial);
  const git = fakeCheckout();
  const daemon = new Daemon({
    repoId: "github.com/acme/widgets",
    repoRoot: REPO,
    login: "alice",
    transport: new MemoryTransport(remote),
    stateDir: join(root, "state"),
    projectsDir: join(root, "projects"),
    sessionFiles: [file],
    head: () => "0000000",
    checkout: git.resolve,
    ...(pushes ? { pushes } : {}),
    clock: () => now,
    random: () => 0.5,
    sleep: async () => {},
  });
  await daemon.start();
  const tick = async (sec: number) => {
    now = T0 + sec * 1000;
    await daemon.tick();
    await daemon.trackedSessions[0]?.pushesSettled();
  };
  const run = async (from: number, to: number) => {
    for (let s = from; s <= to; s++) await tick(s);
  };
  const card = () => JSON.parse(remote.read(agentPath("alice--aaaaaaaa")) ?? "{}");
  const add = (...lines: string[]) => appendFile(file, lines.join(""));
  return { daemon, git: git.state, tick, run, card, add };
}

describe("daemon: the finished card's commit", () => {
  it("has a commit made 1 s before the turn ended", async () => {
    const h = await harness();
    await h.run(0, 4);
    await h.add(bash(4, "t1"));
    await h.run(5, 5);
    h.git.head = AGENT;
    await h.add(result(6, "t1"), done(7));
    await h.run(7, 30);
    expect(h.card().status).toBe("waiting_on_user");
    expect(h.card().git.head).toBe(AGENT);
    await h.daemon.stop();
  });

  it("re-reads after a Bash call and again at the turn end, not on the 30 s refresh", async () => {
    const h = await harness();
    await h.run(0, 4);
    expect(h.git.calls).toBe(1);
    await h.add(bash(4, "t1"), result(5, "t1"));
    await h.run(5, 6);
    expect(h.git.calls).toBe(2);
    await h.add(done(7));
    await h.run(7, 8);
    expect(h.git.calls).toBe(3);
    await h.daemon.stop();
  });

  it("does not credit a commit the user made after the turn ended", async () => {
    const h = await harness();
    await h.run(0, 4);
    h.git.head = AGENT;
    await h.add(done(5));
    await h.run(5, 6);
    h.git.head = USER;
    await h.run(7, 90);
    expect(h.card().git.head).toBe(AGENT);
    await h.daemon.stop();
  });

  it("keeps one read in flight and runs exactly one more", async () => {
    const h = await harness();
    await h.run(0, 4);
    h.git.hold = true;
    await h.add(bash(4, "t1"), result(5, "t1"));
    await h.tick(5);
    expect(h.git.calls).toBe(2);
    await h.add(bash(5, "t2"), result(5, "t2"), bash(5, "t3"), result(5, "t3"));
    await h.tick(5.2);
    h.git.head = AGENT;
    await h.add(done(5));
    await h.tick(5.4);
    await h.tick(5.6);
    expect(h.git.calls).toBe(2);
    h.git.hold = false;
    for (const release of h.git.release.splice(0)) release();
    await h.run(6, 30);
    expect(h.git.calls).toBe(3);
    expect(h.git.maxInFlight).toBe(1);
    expect(h.card().git.head).toBe(AGENT);
    await h.daemon.stop();
  });

  it("publishes with what is known when git fails at the turn end", async () => {
    const h = await harness();
    await h.run(0, 4);
    h.git.fail = true;
    await h.add(done(5));
    await h.run(5, 30);
    expect(h.card().status).toBe("waiting_on_user");
    expect(h.card().git.head).toBe(BEFORE);
    await h.daemon.stop();
  });

  it("does not credit an answer that arrives long after the turn ended", async () => {
    const h = await harness();
    await h.run(0, 4);
    h.git.hold = true;
    await h.add(bash(4, "t1"), result(5, "t1"));
    await h.tick(5); // hung
    await h.add(done(6));
    await h.run(6, 40);
    h.git.head = USER; // the user commits, then git comes back
    h.git.hold = false;
    for (const release of h.git.release.splice(0)) release();
    await h.run(41, 90);
    expect(h.card().git.head).toBe(BEFORE);
    await h.daemon.stop();
  });

  it("still notices within 30 s that a busy session's cwd has left the repo", async () => {
    const h = await harness();
    await h.run(0, 4);
    const session = h.daemon.trackedSessions[0];
    expect(session?.inRepo).toBe(true);
    h.git.fail = true; // the resolver answers undefined for a cwd of another repo
    const elsewhere = { cwd: "/work/other" };
    for (let s = 5; s <= 40; s += 5) {
      const call = JSON.parse(bash(s, `t${s}`)) as object;
      const answer = JSON.parse(result(s, `t${s}`)) as object;
      await h.add(entry(s, { ...call, ...elsewhere }), entry(s, { ...answer, ...elsewhere }));
      await h.run(s, s + 4);
    }
    expect(session?.inRepo).toBe(false);
    await h.daemon.stop();
  });

  it("asks nothing extra for a turn end read from an old transcript", async () => {
    const h = await harness(prompt(-600) + bash(-599, "t1") + result(-598, "t1") + done(-590));
    await h.run(0, 4);
    expect(h.git.calls).toBe(1);
    await h.daemon.stop();
  });

  it("holds a finished card back at most 2 s for a hung git", async () => {
    const reflog: RemotePush[] = [];
    const h = await harness(prompt(0), async () => reflog);
    await h.run(0, 4);
    h.git.hold = true;
    reflog.push({ branch: "main", head: "d".repeat(40), at: T0 + 5000 });
    await h.add(bash(5, "t1", "git push"), result(5, "t1"), done(5));
    await h.tick(5);
    await h.tick(6); // a landed push would go now, but the read is still out
    expect(h.card().status).toBe("active");
    await h.tick(7.1);
    expect(h.card().status).toBe("waiting_on_user");
    expect(h.card().git.head).toBe(BEFORE);
    await h.daemon.stop();
  });
});
