import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRemote, MemoryTransport } from "../sync/memory.js";
import { agentPath } from "../sync/transport.js";
import { Daemon, LockLostError, type ViewFile } from "./daemon.js";
import { writeOutboxEntry } from "./outbox.js";
import { isInsideRepo, type SessionTracker, sid8FromFile } from "./session.js";
import { claudeProjectSlug, DaemonLock, defaultStateDir, LOCK_STALE_MS } from "./state.js";

// docs/ARCHITECTURE.md §1.1 / §1.3 and the Week-2 deliverable: two daemons
// (two agentIds) converge within one poll interval. Real temp directories and
// transcript files; the in-memory remote stands in for GitHub.

const T0 = Date.parse("2026-11-20T10:00:00Z");
const REPO = "/work/widgets";
const SID_A = "aaaaaaaa-1111-4111-8111-111111111111";
const SID_B = "bbbbbbbb-2222-4222-8222-222222222222";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "als-daemon-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const line = (sessionId: string, sec: number, entry: Record<string, unknown>) =>
  `${JSON.stringify({
    sessionId,
    cwd: REPO,
    gitBranch: "feat/x",
    timestamp: new Date(T0 + sec * 1000).toISOString(),
    ...entry,
  })}\n`;
const prompt = (sid: string, sec: number, text: string) =>
  line(sid, sec, { type: "user", message: { role: "user", content: text } });
const edit = (sid: string, sec: number, id: string, path: string) =>
  line(sid, sec, {
    type: "assistant",
    message: {
      role: "assistant",
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id, name: "Edit", input: { file_path: path } }],
    },
  });

function makeDaemon(opts: {
  login: string;
  files?: string[];
  remote: MemoryRemote;
  now: () => number;
  dryRun?: boolean;
  projectsDir?: string;
}) {
  const logs: string[] = [];
  const daemon = new Daemon({
    repoId: "github.com/acme/widgets",
    repoRoot: REPO,
    login: opts.login,
    transport: new MemoryTransport(opts.remote),
    stateDir: join(root, `state-${opts.login}`),
    projectsDir: opts.projectsDir ?? join(root, "projects"),
    ...(opts.files ? { sessionFiles: opts.files } : {}),
    head: () => "abc1234",
    clock: opts.now,
    random: () => 0.5,
    sleep: async () => {},
    log: (m) => logs.push(m),
    ...(opts.dryRun ? { dryRun: true } : {}),
  });
  return { daemon, logs };
}

describe("daemon: two daemons converge (Week-2 deliverable)", () => {
  it("each publishes its own session and sees the other's within one poll interval", async () => {
    let now = T0;
    const clock = () => now;
    const remote = new MemoryRemote(clock);
    const fileA = join(root, `${SID_A}.jsonl`);
    const fileB = join(root, `${SID_B}.jsonl`);
    await writeFile(fileA, prompt(SID_A, 0, "Add refresh-token rotation to the auth middleware"));
    await writeFile(fileB, prompt(SID_B, 0, "Write the API docs for the billing endpoints"));
    const a = makeDaemon({ login: "alice", files: [fileA], remote, now: clock });
    const b = makeDaemon({ login: "bob", files: [fileB], remote, now: clock });
    expect(await a.daemon.start()).toEqual({ ok: true });
    expect(await b.daemon.start()).toEqual({ ok: true });

    await a.daemon.tick();
    await b.daemon.tick();
    expect(remote.read(agentPath("alice--aaaaaaaa"))).toContain("refresh-token rotation");
    expect(remote.read(agentPath("bob--bbbbbbbb"))).toContain("API docs");

    // Within one poll interval (10s, ±20%), both views hold both agents.
    for (let s = 1; s <= 12; s++) {
      now = T0 + s * 1000;
      await a.daemon.tick();
      await b.daemon.tick();
    }
    for (const d of [a, b]) {
      const view = JSON.parse(await readFile(d.daemon.viewPath, "utf8")) as ViewFile;
      expect(Object.keys(view.agents).sort()).toEqual(["alice--aaaaaaaa", "bob--bbbbbbbb"]);
    }

    // Alice edits a file; Bob sees it after her debounce/max-wait plus one poll.
    await appendFile(fileA, edit(SID_A, 13, "t1", `${REPO}/src/auth/refresh.ts`));
    let seenAt: number | undefined;
    for (let s = 13; s <= 13 + 60 + 15; s++) {
      now = T0 + s * 1000;
      await a.daemon.tick();
      await b.daemon.tick();
      const card = b.daemon.poller.view.agents["alice--aaaaaaaa"]?.card;
      if (card?.files.inProgress.includes("src/auth/refresh.ts")) {
        seenAt ??= now;
        break;
      }
    }
    expect(seenAt).toBeDefined();
    const pushedAt = a.daemon.trackedSessions[0]?.publisher.lastPushedAt as number;
    expect((seenAt as number) - pushedAt).toBeLessThanOrEqual(12_000);

    const view = JSON.parse(await readFile(b.daemon.viewPath, "utf8")) as ViewFile;
    expect(view.ownAgentIds).toEqual(["bob--bbbbbbbb"]);
    expect(view.agents["alice--aaaaaaaa"]).toMatchObject({ stale: false });
    expect(b.daemon.callsPerHour().poll).toBeGreaterThan(0);
    expect(b.logs).toContain("teammate update: alice--aaaaaaaa");
    expect(b.logs).not.toContain("teammate update: bob--bbbbbbbb"); // own card isn't news
    await a.daemon.stop();
    await b.daemon.stop();
  });
});

