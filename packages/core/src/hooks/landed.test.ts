import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GitRunner } from "../daemon/checkout.js";
import type { AgentCard } from "../schema.js";
import { handoffContext, UNTRUSTED_PREFACE } from "../teamview/tools.js";
import { loadView } from "../teamview/view.js";
import { postToolUseContext, promptSubmitContext, sessionStartContext } from "./hooks.js";

// docs/ARCHITECTURE.md §2.5, "Mid-task updates": telling of a teammate's push.

const T0 = Date.parse("2026-12-20T10:00:00Z");
const SELF_SID = "aaaaaaaa-1111-4111-8111-111111111111";
const ME = "me--aaaaaaaa";
const BOB = "bob--0badc0de";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "als-landed-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const landed = (head = "1111111aaaaa", branch = "main") => ({
  branch,
  head,
  at: new Date(T0 - 30_000).toISOString(),
});

const card = (
  agentId: string,
  push?: ReturnType<typeof landed>,
  extra: Partial<AgentCard> = {},
): AgentCard => ({
  v: 1,
  agentId,
  owner: { login: agentId.split("--")[0] as string },
  tool: "claude-code",
  seq: 1,
  updatedAt: new Date(T0 - 20_000).toISOString(),
  status: "active",
  git: { branch: "feat/billing", head: "abc1234", ...(push ? { landed: push } : {}) },
  intent: "Change the invoice totals",
  summary: "",
  tasks: [],
  files: { modified: ["src/billing/invoice.ts"], inProgress: [] },
  claims: [],
  decisions: [],
  blockers: [],
  notes: [],
  meta: { distillTier: 1, redactions: 0, engine: "0.1.0" },
  ...extra,
});
const done = { status: "waiting_on_user" as const, seq: 2 };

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
}

/** A clone that has origin/main, and whose origin branches contain `contains`. */
function fakeGit(opts: { branches?: string[]; contains?: string[] } = {}) {
  const calls: string[][] = [];
  const git: GitRunner = async (args) => {
    calls.push(args);
    if (args[0] === "for-each-ref") {
      const ref = args.at(-1) as string;
      const has = (opts.branches ?? ["main"]).some((b) => ref === `refs/remotes/origin/${b}`);
      return has ? ref : "";
    }
    return opts.contains?.includes(args[2] as string) ? "" : undefined;
  };
  return { git, calls };
}

const input = (event: string) => ({ session_id: SELF_SID, hook_event_name: event, cwd: root });
const post = (git: GitRunner, now = T0, gitTimeoutMs?: number) =>
  postToolUseContext({
    stateDir: root,
    input: input("PostToolUse"),
    now,
    git,
    ...(gitTimeoutMs ? { gitTimeoutMs } : {}),
  });
const prompt = (git: GitRunner, now = T0) =>
  promptSubmitContext({ stateDir: root, input: input("UserPromptSubmit"), now, git });
const start = () => sessionStartContext({ stateDir: root, input: input("SessionStart"), now: T0 });
const cursor = async () =>
  JSON.parse(await readFile(join(root, "hook-cursors", "aaaaaaaa.json"), "utf8"));
const LATER = 100_000;

