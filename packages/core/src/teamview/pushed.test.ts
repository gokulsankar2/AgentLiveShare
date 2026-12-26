import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { postToolUseContext, preToolUseContext, promptSubmitContext } from "../hooks/hooks.js";
import type { AgentCard } from "../schema.js";
import {
  checkConflicts,
  handoffContext,
  teammateStatus,
  teamStatus,
  UNTRUSTED_PREFACE,
} from "./tools.js";
import { loadView } from "./view.js";

// docs/ARCHITECTURE.md §2.5, "Finished and pushed".

const T0 = Date.parse("2026-12-20T10:00:00Z");
const SELF_SID = "aaaaaaaa-1111-4111-8111-111111111111";
const ME = "me--aaaaaaaa";
const BOB = "bob--0badc0de";
const CAROL = "carol--0ca401ed";
const FILE = "src/billing/invoice.ts";
const LEFTOVER = "Merge into staging and push";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "als-pushed-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const landed = {
  branch: "staging-secret-name",
  head: "1111111aaaaa",
  at: new Date(T0 - 30_000).toISOString(),
};

function card(
  agentId: string,
  { push = false, ...extra }: Partial<AgentCard> & { push?: boolean } = {},
): AgentCard {
  return {
    v: 1,
    agentId,
    owner: { login: agentId.split("--")[0] as string },
    tool: "claude-code",
    seq: 2,
    updatedAt: new Date(T0 - 20_000).toISOString(),
    status: "waiting_on_user",
    git: {
      branch: "feat/billing",
      head: push ? "1111111" : "abc1234",
      ...(push ? { landed } : {}),
    },
    intent: "Change the invoice totals",
    summary: "",
    tasks: [
      { text: "Change the totals", state: "done" },
      { text: LEFTOVER, state: "pending" },
    ],
    files: { modified: [FILE], inProgress: [] },
    claims: [],
    decisions: [],
    blockers: [],
    notes: [],
    meta: { distillTier: 1, redactions: 0, engine: "0.1.0" },
    ...extra,
  };
}

async function view(...cards: AgentCard[]) {
  await writeFile(
    join(root, "view.json"),
    JSON.stringify({
      v: 1,
      fetchedAt: new Date(T0 - 2_000).toISOString(),
      serverOffsetMs: 0,
      pollIntervalMs: 10_000,
      ownAgentIds: [ME],
      agents: Object.fromEntries(cards.map((c) => [c.agentId, { card: c }])),
    }),
  );
  return {
    view: await loadView(join(root, "view.json"), T0),
    self: ME,
    now: T0,
    repoRoot: root,
  };
}

const data = (text: string) =>
  JSON.parse(/```teammate_data\n([\s\S]*?)\n```/.exec(text)?.[1] ?? "null");
