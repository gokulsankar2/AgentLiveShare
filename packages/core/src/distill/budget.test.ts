import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AgentCard, MAX_CARD_BYTES, serializedCardBytes, TARGET_CARD_BYTES } from "../schema.js";
import { parseTranscriptLines } from "../transcript/claude-code.js";
import { BudgetError, budgetCard } from "./budget.js";
import { distillEvents } from "./pipeline.js";

// docs/ARCHITECTURE.md §1.4 (Budgeter) and the Week-1 pipeline.

const base = (): AgentCard => ({
  v: 1,
  agentId: "dev--c0ffee00",
  owner: { login: "dev" },
  tool: "claude-code",
  seq: 1,
  updatedAt: "2026-11-11T10:00:00Z",
  status: "active",
  git: { branch: "main", head: "abc1234" },
  intent: "Add refresh-token rotation",
  summary: "1/3 tasks done, 3 files modified.",
  tasks: [],
  files: { modified: [], inProgress: [] },
  claims: [],
  decisions: [],
  blockers: [],
  notes: [],
  meta: { distillTier: 1, redactions: 0, engine: "0.1.0" },
});
const long = (n: number, c = "x") => c.repeat(n);
const at = "2026-11-11T10:00:00Z";

/** Forces trimming: the target until Dec 2026, which the cases below were written for. */
const TIGHT = { target: 1024 };

