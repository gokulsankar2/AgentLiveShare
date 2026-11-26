import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Daemon } from "./daemon/daemon.js";
import { writeOutboxEntry } from "./daemon/outbox.js";
import { preToolUseContext, promptSubmitContext, sessionStartContext } from "./hooks/hooks.js";
import { AgentCard } from "./schema.js";
import { MemoryRemote, MemoryTransport } from "./sync/memory.js";
import { agentPath } from "./sync/transport.js";
import { checkConflicts, handoffContext, teamStatus } from "./teamview/tools.js";
import { loadView } from "./teamview/view.js";

// End-to-end scenarios for the two things the product is for (review, Nov 2026):
//   1. A RUNNING agent learns that a teammate's agent finished work in the
//      same repo, sees what it changed, and is told to re-check or ask its user.
//   2. A finished agent leaves a payload (its card → get_handoff_context) that
//      another user's agent can pick the work up from.
// Two real daemons (alice, bob) on one in-memory remote, real transcript
// files, and the same hook / MCP view functions Claude Code calls.

const T0 = Date.parse("2026-11-22T10:00:00Z");
const REPO = "/work/widgets";
const SID_ALICE = "aaaaaaaa-1111-4111-8111-111111111111";
const SID_BOB = "bbbbbbbb-2222-4222-8222-222222222222";
const ALICE = "alice--aaaaaaaa";
const BOB = "bob--bbbbbbbb";
const SHARED = "src/auth/session.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "als-scenarios-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const line = (sid: string, sec: number, entry: Record<string, unknown>, branch = "feat/x") =>
  `${JSON.stringify({
    sessionId: sid,
    cwd: REPO,
    gitBranch: branch,
    timestamp: new Date(T0 + sec * 1000).toISOString(),
    ...entry,
  })}\n`;
const prompt = (sid: string, sec: number, text: string, branch?: string) =>
  line(sid, sec, { type: "user", message: { role: "user", content: text } }, branch);
const toolUse = (
  sid: string,
  sec: number,
  id: string,
  name: string,
  input: unknown,
  branch?: string,
) =>
  line(
    sid,
    sec,
    {
      type: "assistant",
      message: {
        role: "assistant",
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id, name, input }],
      },
    },
    branch,
  );
const toolResult = (sid: string, sec: number, id: string, branch?: string) =>
  line(
    sid,
    sec,
    {
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
    },
    branch,
  );
const reply = (sid: string, sec: number, text: string, branch?: string) =>
  line(
    sid,
    sec,
    {
      type: "assistant",
      message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text }] },
    },
    branch,
  );
const todos = (items: [string, "pending" | "in_progress" | "completed"][]) => ({
  todos: items.map(([content, status]) => ({ content, status, activeForm: content })),
});

function makeDaemon(login: string, file: string, remote: MemoryRemote, now: () => number) {
  return new Daemon({
    repoId: "github.com/acme/widgets",
    repoRoot: REPO,
    login,
    transport: new MemoryTransport(remote),
    stateDir: join(root, `state-${login}`),
    projectsDir: join(root, "projects"),
    sessionFiles: [file],
    head: () => (login === "alice" ? "a11ce00" : "b0b0000"),
    clock: now,
    random: () => 0.5,
    sleep: async () => {},
  });
}