const outside = (text: string) => text.replace(/(`{3,})teammate_data\n[\s\S]*?\n\1/g, "");

describe("finished and pushed: leftover tasks aren't next", () => {
  for (const status of ["waiting_on_user", "idle", "ended"] as const) {
    it(`lists them as open in the plan (${status})`, async () => {
      const ctx = await view(card(BOB, { push: true, status }));
      const [row] = data(teamStatus(ctx).text);
      expect(row.tasks).toEqual({ done: 1, listed: 2, openInPlan: [LEFTOVER] });

      const brief = handoffContext(ctx, BOB).text;
      expect(data(brief).nextTasks).toBeUndefined();
      expect(data(brief).openInPlan).toEqual([LEFTOVER]);
      expect(outside(brief)).toContain(
        "Its plan still lists open tasks (openInPlan below). It finished and pushed without updating them, so some may be done already: check its branch before you start one.",
      );
      expect(outside(brief)).not.toContain(LEFTOVER);

      const [full] = data(teammateStatus(ctx, { agentId: BOB }).text);
      expect(full.tasks).toEqual([{ text: "Change the totals", state: "done" }]);
      expect(full.openInPlan).toEqual([LEFTOVER]);
    });
  }

  it("leaves a finished card with no push, and a working one that pushed, as they were", async () => {
    for (const c of [card(BOB), card(BOB, { push: true, status: "active" })]) {
      const ctx = await view(c);
      expect(data(teamStatus(ctx).text)[0].tasks).toEqual({
        done: 1,
        listed: 2,
        next: [LEFTOVER],
      });
      const brief = handoffContext(ctx, BOB).text;
      expect(data(brief).nextTasks).toEqual([{ text: LEFTOVER, state: "pending" }]);
      expect(brief).not.toContain("openInPlan");
      expect(data(teammateStatus(ctx, { agentId: BOB }).text)[0].tasks).toEqual(c.tasks);
    }
  });

  it("adds no line to the brief when nothing is left", async () => {
    const ctx = await view(card(BOB, { push: true, tasks: [] }));
    expect(handoffContext(ctx, BOB).text).not.toContain("openInPlan");
  });
});

const input = (event: string) => ({ session_id: SELF_SID, hook_event_name: event, cwd: root });
const edit = () => ({ ...input("PreToolUse"), tool_input: { file_path: join(root, FILE) } });
const headsUp = () => preToolUseContext({ stateDir: root, input: edit(), repoRoot: root, now: T0 });
const OLD = "may be on another branch or not pushed yet";

describe("finished and pushed: say where the work landed", () => {
  it("says it was pushed when every finished agent pushed", async () => {
    const ctx = await view(card(BOB, { push: true }), card(CAROL, { push: true }));
    const texts = [
      teamStatus(ctx).text,
      checkConflicts(ctx, [FILE]).text,
      (await headsUp()) ?? "",
      (await promptSubmitContext({ stateDir: root, input: input("UserPromptSubmit"), now: T0 })) ??
        "",
    ];
    for (const t of texts) {
      expect(t.startsWith(UNTRUSTED_PREFACE)).toBe(false);
      expect(outside(t)).toContain("pushed");
      expect(outside(t)).toContain("a fetch gets");
      expect(outside(t)).not.toContain(OLD);
      expect(outside(t)).not.toContain(landed.branch);
    }
  });

  it("keeps today's text when only some pushed", async () => {
    const ctx = await view(card(BOB, { push: true }), card(CAROL));
    const texts = [
      teamStatus(ctx).text,
      checkConflicts(ctx, [FILE]).text,
      (await headsUp()) ?? "",
      (await postToolUseContext({ stateDir: root, input: input("PostToolUse"), now: T0 })) ?? "",
    ];
    for (const t of texts) {
      expect(outside(t)).toContain(OLD);
      expect(outside(t)).not.toContain("a fetch gets");
    }
  });

  it("keeps today's text when the agent made another commit after its push", async () => {
    const later = card(BOB, { git: { branch: "feat/billing", head: "abc1234", landed } });
    const ctx = await view(later);
    const texts = [
      teamStatus(ctx).text,
      checkConflicts(ctx, [FILE]).text,
      (await headsUp()) ?? "",
      (await promptSubmitContext({ stateDir: root, input: input("UserPromptSubmit"), now: T0 })) ??
        "",
    ];
    for (const t of texts) {
      expect(outside(t)).toContain(OLD);
      expect(outside(t)).not.toContain("a fetch gets");
    }
  });

  it("counts an earlier push of the commit it finished on", async () => {
    const at = landed.at;
    const git = {
      branch: "feat/billing",
      head: "abc1234",
      landed: { branch: "feat/other", head: "9999999aaaaa", at },
      landedBefore: [{ branch: "staging-secret-name", head: "abc1234aaaaa", at }],
    };
    const ctx = await view(card(BOB, { git }));
    for (const t of [teamStatus(ctx).text, checkConflicts(ctx, [FILE]).text]) {
      expect(outside(t)).toContain("a fetch gets");
      expect(outside(t)).not.toContain(OLD);
    }
    for (const t of [teamStatus(ctx).text, handoffContext(ctx, BOB).text]) {
      expect(t.slice(t.indexOf(UNTRUSTED_PREFACE))).toContain('"landedBefore"');
      expect(t.slice(0, t.indexOf(UNTRUSTED_PREFACE))).not.toContain("staging-secret-name");
    }
  });

  it("counts a finished claimant that doesn't list the file", async () => {
    const claim = {
      glob: "src/**",
      since: new Date(T0 - 60_000).toISOString(),
      until: new Date(T0 + 3600_000).toISOString(),
    };
    const ctx = await view(
      card(BOB, { push: true }),
      card(CAROL, { files: { modified: [], inProgress: [] }, claims: [claim] }),
    );
    expect(checkConflicts(ctx, [FILE]).text).toContain(OLD);
  });
});

describe("a working agent's files", () => {
  const row = async (files: AgentCard["files"], over: Partial<AgentCard> = {}) => {
    const ctx = await view(card(BOB, { status: "active", files, ...over }));
    return data(teamStatus(ctx).text)[0];
  };

  // Seen live: a teammate's card listed 3 files and "+7 more", none edited in
  // the last few minutes, and the reader was told of no files at all.
  it("lists those it changed earlier, and counts the rest", async () => {
    const r = await row({ modified: ["a.ts", "b.ts", "+7 more"], inProgress: [] });
    expect(r.inProgress).toEqual([]);
    expect(r.modifiedEarlier).toEqual(["a.ts", "b.ts"]);
    expect(r.filesNotListed).toBe(7);
  });

  // Since Dec 2026 a card names a file in one list only, and the marker counts
  // files named in neither.
  it("takes the count as it is when no file is in both lists", async () => {
    const r = await row({ modified: ["b.ts", "+3 more"], inProgress: ["a.ts", "c.ts"] });
    expect(r.inProgress).toEqual(["a.ts", "c.ts"]);
    expect(r.modifiedEarlier).toEqual(["b.ts"]);
    expect(r.filesNotListed).toBe(3);
  });

  it("reads an older card, where the files in progress are in both lists", async () => {
    const r = await row({ modified: ["a.ts", "b.ts", "+3 more"], inProgress: ["a.ts", "c.ts"] });
    expect(r.modifiedEarlier).toEqual(["b.ts"]);
    expect(r.filesNotListed).toBe(2); // 5 changed, 3 named
  });

  it("adds nothing when every file is in progress", async () => {
    const r = await row({ modified: [], inProgress: ["a.ts"] });
    expect(r).not.toHaveProperty("modifiedEarlier");
    expect(r).not.toHaveProperty("filesNotListed");
  });

  // An agent that stopped updating mid-task isn't editing any more, but the
  // files it had in progress are still files it changed.
  it("keeps the files in progress of an agent that went silent", async () => {
    const files = { modified: ["b.ts", "+3 more"], inProgress: ["a.ts"] };
    const old = { updatedAt: new Date(T0 - 30 * 60_000).toISOString() };
    const r = await row(files, old);
    expect(r.phase).toBe("unresponsive");
    expect(r.modified).toEqual(["a.ts", "b.ts"]);
    expect(r.filesNotListed).toBe(3);
    const ctx = await view(card(BOB, { status: "active", files, ...old }));
    const brief = data(handoffContext(ctx, BOB).text);
    expect(brief.files).toEqual({ modified: ["a.ts", "b.ts"], notListed: 3, inProgress: [] });
  });
});