describe("daemon: sessions", () => {
  it("discovers this repo's transcripts (slug dir and subdirectories) and skips sibling repos", async () => {
    const now = T0;
    const remote = new MemoryRemote(() => now);
    const projects = join(root, "projects");
    const own = join(projects, claudeProjectSlug(REPO));
    const sub = join(projects, `${claudeProjectSlug(REPO)}-packages-core`);
    const sibling = join(projects, `${claudeProjectSlug(REPO)}-old`); // /work/widgets-old
    for (const d of [own, sub, sibling]) await mkdir(d, { recursive: true });
    await writeFile(
      join(own, `${SID_A}.jsonl`),
      prompt(SID_A, 0, "Add refresh-token rotation please"),
    );
    await writeFile(
      join(sub, `${SID_B}.jsonl`),
      line(SID_B, 0, {
        type: "user",
        cwd: `${REPO}/packages/core`,
        message: { role: "user", content: "Refactor the core package exports" },
      }),
    );
    const SID_C = "cccccccc-3333-4333-8333-333333333333";
    await writeFile(
      join(sibling, `${SID_C}.jsonl`),
      line(SID_C, 0, {
        type: "user",
        cwd: "/work/widgets-old",
        message: { role: "user", content: "Work in the old repository copy" },
      }),
    );
    await writeFile(join(own, "not-a-session.jsonl"), "{}\n");
    const { daemon } = makeDaemon({
      login: "alice",
      remote,
      now: () => now,
      projectsDir: projects,
    });
    await daemon.start();
    await daemon.tick();
    expect(daemon.trackedSessions.map((s) => s.agentId).sort()).toEqual([
      "alice--aaaaaaaa",
      "alice--bbbbbbbb",
    ]);
    await daemon.stop();
  });

  it("ignores transcripts not modified in the last 30 minutes", async () => {
    const projects = join(root, "projects");
    const own = join(projects, claudeProjectSlug(REPO));
    await mkdir(own, { recursive: true });
    const file = join(own, `${SID_A}.jsonl`);
    await writeFile(file, prompt(SID_A, 0, "Add refresh-token rotation please"));
    const mtime = (await stat(file)).mtimeMs;
    const remote = new MemoryRemote(() => mtime);
    const { daemon } = makeDaemon({
      login: "alice",
      remote,
      now: () => mtime + 31 * 60_000,
      projectsDir: projects,
    });
    await daemon.start();
    await daemon.tick();
    expect(daemon.trackedSessions).toHaveLength(0);
    await daemon.stop();
  });

  it("rebuilds a session's facts when its transcript is truncated", async () => {
    let now = T0;
    const remote = new MemoryRemote(() => now);
    const file = join(root, `${SID_A}.jsonl`);
    await writeFile(file, prompt(SID_A, 0, "Add refresh-token rotation to the auth middleware"));
    const { daemon } = makeDaemon({ login: "alice", files: [file], remote, now: () => now });
    await daemon.start();
    await daemon.tick();
    await writeFile(file, prompt(SID_A, 1, "Short new topic about billing docs"));
    now += 1000;
    await daemon.tick();
    expect(daemon.trackedSessions[0]?.currentFacts.intentPrompt).toBe(
      "Short new topic about billing docs",
    );
    await daemon.stop();
  });

  it("dry run renders cards but never pushes", async () => {
    const remote = new MemoryRemote(() => T0);
    const file = join(root, `${SID_A}.jsonl`);
    await writeFile(file, prompt(SID_A, 0, "Add refresh-token rotation to the auth middleware"));
    const { daemon, logs } = makeDaemon({
      login: "alice",
      files: [file],
      remote,
      now: () => T0,
      dryRun: true,
    });
    await daemon.start();
    await daemon.tick();
    expect(remote.writes).toHaveLength(0);
    expect(logs.some((l) => l.startsWith("dry run, would push alice--aaaaaaaa"))).toBe(true);
    await daemon.stop();
  });

  it("maps file names and cwds", () => {
    expect(sid8FromFile(`/x/${SID_A}.jsonl`)).toBe("aaaaaaaa");
    expect(sid8FromFile("/x/notes.jsonl")).toBeUndefined();
    expect(isInsideRepo(REPO, REPO)).toBe(true);
    expect(isInsideRepo(`${REPO}/a/b`, REPO)).toBe(true);
    expect(isInsideRepo("/work/widgets-old", REPO)).toBe(false);
    expect(claudeProjectSlug("/Users/dev/B.T.O. app")).toBe("-Users-dev-B-T-O--app");
    expect(defaultStateDir("github.com/acme/widgets", "/home/dev")).toBe(
      "/home/dev/.agent-live-share/github.com/acme/widgets",
    );
  });
});