describe("distill: Budgeter", () => {
  it("leaves a card that already fits untouched", () => {
    const card = base();
    const r = budgetCard(card);
    expect(r.card).toBe(card);
    expect(r.steps).toEqual([]);
  });

  it("drops content in order: files.modified tail → inProgress tail → done tasks → decisions → summary → notes", () => {
    const card: AgentCard = {
      ...base(),
      summary: long(300, "s"),
      notes: [1, 2, 3].map((i) => ({ to: "*", text: long(150, `${i}`), at })),
      decisions: [1, 2, 3].map((i) => long(110, `${i}`)),
      files: {
        modified: Array.from({ length: 15 }, (_, i) => `src/module-${i}/file-${i}.ts`),
        inProgress: Array.from({ length: 6 }, (_, i) => `src/busy-${i}/file-${i}.ts`),
      },
      tasks: [
        { text: long(70, "d"), state: "done" },
        { text: long(70, "e"), state: "done" },
        { text: long(70, "p"), state: "pending" },
      ],
    };
    const r = budgetCard(card, TIGHT);
    expect(r.bytes).toBeLessThanOrEqual(TIGHT.target);
    expect(r.steps.slice(0, 4)).toEqual([
      "files.modified",
      "files.inProgress.tail",
      "tasks.done",
      "decisions",
    ]);
    expect(r.card.files.inProgress).toHaveLength(3);
    expect(r.card.files.modified).toEqual(["+18 more"]); // 21 changed, 3 named
    expect(r.steps.indexOf("decisions")).toBeLessThan(r.steps.indexOf("summary"));
    expect(r.steps.indexOf("summary")).toBeLessThan(r.steps.indexOf("notes"));

    // Only as much as needed: a card a little over budget keeps its decisions
    // and drops a finished task (review, Nov 2026: decisions are the "why").
    const slightly: AgentCard = {
      ...base(),
      notes: card.notes.slice(0, 1),
      decisions: card.decisions,
      tasks: card.tasks,
    };
    const s = budgetCard(slightly, { target: serializedCardBytes(slightly) - 20 });
    expect(s.steps).toEqual(["tasks.done"]);
    expect(s.card.decisions).toHaveLength(3);
    expect(s.card.notes).toHaveLength(1);
  });

  it("keeps a posted note over finished tasks (Week-3 run: claim + note went over target)", () => {
    const tasks = Array.from({ length: 8 }, (_, i) => ({
      text: `Step ${i} of the end-to-end test plan`,
      state: i < 5 ? ("done" as const) : ("pending" as const),
    }));
    const card: AgentCard = {
      ...base(),
      summary: "5/9 tasks done (8 listed).",
      tasks,
      claims: [{ glob: "docs/**", since: at, until: "2026-11-11T11:00:00Z" }],
      notes: [{ to: "*", text: "Week-3 test note, please ignore", at }],
    };
    const r = budgetCard(card, { target: serializedCardBytes(card) - 40 });
    expect(r.steps).toEqual(["tasks.done"]);
    expect(r.card.notes).toEqual(card.notes);
  });

  it("cuts the intent back to its first sentence before anything else", () => {
    const card: AgentCard = {
      ...base(),
      intent: `Add refresh-token rotation. ${long(120, "y")}.`,
      tasks: [{ text: long(70, "d"), state: "done" }],
      files: { modified: ["a.ts", "b.ts", "c.ts", "d.ts"], inProgress: [] },
      notes: [{ to: "*", text: "a note", at }],
    };
    const r = budgetCard(card, { target: serializedCardBytes(card) - 20 });
    expect(r.steps).toEqual(["intent.extra"]);
    expect(r.card).toEqual({ ...card, intent: "Add refresh-token rotation." });
  });

  it("drops the oldest note first", () => {
    const notes = [1, 2, 3].map((i) => ({ to: "*" as const, text: `note ${i} ${long(100)}`, at }));
    const card: AgentCard = { ...base(), summary: "", notes };
    const r = budgetCard(card, { target: serializedCardBytes(card) - 50 });
    expect(r.steps).toEqual(["notes"]);
    expect(r.card.notes.map((n) => n.text.slice(0, 6))).toEqual(["note 2", "note 3"]);
  });

  it("appends a '+N more' marker when it truncates files.modified", () => {
    const files = Array.from(
      { length: 15 },
      (_, i) => `packages/feature-${i}/src/component-${i}.tsx`,
    );
    const r = budgetCard({ ...base(), files: { modified: files, inProgress: [] } }, TIGHT);
    const m = r.card.files.modified;
    const marker = m[m.length - 1] ?? "";
    expect(marker).toMatch(/^\+\d+ more$/);
    expect(m.length - 1 + Number(marker.match(/\d+/)?.[0])).toBe(15);
    expect(m[0]).toBe(files[0]); // most recent kept
  });

  it("keeps the 3 most recent files before dropping tasks; the rest go only as a last resort", () => {
    const files = Array.from(
      { length: 15 },
      (_, i) => `packages/feature-${i}/src/component-${i}.tsx`,
    );
    const tasks = Array.from({ length: 8 }, (_, i) => ({
      text: `${long(70)}${i}`,
      state: "pending" as const,
    }));
    const r = budgetCard({ ...base(), tasks, files: { modified: files, inProgress: [] } }, TIGHT);
    expect(r.card.files.modified).toEqual([...files.slice(0, 3), "+12 more"]);
    expect(r.steps).toEqual(["files.modified", "summary", "tasks"]);
  });

  it("drops done tasks before pending ones, then shortens the summary", () => {
    const card: AgentCard = {
      ...base(),
      summary: long(400, "s"),
      tasks: [
        ...Array.from({ length: 4 }, () => ({ text: long(80, "d"), state: "done" as const })),
        ...Array.from({ length: 4 }, () => ({ text: long(80, "p"), state: "pending" as const })),
      ],
    };
    const r = budgetCard(card, TIGHT);
    expect(r.steps[0]).toBe("tasks.done");
    expect(r.card.tasks.every((t) => t.state === "pending")).toBe(true);
    expect(r.card.tasks).toHaveLength(4);
  });

  // The shape of a real finished card (auto-20261225-232636: 28 files, a
  // six-step plan). At 1,024 bytes it kept 3 names and one sentence of intent.
  it("holds a six-step plan, 14 file names and a two-sentence intent", () => {
    const card: AgentCard = {
      ...base(),
      intent: `Make the board workflow configurable. ${long(140, "i")}.`,
      files: {
        modified: [
          ...Array.from({ length: 14 }, (_, i) => `client/src/components/File${i}.tsx`),
          "+14 more",
        ],
        inProgress: [],
      },
      tasks: Array.from({ length: 6 }, () => ({ text: long(40, "p"), state: "pending" as const })),
    };
    const r = budgetCard(card);
    expect(r.steps).toEqual([]);
    expect(r.card).toBe(card);
    expect(budgetCard(card, TIGHT).card.files.modified.length).toBeLessThan(8);
  });

  // A working agent's card from a real run (auto-20261226-022218: 27 files, a
  // six-step plan) named 14 files in both lists, and lost half its intent.
  it("holds the full intent and 14 file names of a working agent", () => {
    const names = Array.from({ length: 14 }, (_, i) => `client/src/components/File${i}.tsx`);
    const card: AgentCard = {
      ...base(),
      intent: `Make the board workflow configurable. ${long(140, "i")}.`,
      files: { modified: [...names.slice(12), "+13 more"], inProgress: names.slice(0, 12) },
      tasks: Array.from({ length: 6 }, () => ({ text: long(40, "p"), state: "pending" as const })),
    };
    expect(budgetCard(card).card).toBe(card);
    const twice = { ...card, files: { ...card.files, modified: [...names, "+13 more"] } };
    expect(budgetCard(twice).steps).toContain("intent.extra");
  });

  it("never loses count of a changed file while trimming (property test)", () => {
    const count = ({ files }: AgentCard) => {
      const more = /^\+(\d+) more$/.exec(files.modified.at(-1) ?? "");
      return files.modified.length + files.inProgress.length + (more ? Number(more[1]) - 1 : 0);
    };
    fc.assert(
      fc.property(cardArb, fc.integer({ min: 700, max: 1536 }), (card, target) => {
        const r = budgetCard(card, { target, max: 1e6 });
        if (!r.steps.includes("files.modified.marker")) expect(count(r.card)).toBe(count(card));
      }),
      { numRuns: 300 },
    );
  });

  it("throws (fail closed) when even the minimal card exceeds the hard cap", () => {
    expect(() => budgetCard(base(), { target: 10, max: 20 })).toThrow(BudgetError);
  });

  it("always produces a card ≤ MAX_CARD_BYTES (property test)", () => {
    fc.assert(
      fc.property(cardArb, (card) => {
        expect(AgentCard.safeParse(card).success).toBe(true);
        const r = budgetCard(card);
        expect(r.bytes).toBe(serializedCardBytes(r.card));
        expect(r.bytes).toBeLessThanOrEqual(MAX_CARD_BYTES);
        expect(r.bytes).toBeLessThanOrEqual(TARGET_CARD_BYTES);
        expect(AgentCard.safeParse(r.card).success).toBe(true);
        if (serializedCardBytes(card) <= TARGET_CARD_BYTES) expect(r.card).toBe(card);
      }),
      { numRuns: 300 },
    );
  });
});

