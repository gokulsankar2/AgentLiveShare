import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeProjectSlug, Daemon, MemoryRemote, MemoryTransport } from "@als/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer } from "./server.js";

// docs/ARCHITECTURE.md §2.5: claim_paths / release_paths / post_note write to
// the outbox; the daemon publishes. The last test runs the whole loop across
// two "machines" sharing an in-memory remote.

const T0 = Date.parse("2026-11-21T10:00:00Z");
const REPO = "/work/widgets";
const SID_A = "aaaaaaaa-1111-4111-8111-111111111111";
const SID_B = "bbbbbbbb-2222-4222-8222-222222222222";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "als-mcp-writes-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function connect(opts: {
  stateDir: string;
  projects: string;
  sid?: string;
  now: () => number;
}) {
  const server = createServer({
    stateDir: opts.stateDir,
    repoRoot: REPO,
    env: opts.sid ? { CLAUDE_CODE_SESSION_ID: opts.sid } : {},
    projectDir: REPO,
    projectsDir: opts.projects,
    clock: opts.now,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as {
      content: { text: string }[];
      isError?: boolean;
    };
    return { text: r.content.map((c) => c.text).join("\n"), isError: r.isError === true };
  };
}

/** A projects dir where `sid`'s transcript exists for REPO. */
async function projectsWith(name: string, sid: string, body = "{}\n") {
  const projects = join(root, name);
  const dir = join(projects, claudeProjectSlug(REPO));
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${sid}.jsonl`);
  await writeFile(file, body);
  return { projects, file };
}

async function outbox(stateDir: string) {
  const dir = join(stateDir, "outbox");
  const names = (await readdir(dir).catch(() => [] as string[])).sort();
  return Promise.all(names.map(async (n) => JSON.parse(await readFile(join(dir, n), "utf8"))));
}

describe("als-mcp: write tools", () => {
  it("queue claims, releases and notes in the outbox, addressed by session", async () => {
    const { projects } = await projectsWith("projects", SID_A);
    const stateDir = join(root, "state");
    const call = await connect({ stateDir, projects, sid: SID_A, now: () => T0 });
    const c = await call("claim_paths", { globs: ["src/auth/**", "src/auth/**"], ttlMinutes: 30 });
    expect(c.isError).toBe(false);
    expect(c.text).toContain("Queued a claim on src/auth/** for 30 min");
    expect(c.text).toContain("doesn't seem to be running"); // no view.json yet
    await call("release_paths", {});
    await call("post_note", { text: "  Don't touch session.ts  ", to: "bob" });
    expect(await outbox(stateDir)).toEqual([
      {
        v: 1,
        sid8: "aaaaaaaa",
        at: new Date(T0).toISOString(),
        op: "claim",
        globs: ["src/auth/**"],
        ttlMinutes: 30,
      },
      { v: 1, sid8: "aaaaaaaa", at: new Date(T0).toISOString(), op: "release" },
      {
        v: 1,
        sid8: "aaaaaaaa",
        at: new Date(T0).toISOString(),
        op: "note",
        text: "Don't touch session.ts",
        to: "bob",
      },
    ]);
  });

  it("rejects bad globs, too many claims, bad recipients, and an unknown session", async () => {
    const { projects } = await projectsWith("projects", SID_A);
    const stateDir = join(root, "state");
    await mkdir(stateDir, { recursive: true });
    const until = new Date(T0 + 3_600_000).toISOString();
    const since = new Date(T0).toISOString();
    await writeFile(
      join(stateDir, "view.json"),
      JSON.stringify({
        v: 1,
        fetchedAt: since,
        ownAgentIds: ["me--aaaaaaaa"],
        agents: {
          "me--aaaaaaaa": {
            card: {
              v: 1,
              agentId: "me--aaaaaaaa",
              owner: { login: "me" },
              tool: "claude-code",
              seq: 1,
              updatedAt: since,
              status: "active",
              git: { branch: "main", head: "abc1234" },
              intent: "",
              summary: "",
              tasks: [],
              files: { modified: [], inProgress: [] },
              claims: ["a/**", "b/**", "c/**", "d/**"].map((glob) => ({ glob, since, until })),
              decisions: [],
              blockers: [],
              notes: [],
              meta: { distillTier: 1, redactions: 0, engine: "0.1.0" },
            },
          },
        },
      }),
    );
    const call = await connect({ stateDir, projects, sid: SID_A, now: () => T0 });
    expect((await call("claim_paths", { globs: ["/etc/**"] })).isError).toBe(true);
    expect((await call("claim_paths", { globs: ["../x"] })).text).toContain(
      "Not valid repo-relative globs",
    );
    const tooMany = await call("claim_paths", { globs: ["e/**", "f/**"] });
    expect(tooMany.isError).toBe(true);
    expect(tooMany.text).toContain("this would make 6");
    expect((await call("claim_paths", { globs: ["a/**", "e/**"] })).isError).toBe(false); // renewal doesn't count twice
    expect((await call("post_note", { text: "hi", to: "not a login!" })).isError).toBe(true);

    const nobody = await connect({ stateDir, projects: join(root, "empty"), now: () => T0 });
    const r = await nobody("post_note", { text: "hi" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Can't tell which Claude Code session");
  });
});

describe("als-mcp: the whole loop", () => {
  it("counts claims still on their way (queued, or held by the daemon but unpublished) toward the limit", async () => {
    const { projects } = await projectsWith("projects", SID_A);
    const stateDir = join(root, "state");
    const call = await connect({ stateDir, projects, sid: SID_A, now: () => T0 });
    // Two quick calls, before the daemon has published anything.
    expect(
      (await call("claim_paths", { globs: ["a/**", "b/**", "c/**"], ttlMinutes: 30 })).isError,
    ).toBe(false);
    const second = await call("claim_paths", { globs: ["d/**", "e/**", "f/**"], ttlMinutes: 30 });
    expect(second.isError).toBe(true);
    expect(second.text).toContain("this would make 6");
    // A queued release frees them up again.
    await call("release_paths", { globs: ["a/**"] });
    expect((await call("claim_paths", { globs: ["d/**", "e/**"], ttlMinutes: 30 })).isError).toBe(
      false,
    );
  });

  it("Alice claims through MCP; Bob's agent sees it in check_conflicts", async () => {
    let now = T0;
    const clock = () => now;
    const remote = new MemoryRemote(clock);
    const line = (sid: string, text: string) =>
      `${JSON.stringify({
        type: "user",
        sessionId: sid,
        cwd: REPO,
        gitBranch: "feat/x",
        timestamp: new Date(T0).toISOString(),
        message: { role: "user", content: text },
      })}\n`;
    const alice = await projectsWith(
      "pa",
      SID_A,
      line(SID_A, "Add refresh-token rotation to the auth middleware"),
    );
    const bob = await projectsWith(
      "pb",
      SID_B,
      line(SID_B, "Write the API docs for the billing endpoints"),
    );
    const daemon = (login: string, p: { projects: string; file: string }) =>
      new Daemon({
        repoId: "github.com/acme/widgets",
        repoRoot: REPO,
        login,
        transport: new MemoryTransport(remote),
        stateDir: join(root, `state-${login}`),
        projectsDir: p.projects,
        sessionFiles: [p.file],
        head: () => "abc1234",
        clock,
        random: () => 0.5,
        sleep: async () => {},
      });
    const da = daemon("alice", alice);
    const db = daemon("bob", bob);
    await da.start();
    await db.start();
    const tickBoth = async (seconds: number) => {
      for (let s = 0; s < seconds; s++) {
        await da.tick();
        await db.tick();
        now += 1000;
      }
    };
    await tickBoth(2);

    const aliceMcp = await connect({
      stateDir: join(root, "state-alice"),
      projects: alice.projects,
      sid: SID_A,
      now: clock,
    });
    const bobMcp = await connect({
      stateDir: join(root, "state-bob"),
      projects: bob.projects,
      sid: SID_B,
      now: clock,
    });
    expect((await aliceMcp("claim_paths", { globs: ["src/auth/**"] })).isError).toBe(false);
    expect(
      (await aliceMcp("post_note", { text: "Refactoring the auth middleware today" })).isError,
    ).toBe(false);

    // Alice's daemon applies the outbox and pushes after the debounce; Bob's polls it.
    await tickBoth(30);
    const r = await bobMcp("check_conflicts", { paths: ["src/auth/refresh.ts"] });
    expect(r.text).toContain("Possible conflicts on 1 of 1 path");
    expect(r.text).toContain('"winningClaim"');
    expect(r.text).toContain('"agentId": "alice--aaaaaaaa"');
    const card = await bobMcp("get_teammate_agent_status", { login: "alice" });
    expect(card.text).toContain("Refactoring the auth middleware today");

    // Alice releases; once that propagates, Bob sees no conflict.
    await aliceMcp("release_paths", {});
    await tickBoth(30);
    expect((await bobMcp("check_conflicts", { paths: ["src/auth/refresh.ts"] })).text).toBe(
      "No teammate is editing or has claimed that path.",
    );
    await da.stop();
    await db.stop();
  });
});