describe("hooks: a teammate's push (git.landed)", () => {
  it("is told mid-task once, with the branch only inside the framed block", async () => {
    await view(card(BOB));
    await start();
    await view(card(BOB, landed("1111111aaaaa", "release/next")));
    const { git } = fakeGit({ branches: ["release/next"] });
    const ctx = (await post(git)) as string;
    expect(ctx).toContain(`- bob's agent (${BOB}) pushed a change to a branch`);
    expect(ctx).toContain("fetch and look at it before you merge or push");
    expect(ctx).toContain(UNTRUSTED_PREFACE);
    expect(ctx.slice(0, ctx.indexOf(UNTRUSTED_PREFACE))).not.toContain("release/next");
    expect(ctx.slice(ctx.indexOf(UNTRUSTED_PREFACE))).toContain("release/next");
    expect(await prompt(git, T0 + 1)).toBeUndefined();
    expect(await post(git, T0 + LATER)).toBeUndefined();
  });

  it("is told once when the prompt hook sees it first, and again for a new head", async () => {
    await view(card(BOB));
    await start();
    await view(card(BOB, landed()));
    const { git } = fakeGit();
    expect(await prompt(git)).toContain("pushed a change");
    expect(await post(git, T0 + LATER)).toBeUndefined();
    await view(card(BOB, landed("2222222bbbbb")));
    expect(await post(git, T0 + 2 * LATER)).toContain("pushed a change");
  });

  it("stays quiet about a branch this clone doesn't have, until it does", async () => {
    await view(card(BOB));
    await start();
    await view(card(BOB, landed("1111111aaaaa", "feat/private")));
    expect(await prompt(fakeGit().git)).toBeUndefined();
    expect((await cursor()).seen[BOB].landed).toBeUndefined();
    expect(await prompt(fakeGit({ branches: ["feat/private"] }).git, T0 + 1)).toContain("pushed");
  });

  it("stays quiet about a head already fetched, and marks it told", async () => {
    await view(card(BOB));
    await start();
    await view(card(BOB, landed()));
    expect(await prompt(fakeGit({ contains: ["1111111aaaaa"] }).git)).toBeUndefined();
    expect((await cursor()).seen[BOB].landed).toBe("1111111aaaaa");
    const after = fakeGit();
    expect(await prompt(after.git, T0 + 1)).toBeUndefined();
    expect(after.calls).toEqual([]);
  });

  it("treats a push SessionStart showed as known", async () => {
    await view(card(BOB, landed()));
    expect(await start()).toContain('"landed"');
    expect(await prompt(fakeGit().git)).toBeUndefined();
  });

  it("tells of a push whose teammate SessionStart didn't show", async () => {
    const old = new Date(T0 - 3 * 60 * 60_000).toISOString();
    await view(card(BOB, landed(), { ...done, updatedAt: old }));
    expect(await start()).toBeUndefined();
    expect(await prompt(fakeGit().git)).toContain("pushed a change");
  });

  it("doesn't call an hours-old push news, unless the agent was last seen working", async () => {
    const hoursAgo = new Date(T0 - 3 * 60 * 60_000).toISOString();
    const old = { ...landed(), at: hoursAgo };
    await view(card(BOB, old, { ...done, updatedAt: hoursAgo }));
    expect(await start()).toBeUndefined();
    expect(await prompt(fakeGit().git)).toBeUndefined();

    await view(card(BOB)); // seen working, then the reader slept through the push
    await prompt(fakeGit().git, T0 + 1);
    await view(card(BOB, old, { ...done, updatedAt: hoursAgo }));
    expect(await prompt(fakeGit().git, T0 + 2)).toContain("pushed a change");
  });

  it("reports push and finish together once; a later finish after a told push is short", async () => {
    await view(card(BOB));
    await start();
    await view(card(BOB, landed(), done));
    const both = (await post(fakeGit().git)) as string;
    expect(both).toContain(
      "pushed a change to a branch this repository shares and finished its work",
    );
    expect(both.match(/- bob's agent/g)).toHaveLength(1);

    await view(card(BOB, landed("2222222bbbbb"), { seq: 3 }));
    expect(await post(fakeGit().git, T0 + LATER)).toContain("pushed a change");
    await view(card(BOB, landed("2222222bbbbb"), { ...done, seq: 4 }));
    const later = (await post(fakeGit().git, T0 + 2 * LATER)) as string;
    expect(later).toContain("finished its work");
    expect(later).toContain("already told about the push");
    expect(later).not.toContain('"intent"');
  });

  it("parses a cursor written before the field existed", async () => {
    await view(card(BOB));
    await start();
    await writeFile(
      join(root, "hook-cursors", "aaaaaaaa.json"),
      JSON.stringify({ v: 1, seen: { [BOB]: { phase: "working", seq: 1 } } }),
    );
    await view(card(BOB, landed()));
    expect(await prompt(fakeGit().git)).toContain("pushed a change");
  });

  it("never gives git a branch that isn't a plain name", async () => {
    const bad = ["--upload-pack=x", "../x", "-x", "a\nb", "a\u0007b", "x*", "HEAD", "agent-sync"];
    await view(...bad.map((b, i) => card(`bob--0000000${i}`, landed("1111111aaaaa", b))));
    const { git, calls } = fakeGit();
    expect((await prompt(git)) ?? "").not.toContain("pushed a change");
    expect(calls).toEqual([]);
  });

  it("reports rather than hides when git fails, throws or hangs", async () => {
    const failing: GitRunner[] = [
      async () => undefined,
      async () => {
        throw new Error("git");
      },
      () => new Promise(() => {}),
    ];
    for (const [i, git] of failing.entries()) {
      await view(card(BOB, landed(`333333${i}ccccc`)));
      expect(await post(git, T0 + i * LATER, 20)).toContain("pushed a change");
    }
  });
});

describe("handoff brief: a push to another branch", () => {
  const brief = async (branch: string) => {
    await view(card(BOB, landed("1111111aaaaa", branch), done));
    const loaded = await loadView(join(root, "view.json"), T0);
    const r = handoffContext({ view: loaded, self: ME, now: T0, repoRoot: root }, BOB);
    return r.text.slice(0, r.text.indexOf(UNTRUSTED_PREFACE));
  };

  it("points at the pushed branch before the one the agent is on", async () => {
    const text = await brief("staging");
    expect(text).toContain("`git fetch origin staging`");
    expect(text.indexOf("origin staging")).toBeLessThan(text.indexOf("origin feat/billing"));
  });

  it("suggests nothing for the same branch, the sync branch or an unsafe name", async () => {
    for (const b of ["feat/billing", "agent-sync", "x;rm -rf ~"])
      expect(await brief(b)).not.toContain("Their last push");
  });
});