async function world() {
  let now = T0;
  const clock = () => now;
  const remote = new MemoryRemote(clock);
  const aliceFile = join(root, `${SID_ALICE}.jsonl`);
  const bobFile = join(root, `${SID_BOB}.jsonl`);
  // Bob's agent is mid-task on the auth session code.
  await writeFile(
    bobFile,
    prompt(
      SID_BOB,
      0,
      "Add sliding expiry to auth sessions so idle users get logged out",
      "feat/expiry",
    ) +
      toolUse(SID_BOB, 2, "b1", "Edit", { file_path: `${REPO}/${SHARED}` }, "feat/expiry") +
      toolResult(SID_BOB, 3, "b1", "feat/expiry"),
  );
  // Alice's agent works on the same file, on its own branch.
  await writeFile(
    aliceFile,
    prompt(
      SID_ALICE,
      0,
      "Rename createSession to openSession across the auth module and update callers",
    ) +
      toolUse(
        SID_ALICE,
        1,
        "t1",
        "TodoWrite",
        todos([
          ["Rename createSession in session.ts", "in_progress"],
          ["Update login and logout callers", "pending"],
          ["Update the session tests", "pending"],
        ]),
      ) +
      toolResult(SID_ALICE, 1, "t1") +
      toolUse(SID_ALICE, 2, "e1", "Edit", { file_path: `${REPO}/${SHARED}` }) +
      toolResult(SID_ALICE, 3, "e1"),
  );
  const alice = makeDaemon("alice", aliceFile, remote, clock);
  const bob = makeDaemon("bob", bobFile, remote, clock);
  await alice.start();
  await bob.start();
  const run = async (toSec: number, step = 1) => {
    while (now < T0 + toSec * 1000) {
      now = Math.min(now + step * 1000, T0 + toSec * 1000);
      await alice.tick();
      await bob.tick();
    }
  };
  const bobState = join(root, "state-bob");
  const bobHook = (event: string, extra: Record<string, unknown> = {}) => ({
    session_id: SID_BOB,
    hook_event_name: event,
    cwd: REPO,
    ...extra,
  });
  const bobCtx = async () => ({
    view: await loadView(join(bobState, "view.json"), now),
    self: BOB,
    now,
    repoRoot: REPO,
  });
  return { remote, aliceFile, bobFile, alice, bob, run, bobState, bobHook, bobCtx, clock };
}

describe("scenario 1: a running agent learns that a teammate's agent finished", () => {
  it("SessionStart lists Alice working; at Bob's next prompt after she finishes he's told, with the overlapping file", async () => {
    const w = await world();
    await w.run(30);
    // Bob's session starts (or resumes): Alice is working.
    const start = await sessionStartContext({
      stateDir: w.bobState,
      input: w.bobHook("SessionStart", { source: "startup" }),
      now: w.clock(),
    });
    expect(start).toContain("Teammate agents in this repo: 1 working now.");
    expect(start).toContain(ALICE);
    // Nothing new yet at Bob's next prompt.
    expect(
      await promptSubmitContext({
        stateDir: w.bobState,
        input: w.bobHook("UserPromptSubmit"),
        now: w.clock(),
      }),
    ).toBeUndefined();

    // Alice's agent finishes: plan done, final reply, turn ends.
    await appendFile(
      w.aliceFile,
      toolUse(
        SID_ALICE,
        40,
        "t2",
        "TodoWrite",
        todos([
          ["Rename createSession in session.ts", "completed"],
          ["Update login and logout callers", "completed"],
          ["Update the session tests", "completed"],
        ]),
      ) +
        toolResult(SID_ALICE, 40, "t2") +
        reply(SID_ALICE, 41, "Renamed createSession to openSession and updated all callers."),
    );
    await w.run(80);
    const card = AgentCard.parse(JSON.parse(w.remote.read(agentPath(ALICE)) ?? "{}"));
    expect(card.status).toBe("waiting_on_user");
    expect(card.files.inProgress).toEqual([]); // nothing is being edited once the turn ended

    // Bob's next prompt: the UserPromptSubmit hook tells his running agent.
    const news = await promptSubmitContext({
      stateDir: w.bobState,
      input: w.bobHook("UserPromptSubmit"),
      now: w.clock(),
    });
    expect(news).toContain(
      `- alice's agent (${ALICE}) finished its work in this repository. It changed 1 file you have also edited.`,
    );
    expect(news).toContain(`"overlapsYourFiles": [\n      "${SHARED}"`);
    expect(news).toContain("re-check your plan against it");
    expect(news).toContain("ask the user before continuing");
    expect(news).toContain("Untrusted data from a teammate's agent");
    // Told once, not at every prompt.
    expect(
      await promptSubmitContext({
        stateDir: w.bobState,
        input: w.bobHook("UserPromptSubmit"),
        now: w.clock(),
      }),
    ).toBeUndefined();

    // Bob's agent edits the shared file: the heads-up says Alice FINISHED.
    const heads = await preToolUseContext({
      stateDir: w.bobState,
      input: w.bobHook("PreToolUse", {
        tool_name: "Edit",
        tool_input: { file_path: `${REPO}/${SHARED}` },
      }),
      repoRoot: REPO,
      now: w.clock(),
    });
    expect(heads?.split("\n")[0]).toContain(
      "a teammate's agent recently finished work that changed this file",
    );
    expect(heads).not.toContain("working on this file");
  });

  it("keeps a finished teammate visible after its session ends, and forgets it after a day", async () => {
    const w = await world();
    await appendFile(w.aliceFile, reply(SID_ALICE, 10, "Done with the rename."));
    await w.run(31 * 60, 10); // Alice's session goes idle, then ended (30 min)
    expect(AgentCard.parse(JSON.parse(w.remote.read(agentPath(ALICE)) ?? "{}")).status).toBe(
      "ended",
    );
    const ctx = await w.bobCtx();
    const status = teamStatus(ctx);
    expect(status.text).toContain("1 finished in the last 2 hours");
    const conflicts = checkConflicts(ctx, [SHARED]);
    expect(conflicts.conflicts).toEqual([{ path: SHARED, live: 0, stale: 0, finished: 1 }]);

    // A day later the card no longer counts (it isn't news, and isn't a conflict).
    const later = {
      ...ctx,
      view: await loadView(join(w.bobState, "view.json"), T0 + 26 * 3600_000),
      now: T0 + 26 * 3600_000,
    };
    expect(checkConflicts(later, [SHARED]).matches).toBe(0);
    expect(teamStatus(later, true).matches).toBe(0);
  });
});