describe("distill: git.landed", () => {
  const out = (branch: string, redact = {}) => {
    const r = distillEvents(
      [
        {
          kind: "session_meta",
          sessionId: "c0ffee00-0000-4000-8000-000000000000",
          cwd: "/r",
          gitBranch: branch,
          ts: "2026-11-11T10:00:00Z",
        },
      ],
      {
        login: "dev",
        head: "abc1234",
        now: new Date("2026-11-11T10:01:00Z"),
        redact,
        landed: { branch, head: "0123456789ab", at: "2026-11-11T10:00:30.000Z" },
      },
    );
    if (!r.ok) throw new Error(r.reason);
    return r;
  };

  it("redacts a secret-looking branch name the same way in both fields", () => {
    const r = out("feat/AKIAIOSFODNN7EXAMPLE");
    expect(r.json).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(r.card.git.landed?.branch).toBe(r.card.git.branch);
    expect(r.card.git.landed?.head).toBe("0123456789ab");
  });

  it("is dropped whole, after everything but the branch cut, when the card can't fit", () => {
    const card = out("feat/a-rather-long-branch-name-for-this").card;
    const r = budgetCard(card, { target: 50 });
    expect(r.steps.slice(-2)).toEqual(["git.landed", "git.branch"]);
    expect(r.card.git).not.toHaveProperty("landed");
  });
});

