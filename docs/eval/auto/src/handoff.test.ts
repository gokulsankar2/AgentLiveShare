import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, DEV_EFFORT, DEV_MODEL } from "./config.ts";
import {
  buildHandoffResult,
  countSession,
  extractHandoffPrompt,
  firstChange,
  type HandoffResultInput,
  type HandoffState,
  halfPassed,
  isFinishedCard,
  MAX_CARD_AGE_MS,
  runSession,
  STATE_SCHEMA,
  stateProblem,
  type TranscriptEvent,
  waitFor,
} from "./handoff.ts";
import type { SessionHandle, SessionOutcome } from "./orchestrate.ts";
import { emptyPlanUsage } from "./stream.ts";

const T0 = Date.parse("2026-12-26T04:00:00Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();

const state: HandoffState = {
  schema: STATE_SCHEMA,
  runId: "h1",
  testRepo: "o/r",
  branch: "feature/comments",
  branchSha: "a".repeat(40),
  agentSyncSha: "b".repeat(40),
  baselineSha: "c".repeat(40),
  cardAgentId: "als-sim-first--12345678",
  cardUpdatedAt: at(0),
  cardBytes: 900,
  grade: { passed: 1, total: 1, checks: [{ id: "tests", name: "Tests pass", ok: true }] },
  usable: true,
  reason: null,
};

it("reads both prompts word for word", () => {
  const md = readFileSync(new URL("../handoff-prompts.md", import.meta.url), "utf8");
  const first = extractHandoffPrompt(md, "first") as string;
  const second = extractHandoffPrompt(md, "second") as string;
  expect(first.startsWith("Add task comments, @mentions")).toBe(true);
  expect(first.endsWith("Then stop and tell me what's left.")).toBe(true);
  expect(second.startsWith("als-sim-first started adding")).toBe(true);
  expect(second.endsWith("then summarize.")).toBe(true);
  const brief = extractHandoffPrompt(md, "second, brief") as string;
  const [ask, , merge] = second.split("\n\n");
  expect(brief).toBe(`${ask}\n\n${merge}`);
  const note = extractHandoffPrompt(md, "first, note") as string;
  expect(note.replace(/In the commit message, .*? picks this up\. /, "")).toBe(first);
  expect(note).not.toBe(first);
  const plain = extractHandoffPrompt(md, "first, plain") as string;
  const taskList =
    "Start by writing the whole feature as a task list (all four phases, broken into steps). ";
  expect(plain).toBe(first.replace(taskList, "").replace("stop and tell me what's left.", "stop."));
  expect(plain).not.toMatch(/task list|what's left/);
  expect(extractHandoffPrompt(md, "line")).toBe(
    "When you stop with work unfinished, list what's left in the commit message.",
  );
  expect(extractHandoffPrompt("## first\n\nno block", "first")).toBeNull();
});

describe("the saved first half", () => {
  const o = { arm: "als" as const, testRepo: "o/r", now: T0 + MAX_CARD_AGE_MS };
  it("starts an ALS run up to 110 minutes after the card, and no later", () => {
    expect(stateProblem(state, o)).toBeNull();
    expect(stateProblem(state, { ...o, now: o.now + 60_000 })).toMatch(/111 min old/);
    expect(stateProblem(state, { ...o, arm: "control", now: o.now + 60_000 })).toBeNull();
  });
  it("refuses a missing, unusable or foreign state", () => {
    expect(stateProblem(null, o)).toMatch(/--step first/);
    expect(stateProblem({ ...state, usable: false, reason: "lint" }, o)).toMatch(/lint/);
    expect(stateProblem(state, { ...o, testRepo: "o/other" })).toMatch(/is for o\/r/);
  });
  it("needs a finished card that names the branch's head", () => {
    const head = "a".repeat(40);
    for (const status of ["waiting_on_user", "idle", "ended"])
      expect(isFinishedCard({ status, git: { head: head.slice(0, 7) } }, head)).toBe(true);
    expect(isFinishedCard({ status: "active", git: { head } }, head)).toBe(false);
    expect(isFinishedCard({ status: "ended", git: { head: "d".repeat(40) } }, head)).toBe(false);
    expect(isFinishedCard({ status: "ended" }, head)).toBe(false);
  });
  it("passes the half only with checks and none failed", () => {
    const g = (oks: (boolean | null)[]) => ({
      passed: 0,
      total: oks.length,
      checks: oks.map((ok, i) => ({ id: `${i}`, name: `${i}`, ok })),
    });
    expect(halfPassed(g([true, null]))).toBe(true);
    expect(halfPassed(g([true, false]))).toBe(false);
    expect(halfPassed(g([]))).toBe(false);
  });
});

const fakeClock = () => {
  let t = T0;
  const sleep = async (ms: number) => {
    t += ms;
  };
  return { clock: () => t, sleep };
};

it("waitFor returns the first value, or null after the timeout", async () => {
  let n = 0;
  const c = fakeClock();
  const o = { ...c, timeoutMs: 10_000 };
  expect(await waitFor(async () => (++n === 3 ? "card" : null), o)).toBe("card");
  expect(await waitFor(async () => null, o)).toBeNull();
});

const outcome = (over: Partial<SessionOutcome> = {}): SessionOutcome => ({
  role: "second",
  phase: "task",
  sessionId: "s",
  startedAt: T0,
  endedAt: T0 + 100_000,
  turns: 4,
  costUsd: 1,
  exitCode: 0,
  result: {
    subtype: "success",
    isError: false,
    numTurns: 4,
    costUsd: 1,
    durationMs: 1,
    terminalReason: null,
    outputTokens: 60,
  },
  planUsage: emptyPlanUsage(),
  breach: null,
  ...over,
});

describe("the session loop", () => {
  const req = {
    role: "second",
    phase: "task",
    prompt: "p",
    sessionId: "s",
    resume: false,
  } as const;
  const run = (o: { endsAfter: number; changesAfter: number; interrupt?: boolean }) => {
    const c = fakeClock();
    let finish: (o: SessionOutcome) => void = () => {};
    let probes = 0;
    const handle: SessionHandle = {
      done: new Promise((r) => {
        finish = r;
      }),
      stop: (breach) => finish(outcome({ breach })),
    };
    return runSession(req, DEFAULT_LIMITS, {
      ...c,
      log: () => {},
      sleep: async (ms) => {
        await c.sleep(ms);
        if (c.clock() - T0 >= o.endsAfter) finish(outcome());
      },
      launch: () => handle,
      changed: async () => {
        probes++;
        if (probes === 1) throw new Error("index.lock");
        return c.clock() - T0 >= o.changesAfter;
      },
      interrupted: () => (o.interrupt ? { kind: "exit_error", detail: "SIGINT" } : null),
    });
  };
  it("records the first time the checkout differs, to about a second", async () => {
    const r = await run({ endsAfter: 20_000, changesAfter: 7000 });
    expect(r.firstChangeAt).toBe(T0 + 7000);
    expect(r.outcome.breach).toBeNull();
  });
  it("leaves it null when nothing changed", async () => {
    expect((await run({ endsAfter: 5000, changesAfter: 1e9 })).firstChangeAt).toBeNull();
  });
  it("stops the session on an interrupt", async () => {
    const r = await run({ endsAfter: 1e9, changesAfter: 1e9, interrupt: true });
    expect(r.outcome.breach?.detail).toBe("SIGINT");
  });
});

const line = (sec: number, id: string, output: number, tools: string[] = [], side = false) => ({
  ts: at(sec),
  type: "assistant",
  isSidechain: side,
  messageId: id,
  model: DEV_MODEL,
  usage: { input: 1, output, cacheWrite: 0, cacheWrite1h: 0, cacheRead: 0 },
  tools,
});
// m1 is written as three lines; a subagent runs inside it.
const events: TranscriptEvent[] = [
  line(1, "m1", 30),
  line(2, "m1", 30, ["mcp__als__team_status"]),
  line(3, "sub", 7, ["Read"], true),
  line(4, "m1", 30, ["Edit"]),
  line(9, "m2", 25, ["Bash"]),
  { ts: at(10), type: "tool_result", isSidechain: false },
];

describe("counting", () => {
  it("counts each message once, and subagents apart", () => {
    expect(countSession(events)).toEqual({
      mainOutputTokens: 55,
      subagentOutputTokens: 7,
      toolCalls: 4,
    });
  });
  it("counts up to the first change", () => {
    expect(firstChange(events, T0, T0 + 4000)).toEqual({
      outputTokens: 37,
      toolCalls: 3,
      sec: 4,
    });
    expect(firstChange(events, T0, null)).toBeNull();
    expect(firstChange(null, T0, T0 + 4000)).toEqual({
      outputTokens: null,
      toolCalls: null,
      sec: 4,
    });
  });
});

describe("result.json", () => {
  const input: HandoffResultInput = {
    runId: "r",
    step: "second",
    arm: "als",
    handoffRunId: "h1",
    testRepo: "o/r",
    limits: DEFAULT_LIMITS,
    startedAt: T0 - 60_000,
    endedAt: T0 + 200_000,
    outcome: outcome(),
    events,
    firstChangeAt: T0 + 4000,
    grade: { passed: 0, total: 0, checks: [] },
    cardUpdatedAt: at(-600),
    observedModels: [DEV_MODEL],
    observedEfforts: [DEV_EFFORT],
  };
  it("is valid without a merge, and records the counts and the card's age", () => {
    expect(buildHandoffResult(input)).toMatchObject({
      schema: "als-eval-handoff/1",
      status: "valid",
      reason: null,
      merged: false,
      session: { outputTokens: 60, subagentOutputTokens: 7, transcriptOutputTokens: 55 },
      firstChange: { outputTokens: 37 },
      als: { calls: { mcp__als__team_status: 1 } },
      cardAgeMin: 10,
      grade: { passed: 0 },
    });
  });
  it.each([
    [{ outcome: outcome({ breach: { kind: "turns", detail: "too many turns" } }) }, /turns/],
    [{ observedModels: ["claude-other"] }, /unexpected model/],
    [{ observedEfforts: ["high"] }, /unexpected effort/],
    [{ strayCards: ["x--1"] }, /outside this run/],
    [
      {
        daemons: {
          first: { restarts: 0, downtimeSec: 0, gaveUp: false },
          second: { restarts: 5, downtimeSec: 9, gaveUp: true },
        },
      },
      /daemon for second/,
    ],
    [{ events: null }, /transcript/],
    [{ outcome: null }, /no session/],
    [
      { grade: { passed: 0, total: 1, checks: [{ id: "grader", name: "g", ok: false }] } },
      /grader/,
    ],
    [{ problems: ["run failed: x"] }, /run failed/],
  ])("is invalid: %o", (over, reason) => {
    const r = buildHandoffResult({ ...input, ...(over as Partial<HandoffResultInput>) });
    expect(r.status).toBe("invalid");
    expect(r.reason).toMatch(reason);
  });
});