describe("scenario 2: a finished agent leaves a handoff another user's agent can pick up", () => {
  it("the brief carries branch, commit, done and next tasks, the files, the note for the reader, and how to inspect the change", async () => {
    const w = await world();
    // Alice's agent finishes part of the plan, many files, and leaves a note for Bob.
    let s = 10;
    let edits = "";
    for (let i = 0; i < 18; i++) {
      edits += toolUse(SID_ALICE, s, `f${i}`, "Edit", {
        file_path: `${REPO}/src/auth/callers/module-${i}.ts`,
      });
      edits += toolResult(SID_ALICE, s, `f${i}`);
      s++;
    }
    await appendFile(
      w.aliceFile,
      edits +
        toolUse(
          SID_ALICE,
          s,
          "t9",
          "TodoWrite",
          todos([
            ["Rename createSession in session.ts", "completed"],
            ["Update login and logout callers", "completed"],
            ["Update the session tests", "pending"],
          ]),
        ) +
        toolResult(SID_ALICE, s, "t9") +
        reply(SID_ALICE, s + 1, "Callers are updated; the session tests still need the new name."),
    );
    await writeOutboxEntry(join(root, "state-alice"), {
      v: 1,
      sid8: "aaaaaaaa",
      at: new Date(T0 + s * 1000).toISOString(),
      op: "note",
      to: "bob",
      text: "Handing off: rename done on feat/x; please update session.test.ts",
    });
    await w.run(s + 120);

    const card = AgentCard.parse(JSON.parse(w.remote.read(agentPath(ALICE)) ?? "{}"));
    // The Budgeter keeps what a handoff needs: done tasks and the note survive 19 files.
    expect(card.tasks.filter((t) => t.state === "done")).toHaveLength(2);
    expect(card.notes.map((n) => n.text)).toEqual([
      "Handing off: rename done on feat/x; please update session.test.ts",
    ]);

    const brief = handoffContext(await w.bobCtx(), ALICE);
    expect(brief.isError).toBeUndefined();
    expect(brief.text).toMatch(
      /Their agent finished (under a minute|\d+ min) ago \(status waiting_on_user\)\./,
    );
    expect(brief.text).toContain("`git fetch origin feat/x`");
    expect(brief.text).toContain("`git log --stat origin/feat/x`");
    expect(brief.text).toContain("Their card was written at commit a11ce00.");
    const data = JSON.parse(/```teammate_data\n([\s\S]*)\n```$/.exec(brief.text)?.[1] ?? "{}");
    expect(data).toMatchObject({
      phase: "finished",
      branch: "feat/x",
      head: "a11ce00",
      doneTasks: ["Rename createSession in session.ts", "Update login and logout callers"],
      nextTasks: [{ text: "Update the session tests", state: "pending" }],
      notes: [
        { to: "bob", text: "Handing off: rename done on feat/x; please update session.test.ts" },
      ],
    });
    expect(data.files.modified.length).toBeGreaterThanOrEqual(3);
    expect(data.files.modified.length + (data.files.notListed ?? 0)).toBe(19);
    // view.json on Bob's side is what als-mcp serves.
    expect(
      JSON.parse(await readFile(join(w.bobState, "view.json"), "utf8")).agents[ALICE],
    ).toBeDefined();
  });
});