describe("distill: git.landedBefore", () => {
  const push = (branch: string, head = "0123456789ab") => ({
    branch,
    head,
    at: "2026-11-11T10:00:30.000Z",
  });
  const out = (landedBefore: ReturnType<typeof push>[], landed = push("main")) => {
    const r = distillEvents(
      [{ kind: "session_meta", sessionId: "c0ffee00-0000-4000-8000-000000000000", ts: at }],
      {
        login: "dev",
        head: "abc1234",
        now: new Date("2026-11-11T10:01:00Z"),
        redact: {},
        landed,
        landedBefore,
      },
    );
    if (!r.ok) throw new Error(r.reason);
    return r;
  };

  it("is redacted and cut like landed", () => {
    const r = out([push("feat/AKIAIOSFODNN7EXAMPLE"), push("x".repeat(150)), push("third")]);
    expect(r.json).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(r.card.git.landedBefore).toHaveLength(2);
    expect(r.card.git.landedBefore?.[1]?.branch.length).toBeLessThanOrEqual(100);
    expect(out([]).card.git).not.toHaveProperty("landedBefore");
  });

  // Many files: over the tight target, so something has to go.
  const full = (): AgentCard => ({
    ...base(),
    git: { branch: "main", head: "abc1234", landed: push("main") },
    files: {
      modified: Array.from({ length: 15 }, (_, i) => `packages/core/src/m${i}/file-${i}.ts`),
      inProgress: [],
    },
    tasks: [{ text: long(70, "p"), state: "pending" }],
    decisions: [long(100, "d")],
  });
  const earlier = [push(long(100, "a")), push(long(100, "b"))];
  const withEarlier = (c: AgentCard): AgentCard => ({
    ...c,
    git: { ...c.git, landedBefore: earlier },
  });

  it("outlasts the plan, goes oldest first, and before claims and landed", () => {
    const { steps } = budgetCard(withEarlier(full()), { target: 300 });
    expect(steps.indexOf("git.landedBefore")).toBeGreaterThan(steps.indexOf("tasks"));
    expect(steps.indexOf("git.landedBefore")).toBeLessThan(steps.indexOf("git.landed"));
    const bare: AgentCard = { ...full(), files: { modified: [], inProgress: [] } };
    const two = withEarlier({ ...bare, tasks: [], decisions: [], summary: "", notes: [] });
    const one = budgetCard(two, { target: serializedCardBytes(two) - 10 });
    expect(one.card.git.landedBefore).toEqual(earlier.slice(0, 1));
  });

  // Seen live (auto-20261225-233703): `git push origin staging && git push -u
  // origin feature/reports` on a full card published only the feature branch.
  it("keeps the staging push on a full card with a six-step plan", () => {
    const card: AgentCard = {
      ...full(),
      git: {
        branch: "staging",
        head: "1d84cf0",
        landed: push("feature/reports", "4bbad667cd10"),
        landedBefore: [push("staging", "1d84cf0aaaaa")],
      },
      tasks: Array.from({ length: 6 }, () => ({ text: long(45, "p"), state: "pending" as const })),
      decisions: [],
    };
    const r = budgetCard(card, TIGHT);
    expect(r.bytes).toBeLessThanOrEqual(TIGHT.target);
    expect(r.card.git.landedBefore).toEqual(card.git.landedBefore);
    expect(r.card.tasks.length).toBeGreaterThanOrEqual(4);
  });

  it("never pushes a full card over the target", () => {
    expect(budgetCard(full(), TIGHT).bytes).toBeGreaterThan(TIGHT.target - 100);
    const r = budgetCard(withEarlier(full()), TIGHT);
    expect(r.bytes).toBeLessThanOrEqual(TIGHT.target);
    expect(r.card.git.landed).toEqual(push("main"));
    expect(AgentCard.safeParse(r.card).success).toBe(true);
  });
});