describe("daemon: lock and local state", () => {
  it("allows one daemon per repo, and takes over a stale lock", async () => {
    let now = T0;
    const remote = new MemoryRemote(() => now);
    const first = makeDaemon({ login: "alice", files: [], remote, now: () => now });
    expect(await first.daemon.start()).toEqual({ ok: true });
    const second = makeDaemon({ login: "alice", files: [], remote, now: () => now });
    const refused = await second.daemon.start();
    expect(refused.ok).toBe(false);
    // The first daemon stops heartbeating (e.g. the laptop slept and it hung).
    now += LOCK_STALE_MS + 1;
    expect(await second.daemon.start()).toEqual({ ok: true });
    await expect(first.daemon.tick()).rejects.toThrow("lock lost");
    await second.daemon.stop();
  });

  it("releases the lock on stop, and only its own", async () => {
    const dir = join(root, "lockdir");
    await mkdir(dir);
    const a = await DaemonLock.acquire(dir);
    if (!a.ok) throw new Error("expected lock");
    await a.lock.release();
    const b = await DaemonLock.acquire(dir);
    expect(b.ok).toBe(true);
  });

  it("writes view.json and local.json atomically with private permissions", async () => {
    const remote = new MemoryRemote(() => T0);
    const file = join(root, `${SID_A}.jsonl`);
    await writeFile(file, prompt(SID_A, 0, "Add refresh-token rotation to the auth middleware"));
    const { daemon } = makeDaemon({ login: "alice", files: [file], remote, now: () => T0 });
    await daemon.start();
    await daemon.tick();
    const local = JSON.parse(await readFile(daemon.localPath, "utf8"));
    expect(local.sessions["alice--aaaaaaaa"]).toMatchObject({ transcript: file, seq: 1 });
    expect((await stat(daemon.viewPath)).mode & 0o777).toBe(0o600);
    expect((await stat(join(root, "state-alice"))).mode & 0o777).toBe(0o700);
    await daemon.stop();
  });
});

describe("daemon: outbox (claims and notes from als-mcp)", () => {
  const entryBase = (sid8: string, sec: number) => ({
    v: 1 as const,
    sid8,
    at: new Date(T0 + sec * 1000).toISOString(),
  });

  it("folds claims and notes into the session's card, redacts the note, and pushes", async () => {
    let now = T0;
    const remote = new MemoryRemote(() => now);
    const file = join(root, `${SID_A}.jsonl`);
    await writeFile(file, prompt(SID_A, 0, "Add refresh-token rotation to the auth middleware"));
    const { daemon, logs } = makeDaemon({ login: "alice", files: [file], remote, now: () => now });
    await daemon.start();
    await daemon.tick(); // first push, no claims yet
    const stateDir = join(root, "state-alice");
    await writeOutboxEntry(stateDir, {
      ...entryBase("aaaaaaaa", 1),
      op: "claim",
      globs: ["src/auth/**"],
      ttlMinutes: 60,
    });
    await writeOutboxEntry(stateDir, {
      ...entryBase("aaaaaaaa", 1),
      op: "note",
      text: "Refactoring session.ts, ping ops@example.com first",
      to: "*",
    });
    for (let s = 1; s <= 20; s++) {
      now = T0 + s * 1000;
      await daemon.tick();
    }
    const pushed = JSON.parse(remote.read(agentPath("alice--aaaaaaaa")) ?? "{}");
    expect(pushed.claims).toEqual([
      {
        glob: "src/auth/**",
        since: new Date(T0 + 1000).toISOString(),
        until: new Date(T0 + 1000 + 3_600_000).toISOString(),
      },
    ]);
    expect(pushed.notes).toEqual([
      {
        to: "*",
        text: "Refactoring session.ts, ping [REDACTED:email] first",
        at: new Date(T0 + 1000).toISOString(),
      },
    ]);
    expect(pushed.meta.redactions).toBeGreaterThanOrEqual(1);
    expect(logs).toContain("outbox: claim applied to alice--aaaaaaaa");
    expect(await readFile(join(stateDir, "local.json"), "utf8")).toContain("src/auth/**");
    await daemon.stop();
  });

  it("keeps an entry for an untracked session for 10 minutes, then drops it", async () => {
    let now = T0;
    const remote = new MemoryRemote(() => now);
    const { daemon, logs } = makeDaemon({ login: "alice", files: [], remote, now: () => now });
    await daemon.start();
    const stateDir = join(root, "state-alice");
    await writeOutboxEntry(stateDir, { ...entryBase("cccccccc", 0), op: "release" });
    now = T0 + 9 * 60_000;
    await daemon.tick();
    expect(logs.some((l) => l.includes("untracked session"))).toBe(false);
    now = T0 + 11 * 60_000;
    await daemon.tick();
    expect(logs).toContain("outbox: dropped a release for an untracked session");
    await daemon.stop();
  });

  it("restores claims and notes after a restart, dropping invalid ones", async () => {
    const now = T0;
    const remote = new MemoryRemote(() => now);
    const file = join(root, `${SID_A}.jsonl`);
    await writeFile(file, prompt(SID_A, 0, "Add refresh-token rotation to the auth middleware"));
    const stateDir = join(root, "state-alice");
    await mkdir(stateDir, { recursive: true });
    const good = {
      glob: "src/**",
      since: new Date(T0).toISOString(),
      until: new Date(T0 + 3_600_000).toISOString(),
    };
    const bad = {
      glob: "x/**",
      since: new Date(T0).toISOString(),
      until: new Date(T0 - 1).toISOString(),
    };
    await writeFile(
      join(stateDir, "local.json"),
      JSON.stringify({
        v: 1,
        sessions: {
          "alice--aaaaaaaa": {
            transcript: file,
            seq: 4,
            lastPushedAt: null,
            claims: [good, bad],
            notes: [
              { to: "*", text: "hi", at: new Date(T0).toISOString() },
              { to: "*", text: "" },
            ],
          },
        },
      }),
    );
    const { daemon } = makeDaemon({ login: "alice", files: [file], remote, now: () => now });
    await daemon.start();
    await daemon.tick();
    expect(daemon.trackedSessions[0]?.overlay).toEqual({
      claims: [good],
      notes: [{ to: "*", text: "hi", at: new Date(T0).toISOString() }],
    });
    expect(JSON.parse(remote.read(agentPath("alice--aaaaaaaa")) ?? "{}").claims).toEqual([good]);
    await daemon.stop();
  });
});