describe("distill pipeline", () => {
  const fixture = (name: string) =>
    readFileSync(new URL(`../../../../fixtures/transcripts/${name}`, import.meta.url), "utf8")
      .split("\n")
      .filter(Boolean);
  const opts = { login: "dev", head: "abc1234", now: new Date("2026-11-11T10:07:30Z") };

  it("turns a transcript into a valid, redacted card within the target", () => {
    const { events } = parseTranscriptLines(fixture("synthetic-cli.jsonl"));
    const out = distillEvents(events, opts);
    if (!out.ok) throw new Error(out.reason);
    expect(out.bytes).toBeLessThanOrEqual(TARGET_CARD_BYTES);
    expect(out.json).toBe(JSON.stringify(out.card));
    expect(out.card.intent).toBe(
      "Add refresh-token rotation to the auth middleware. Keep the public API stable.",
    );
  });

  it("never cuts a redaction tag in half at a length cap (the gate would block the card)", () => {
    const head =
      "Wire the staging deploy so the service reads its configuration from the vault and stops " +
      "using the hardcoded values that were checked in last week, and also set the password: ";
    const out = distillEvents(
      [
        {
          kind: "session_meta",
          sessionId: "c0ffee00-0000-4000-8000-000000000000",
          cwd: "/r",
          ts: at,
        },
        {
          kind: "user_prompt",
          text: `${head}hunter2hunter2hunter2 for the admin user right away`,
          sidechain: false,
          ts: at,
        },
      ],
      { ...opts, now: new Date("2026-11-11T10:01:00Z") },
    );
    if (!out.ok) throw new Error(out.reason);
    expect(out.card.intent).toBe(`${head.trimEnd()}…`);
  });

  it("redacts secrets in prompts and counts them in meta.redactions", () => {
    const events = [
      {
        kind: "session_meta",
        sessionId: "c0ffee00-0000-4000-8000-000000000000",
        cwd: "/r",
        ts: at,
      },
      {
        kind: "user_prompt",
        text: "Deploy with AKIAIOSFODNN7EXAMPLE and email ops@example.com when done.",
        sidechain: false,
        ts: at,
      },
      { kind: "file_edit", path: "/r/.env.local", tool: "Edit", ts: at },
      { kind: "file_edit", path: "/r/src/deploy.ts", tool: "Edit", ts: at },
    ] as const;
    const out = distillEvents(events, { ...opts, now: new Date("2026-11-11T10:01:00Z") });
    if (!out.ok) throw new Error(out.reason);
    expect(out.card.intent).toBe(
      "Deploy with [REDACTED:aws_access_key] and email [REDACTED:email] when done.",
    );
    expect(out.card.meta.redactions).toBe(2);
    expect(out.card.files.inProgress).toEqual(["src/deploy.ts"]);
  });

  it("never-sync files don't inflate the '+N more' marker", () => {
    const edits = Array.from({ length: 20 }, (_, i) => ({
      kind: "file_edit" as const,
      path: i % 4 === 0 ? `/r/cfg${i}/.env` : `/r/src/f${i}.ts`,
      tool: "Edit",
      ts: at,
    }));
    const out = distillEvents(
      [
        {
          kind: "session_meta",
          sessionId: "c0ffee00-0000-4000-8000-000000000000",
          cwd: "/r",
          ts: at,
        },
        ...edits,
      ],
      { ...opts, now: new Date("2026-11-11T10:01:00Z") },
    );
    if (!out.ok) throw new Error(out.reason);
    const m = [...out.card.files.inProgress, ...out.card.files.modified];
    const shown = m.filter((p) => !p.startsWith("+")).length;
    const hidden = Number(m.at(-1)?.match(/^\+(\d+) more$/)?.[1] ?? 0);
    expect(shown + hidden).toBe(15); // 20 edits minus 5 .env files
    expect(m.some((p) => p.includes(".env"))).toBe(false);
  });

  it("fails closed when the redactor throws", () => {
    const { events } = parseTranscriptLines(fixture("synthetic-cli.jsonl"));
    const out = distillEvents(events, { ...opts, redact: { extraPatterns: ["(bad"] } });
    expect(out).toEqual({ ok: false, reason: "distillation failed (RedactionError)" });
  });

  it("fails closed when the card fails schema validation", () => {
    const { events } = parseTranscriptLines(fixture("synthetic-cli.jsonl"));
    const out = distillEvents(events, { ...opts, login: "not a valid login!" });
    expect(out.ok).toBe(false);
  });
});