describe("daemon: team config and GC (Week 4)", () => {
  const editLine = (sec: number, path: string) => edit(SID_A, sec, `t${sec}`, path);

  it("pushes nothing before the first read of the branch, then honours the team's neverSyncPaths", async () => {
    let now = T0;
    const remote = new MemoryRemote(() => now);
    remote.commit(".agents/config.json", JSON.stringify({ neverSyncPaths: ["internal/**"] }));
    const file = join(root, `${SID_A}.jsonl`);
    await writeFile(
      file,
      prompt(SID_A, 0, "Add refresh-token rotation to the auth middleware") +
        editLine(1, `${REPO}/internal/keys.ts`) +
        editLine(2, `${REPO}/src/auth/refresh.ts`),
    );
    const transport = new MemoryTransport(remote, { unavailableRate: 1 });
    const logs: string[] = [];
    const daemon = new Daemon({
      repoId: "github.com/acme/widgets",
      repoRoot: REPO,
      login: "alice",
      transport,
      stateDir: join(root, "state-alice"),
      projectsDir: join(root, "projects"),
      sessionFiles: [file],
      head: () => "abc1234",
      clock: () => now,
      random: () => 0.5,
      sleep: async () => {},
      log: (m) => logs.push(m),
    });
    await daemon.start();
    await daemon.tick(); // offline: the config can't be read, so nothing is pushed
    expect(transport.calls.writeFile).toBe(0);
    expect(logs).toContain(
      "waiting for the first read of the sync branch (team config) before pushing",
    );

    transport.faults = {};
    now += 60_000;
    await daemon.tick();
    const pushed = JSON.parse(remote.read(agentPath("alice--aaaaaaaa")) ?? "{}");
    expect(pushed.files).toEqual({ modified: [], inProgress: ["src/auth/refresh.ts"] }); // internal/keys.ts never left the machine
    expect(
      logs.some((l) =>
        l.startsWith("team config: loaded (0 patterns, 0 allowlisted, 1 never-sync paths)"),
      ),
    ).toBe(true);
    await daemon.stop();
  });

  it("fails closed on an invalid team config, and resumes once it's fixed", async () => {
    let now = T0;
    const remote = new MemoryRemote(() => now);
    const bad = remote.commit(".agents/config.json", JSON.stringify({ extraPatterns: ["(a+)+"] }));
    const file = join(root, `${SID_A}.jsonl`);
    await writeFile(file, prompt(SID_A, 0, "Add refresh-token rotation to the auth middleware"));
    const { daemon, logs } = makeDaemon({ login: "alice", files: [file], remote, now: () => now });
    await daemon.start();
    await daemon.tick();
    expect(remote.read(agentPath("alice--aaaaaaaa"))).toBeUndefined();
    expect(logs.some((l) => l.includes("team config: INVALID"))).toBe(true);
    expect(
      logs.some((l) =>
        l.includes(
          "not pushing alice--aaaaaaaa: blocked (team config .agents/config.json is invalid",
        ),
      ),
    ).toBe(true);

    remote.commit(".agents/config.json", JSON.stringify({ extraPatterns: ["ACME-[0-9]+"] }), bad);
    for (let s = 1; s <= 15; s++) {
      now = T0 + s * 1000;
      await daemon.tick();
    }
    expect(remote.read(agentPath("alice--aaaaaaaa"))).toContain("refresh-token rotation");
    await daemon.stop();
  });

  it("GCs our old ended cards and abandoned ones, but never a tracked session or a changed card", async () => {
    let now = T0;
    const remote = new MemoryRemote(() => now);
    const old = (agentId: string, ageDays: number, status: string) =>
      JSON.stringify({
        v: 1,
        agentId,
        owner: { login: agentId.split("--")[0] },
        tool: "claude-code",
        seq: 1,
        updatedAt: new Date(T0 - ageDays * 86_400_000).toISOString(),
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
    remote.commit(agentPath("alice--00000001"), old("alice--00000001", 8, "ended"));
    remote.commit(agentPath("bob--00000002"), old("bob--00000002", 8, "ended"));
    remote.commit(agentPath("carol--00000003"), old("carol--00000003", 31, "active"));
    const { daemon, logs } = makeDaemon({ login: "alice", files: [], remote, now: () => now });
    await daemon.start();
    await daemon.tick(); // first poll; GC waits a minute after start
    expect(remote.head.files.size).toBe(3);
    // A live agent rewrites its card between our read and the delete: CAS leaves it alone.
    remote.commit(
      agentPath("carol--00000003"),
      old("carol--00000003", 0, "active"),
      remote.head.files.get(agentPath("carol--00000003")),
    );
    now += 61_000;
    await daemon.tick();
    expect(remote.read(agentPath("alice--00000001"))).toBeUndefined(); // ours, ended 8 days ago
    expect(remote.read(agentPath("bob--00000002"))).toBeDefined(); // someone else's: only after 30 days
    expect(remote.read(agentPath("carol--00000003"))).toBeDefined(); // changed since we read it
    expect(logs).toContain("gc: removed alice--00000001 (ended over 7 days ago)");
    expect(logs).toContain("gc: carol--00000003 changed since it was read; left alone");
    expect(daemon.callsPerHour().delete).toBe(2);
    await daemon.stop();
  });
});

describe("daemon: Tier 2 (opt-in Haiku summaries)", () => {
  function withTier2(summarize: (input: unknown) => Promise<unknown>) {
    const calls: unknown[] = [];
    return {
      calls,
      tier2: {
        summarize: async (input: unknown) => {
          calls.push(input);
          return summarize(input) as never;
        },
      },
    };
  }

  async function run(
    tier2: { summarize: (input: never) => Promise<never> },
    remote: MemoryRemote,
    clock: { now: number },
    file: string,
  ) {
    const logs: string[] = [];
    const daemon = new Daemon({
      repoId: "github.com/acme/widgets",
      repoRoot: REPO,
      login: "alice",
      transport: new MemoryTransport(remote),
      stateDir: join(root, "state-alice"),
      projectsDir: join(root, "projects"),
      sessionFiles: [file],
      head: () => "abc1234",
      clock: () => clock.now,
      random: () => 0.5,
      sleep: async () => {},
      log: (m) => logs.push(m),
      tier2,
    });
    await daemon.start();
    return { daemon, logs };
  }

  it("publishes the Haiku summary (scrubbed) as a distillTier-2 card, and counts its cost", async () => {
    const clock = { now: T0 };
    const remote = new MemoryRemote(() => clock.now);
    const file = join(root, `${SID_A}.jsonl`);
    await writeFile(file, prompt(SID_A, 0, "Add refresh-token rotation to the auth middleware"));
    const t = withTier2(async () => ({
      output: {
        intent: "Rotate refresh tokens in the auth middleware.",
        summary: "Rotation written; ping ops@example.com about deploy.",
        decisions: ["Sliding expiry"],
        blockers: [],
      },
      inputTokens: 2000,
      outputTokens: 200,
    }));
    const { daemon } = await run(t.tier2 as never, remote, clock, file);
    await daemon.tick(); // first push (Tier 1) while Tier 2 runs in the background
    await daemon.trackedSessions[0]?.tier2Settled();
    for (let s = 1; s <= 20; s++) {
      clock.now = T0 + s * 1000;
      await daemon.tick();
    }
    const card = JSON.parse(remote.read(agentPath("alice--aaaaaaaa")) ?? "{}");
    expect(card.meta.distillTier).toBe(2);
    expect(card.intent).toBe("Rotate refresh tokens in the auth middleware.");
    expect(card.summary).toBe("Rotation written; ping [REDACTED:email] about deploy.");
    expect(card.decisions).toEqual(["Sliding expiry"]);
    expect(t.calls).toHaveLength(1); // nothing new to summarise since
    expect(daemon.tier2Metrics()).toMatchObject({
      calls: 1,
      failures: 0,
      inputTokens: 2000,
      outputTokens: 200,
    });
    expect(daemon.tier2Metrics().costUsd).toBeCloseTo(0.0003);
    await daemon.stop();
  });

  it("stays on Tier 1 when Haiku fails, and logs only the error class", async () => {
    const clock = { now: T0 };
    const remote = new MemoryRemote(() => clock.now);
    const file = join(root, `${SID_A}.jsonl`);
    await writeFile(file, prompt(SID_A, 0, "Add refresh-token rotation to the auth middleware"));
    class TimeoutLike extends Error {
      override name = "APIConnectionTimeoutError";
    }
    const t = withTier2(async () => {
      throw new TimeoutLike("secret session text should never be logged");
    });
    const { daemon, logs } = await run(t.tier2 as never, remote, clock, file);
    await daemon.tick();
    await daemon.trackedSessions[0]?.tier2Settled();
    clock.now += 20_000;
    await daemon.tick();
    const card = JSON.parse(remote.read(agentPath("alice--aaaaaaaa")) ?? "{}");
    expect(card.meta.distillTier).toBe(1);
    expect(logs).toContain(
      "tier-2: alice--aaaaaaaa failed (APIConnectionTimeoutError); keeping the previous summary or Tier 1",
    );
    expect(logs.join("\n")).not.toContain("secret session text");
    expect(daemon.tier2Metrics()).toMatchObject({ calls: 1, failures: 1 });
    await daemon.stop();
  });

  it("sends nothing to the API while the team config is invalid", async () => {
    const clock = { now: T0 };
    const remote = new MemoryRemote(() => clock.now);
    remote.commit(".agents/config.json", JSON.stringify({ extraPatterns: ["(a+)+"] }));
    const file = join(root, `${SID_A}.jsonl`);
    await writeFile(file, prompt(SID_A, 0, "Add refresh-token rotation to the auth middleware"));
    const t = withTier2(async () => ({
      output: { intent: "", summary: "", decisions: [], blockers: [] },
      inputTokens: 0,
      outputTokens: 0,
    }));
    const { daemon } = await run(t.tier2 as never, remote, clock, file);
    for (let s = 0; s < 5; s++) {
      clock.now = T0 + s * 1000;
      await daemon.tick();
      // New prompt each time: Tier 2 would be due if it were allowed.
      await appendFile(
        file,
        prompt(SID_A, s + 1, `Another substantive request number ${s} about billing`),
      );
    }
    expect(t.calls).toHaveLength(0);
    await daemon.stop();
  });
});

describe("daemon: Tier-2 input lists the session's own files (Week-4 live check)", () => {
  it("includes edited files on the very first call, never-sync files excluded", async () => {
    const clock = { now: T0 };
    const remote = new MemoryRemote(() => clock.now);
    const file = join(root, `${SID_A}.jsonl`);
    await writeFile(
      file,
      prompt(SID_A, 0, "Fix the rounding bug in invoice totals") +
        edit(SID_A, 1, "e1", `${REPO}/src/billing/invoice.ts`) +
        edit(SID_A, 2, "e2", `${REPO}/.env.local`),
    );
    const inputs: { facts: { files: string[] } }[] = [];
    const daemon = new Daemon({
      repoId: "github.com/acme/widgets",
      repoRoot: REPO,
      login: "alice",
      transport: new MemoryTransport(remote),
      stateDir: join(root, "state-alice"),
      projectsDir: join(root, "projects"),
      sessionFiles: [file],
      head: () => "abc1234",
      clock: () => clock.now,
      random: () => 0.5,
      sleep: async () => {},
      tier2: {
        summarize: async (input) => {
          inputs.push(input as never);
          return {
            output: { intent: "Fix rounding.", summary: "", decisions: [], blockers: [] },
            inputTokens: 1,
            outputTokens: 1,
          };
        },
      },
    });
    await daemon.start();
    await daemon.tick();
    await daemon.trackedSessions[0]?.tier2Settled();
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.facts.files).toEqual(["src/billing/invoice.ts"]);
    await daemon.stop();
  });
});

describe("daemon: Nov 2026 review fixes (second pass)", () => {
  it("writes no state files on stop after another daemon took the lock", async () => {
    let now = T0;
    const remote = new MemoryRemote(() => now);
    const file = join(root, `${SID_A}.jsonl`);
    await writeFile(file, prompt(SID_A, 0, "Add refresh-token rotation to the auth middleware"));
    const first = makeDaemon({ login: "alice", files: [file], remote, now: () => now });
    await first.daemon.start();
    await first.daemon.tick();
    now += LOCK_STALE_MS + 1;
    const second = makeDaemon({ login: "alice", files: [], remote, now: () => now });
    expect(await second.daemon.start()).toEqual({ ok: true });
    await second.daemon.tick();
    const theirs = await readFile(second.daemon.viewPath, "utf8");
    await expect(first.daemon.tick()).rejects.toBeInstanceOf(LockLostError);
    await first.daemon.stop();
    expect(await readFile(second.daemon.viewPath, "utf8")).toBe(theirs);
    expect((JSON.parse(theirs) as ViewFile).ownAgentIds).toEqual([]);
    await second.daemon.stop();
  });

  it("measures staleness against the nominal poll interval, not the backoff delay", async () => {
    let now = T0;
    const remote = new MemoryRemote(() => now);
    const file = join(root, `${SID_A}.jsonl`);
    await writeFile(file, prompt(SID_A, 0, "Add refresh-token rotation to the auth middleware"));
    const transport = new MemoryTransport(remote);
    const daemon = new Daemon({
      repoId: "github.com/acme/widgets",
      repoRoot: REPO,
      login: "alice",
      transport,
      stateDir: join(root, "state-alice"),
      projectsDir: join(root, "projects"),
      sessionFiles: [file],
      head: () => "abc1234",
      clock: () => now,
      random: () => 0.5,
      sleep: async () => {},
    });
    await daemon.start();
    await daemon.tick();
    transport.faults = { unavailableRate: 1 };
    let maxInterval = 0;
    for (let s = 1; s <= 300; s++) {
      now = T0 + s * 1000;
      await daemon.tick();
      maxInterval = Math.max(maxInterval, daemon.buildView().pollIntervalMs);
    }
    // The poller backed off to 160 s, but the view's interval stays nominal.
    expect(daemon.poller.metrics.failures).toBeGreaterThanOrEqual(4);
    expect(maxInterval).toBe(10_000);
    await daemon.stop();
  });

  it("logs a reason for not pushing once per change, including outages", async () => {
    let now = T0;
    const remote = new MemoryRemote(() => now);
    remote.commit(".agents/config.json", JSON.stringify({ extraPatterns: ["(a+)+"] }));
    const file = join(root, `${SID_A}.jsonl`);
    await writeFile(file, prompt(SID_A, 0, "Add refresh-token rotation to the auth middleware"));
    const transport = new MemoryTransport(remote);
    const logs: string[] = [];
    const daemon = new Daemon({
      repoId: "github.com/acme/widgets",
      repoRoot: REPO,
      login: "alice",
      transport,
      stateDir: join(root, "state-alice"),
      projectsDir: join(root, "projects"),
      sessionFiles: [file],
      head: () => "abc1234",
      clock: () => now,
      random: () => 0.5,
      sleep: async () => {},
      log: (m) => logs.push(m),
    });
    await daemon.start();
    for (let s = 0; s < 10; s++) {
      now = T0 + s * 1000;
      await daemon.tick();
    }
    expect(logs.filter((l) => l.includes("not pushing alice--aaaaaaaa: blocked"))).toHaveLength(1);

    // Fix the config, then go offline: the outage is logged once too.
    remote.commit(
      ".agents/config.json",
      JSON.stringify({}),
      remote.head.files.get(".agents/config.json"),
    );
    transport.faults = { unavailableRate: 1 };
    for (let s = 10; s < 200; s++) {
      now = T0 + s * 1000;
      await daemon.tick();
    }
    expect(logs.filter((l) => l.startsWith("not pushing alice--aaaaaaaa: unavailable"))).toEqual(
      [],
    ); // the config fix was never read: no push attempted
    expect(logs.filter((l) => l.startsWith("poll failed: unavailable"))).toHaveLength(1);
    await daemon.stop();
  });

  it("logs a failed push once while offline", async () => {
    let now = T0;
    const remote = new MemoryRemote(() => now);
    const file = join(root, `${SID_A}.jsonl`);
    await writeFile(file, prompt(SID_A, 0, "Add refresh-token rotation to the auth middleware"));
    const { daemon, logs } = makeDaemon({ login: "alice", files: [file], remote, now: () => now });
    await daemon.start();
    await daemon.tick();
    const transport = (daemon as unknown as { opts: { transport: MemoryTransport } }).opts
      .transport;
    transport.faults = { unavailableRate: 1 };
    await appendFile(file, prompt(SID_A, 20, "Now fix the clock-skew tests"));
    for (let s = 20; s < 400; s++) {
      now = T0 + s * 1000;
      await daemon.tick();
    }
    expect(
      logs.filter((l) => l.startsWith("not pushing alice--aaaaaaaa: unavailable")),
    ).toHaveLength(1);
    await daemon.stop();
  });

  it("lets GC remove a tracked session's card once it has been ended for days, and doesn't re-create it", async () => {
    let now = T0;
    const remote = new MemoryRemote(() => now);
    const file = join(root, `${SID_A}.jsonl`);
    await writeFile(file, prompt(SID_A, 0, "Add refresh-token rotation to the auth middleware"));
    const { daemon, logs } = makeDaemon({ login: "alice", files: [file], remote, now: () => now });
    await daemon.start();
    // Tick hourly (GC's own interval) for 9 days: the card goes ended, then is
    // 7 days old. Each tick does real file I/O, so finer steps made this time
    // out under coverage on CI.
    for (let hour = 0; hour <= 9 * 24; hour++) {
      now = T0 + hour * 60 * 60_000;
      await daemon.tick();
    }
    expect(logs).toContain("gc: removed alice--aaaaaaaa (ended over 7 days ago)");
    expect(remote.read(agentPath("alice--aaaaaaaa"))).toBeUndefined();
    expect(logs.some((l) => l.includes("(reconcile)"))).toBe(false);
    await daemon.stop();
  });

  it("starts no lower than local.json's seq when its remote card is gone", async () => {
    let now = T0;
    const remote = new MemoryRemote(() => now);
    const file = join(root, `${SID_A}.jsonl`);
    await writeFile(file, prompt(SID_A, 0, "Add refresh-token rotation to the auth middleware"));
    const first = makeDaemon({ login: "alice", files: [file], remote, now: () => now });
    await first.daemon.start();
    await first.daemon.tick();
    await appendFile(file, edit(SID_A, 20, "t1", `${REPO}/src/auth/refresh.ts`));
    for (let s = 20; s <= 90; s++) {
      now = T0 + s * 1000;
      await first.daemon.tick();
    }
    const seq = first.daemon.trackedSessions[0]?.publisher.seq as number;
    expect(seq).toBeGreaterThanOrEqual(2);
    await first.daemon.stop();
    remote.remove(agentPath("alice--aaaaaaaa")); // GC'd while we were down
    const second = makeDaemon({ login: "alice", files: [file], remote, now: () => now });
    await second.daemon.start();
    now += 1000;
    await second.daemon.tick();
    expect(JSON.parse(remote.read(agentPath("alice--aaaaaaaa")) ?? "{}").seq).toBe(seq);
    await second.daemon.stop();
  });

  it("does not re-render a quiet session every tick", async () => {
    let now = T0;
    const remote = new MemoryRemote(() => now);
    const file = join(root, `${SID_A}.jsonl`);
    await writeFile(file, prompt(SID_A, 0, "Add refresh-token rotation to the auth middleware"));
    const { daemon } = makeDaemon({ login: "alice", files: [file], remote, now: () => now });
    await daemon.start();
    await daemon.tick();
    const s = daemon.trackedSessions[0] as SessionTracker;
    const render = vi.spyOn(s, "render");
    for (let t = 1; t <= 120; t++) {
      now = T0 + t * 1000;
      await daemon.tick();
    }
    expect(render.mock.calls.length).toBeLessThanOrEqual(2);
    // A status boundary (idle at 5 min) still re-renders and pushes it.
    for (let t = 121; t <= 330; t++) {
      now = T0 + t * 1000;
      await daemon.tick();
    }
    expect(JSON.parse(remote.read(agentPath("alice--aaaaaaaa")) ?? "{}").status).toBe("idle");
    await daemon.stop();
  });
});

describe("daemon: subagent transcripts (Nov 2026 review)", () => {
  it("puts a subagent's file edits on the parent session's card", async () => {
    let now = T0;
    const remote = new MemoryRemote(() => now);
    const file = join(root, `${SID_A}.jsonl`);
    await writeFile(file, prompt(SID_A, 0, "Add refresh-token rotation to the auth middleware"));
    const subDir = join(root, SID_A, "subagents");
    await mkdir(subDir, { recursive: true });
    const sub = (sec: number, entry: Record<string, unknown>) =>
      line(SID_A, sec, { isSidechain: true, agentId: "a1b2c3", ...entry });
    await writeFile(
      join(subDir, "agent-a1b2c3.jsonl"),
      sub(1, { type: "user", message: { role: "user", content: "Write the rotation helper" } }) +
        sub(2, {
          type: "assistant",
          message: {
            role: "assistant",
            stop_reason: "tool_use",
            content: [
              {
                type: "tool_use",
                id: "s1",
                name: "Write",
                input: { file_path: `${REPO}/src/auth/rotate.ts`, content: "x" },
              },
            ],
          },
        }) +
        sub(3, {
          type: "assistant",
          message: {
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Done: the helper is written." }],
          },
        }),
    );
    const { daemon } = makeDaemon({ login: "alice", files: [file], remote, now: () => now });
    await daemon.start();
    for (let s = 0; s <= 70; s++) {
      now = T0 + s * 1000;
      await daemon.tick();
    }
    const card = JSON.parse(remote.read(agentPath("alice--aaaaaaaa")) ?? "{}");
    expect(card.files.inProgress).toEqual(["src/auth/rotate.ts"]);
    // The subagent's own reply and prompt are not the session's.
    expect(JSON.stringify(card)).not.toContain("Write the rotation helper");
    expect(card.status).toBe("active");
    await daemon.stop();
  });
});

describe("daemon: a hung git call (security review, Nov 2026)", () => {
  it("keeps ticking and pushing while a checkout refresh never returns", async () => {
    let now = T0;
    const remote = new MemoryRemote(() => now);
    const file = join(root, `${SID_A}.jsonl`);
    await writeFile(file, prompt(SID_A, 0, "Add refresh-token rotation to the auth middleware"));
    let calls = 0;
    const daemon = new Daemon({
      repoId: "github.com/acme/widgets",
      repoRoot: REPO,
      login: "alice",
      transport: new MemoryTransport(remote),
      stateDir: join(root, "state-alice"),
      projectsDir: join(root, "projects"),
      sessionFiles: [file],
      head: () => "abc1234",
      // First resolution answers; every refresh after that hangs forever.
      checkout: (cwd) =>
        calls++ === 0 ? Promise.resolve({ root: cwd, head: "abc1234" }) : new Promise(() => {}),
      clock: () => now,
      random: () => 0.5,
      sleep: async () => {},
    });
    await daemon.start();
    await daemon.tick();
    await appendFile(file, edit(SID_A, 40, "t1", `${REPO}/src/auth/refresh.ts`));
    for (let s = 1; s <= 120; s++) {
      now = T0 + s * 1000;
      await daemon.tick(); // would never return if the tick awaited the hung refresh
    }
    expect(calls).toBeGreaterThan(1);
    expect(JSON.parse(remote.read(agentPath("alice--aaaaaaaa")) ?? "{}").files.inProgress).toEqual([
      "src/auth/refresh.ts",
    ]);
    await daemon.stop();
  });
});