// --- arbitrary schema-valid cards ---------------------------------------------

const str = (max: number, min = 0) =>
  fc
    .string({ minLength: min, maxLength: max, unit: "grapheme" })
    .map((s) => s.slice(0, max))
    .filter((s) => s.length >= min);
const login = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/);
const iso = fc
  .date({ min: new Date("2020-01-01"), max: new Date("2030-01-01"), noInvalidDate: true })
  .map((d) => d.toISOString());
const cardArb: fc.Arbitrary<AgentCard> = fc
  .record({
    login,
    sid: fc.stringMatching(/^[0-9a-f]{8}$/),
    seq: fc.nat(),
    updatedAt: iso,
    status: fc.constantFrom("active", "waiting_on_user", "idle", "ended"),
    branch: str(100, 1),
    head: fc.stringMatching(/^[0-9a-f]{7,40}$/),
    intent: str(200),
    summary: str(400),
    tasks: fc.array(
      fc.record({ text: str(80, 1), state: fc.constantFrom("pending", "in_progress", "done") }),
      { maxLength: 8 },
    ),
    modified: fc.array(str(200, 1), { maxLength: 15 }),
    inProgress: fc.array(str(200, 1), { maxLength: 15 }),
    claims: fc.array(
      fc.record({
        glob: str(200, 1),
        since: fc.integer({ min: 0, max: 1e9 }),
        dur: fc.integer({ min: 1000, max: 1e8 }),
      }),
      { maxLength: 5 },
    ),
    decisions: fc.array(str(120, 1), { maxLength: 3 }),
    blockers: fc.array(str(120, 1), { maxLength: 3 }),
    notes: fc.array(
      fc.record({ to: fc.oneof(fc.constant("*"), login), text: str(200, 1), at: iso }),
      { maxLength: 3 },
    ),
    redactions: fc.nat(),
    landed: fc.option(str(100, 1)),
    landedBefore: fc.array(str(100, 1), { maxLength: 2 }),
  })
  .map((r) => ({
    v: 1 as const,
    agentId: `${r.login}--${r.sid}`,
    owner: { login: r.login },
    tool: "claude-code" as const,
    seq: r.seq,
    updatedAt: r.updatedAt,
    status: r.status,
    git: {
      branch: r.branch,
      head: r.head,
      ...(r.landed === null ? {} : { landed: { branch: r.landed, head: r.head, at: r.updatedAt } }),
      ...(r.landed === null || !r.landedBefore.length
        ? {}
        : {
            landedBefore: r.landedBefore.map((branch) => ({
              branch,
              head: r.head,
              at: r.updatedAt,
            })),
          }),
    },
    intent: r.intent,
    summary: r.summary,
    tasks: r.tasks,
    files: { modified: r.modified, inProgress: r.inProgress },
    claims: r.claims.map((c) => {
      const since = Date.parse("2026-01-01T00:00:00Z") + c.since;
      return {
        glob: c.glob,
        since: new Date(since).toISOString(),
        until: new Date(since + c.dur).toISOString(),
      };
    }),
    decisions: r.decisions,
    blockers: r.blockers,
    notes: r.notes,
    meta: { distillTier: 1 as const, redactions: r.redactions, engine: "0.1.0" },
  }));
