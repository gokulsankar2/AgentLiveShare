import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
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
      const has = (ref: string) =>
        (opts.branches ?? ["main"]).some((b) => ref === `refs/remotes/origin/${b}`);
      return args.slice(2).filter(has).join("\n");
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

const pushes = (...list: ReturnType<typeof landed>[]) => {
  const [first, ...rest] = list;
  return card(BOB, undefined, {
    git: {
      branch: "feat/billing",
      head: "abc1234",
      landed: first as ReturnType<typeof landed>,
      ...(rest.length ? { landedBefore: rest } : {}),
    },
  });
};
const head = (n: number) => n.toString(16).padStart(12, "0");
const ALL = ["main", "staging", "feat/x"];
const notices = (ctx: string | undefined) => (ctx?.includes("pushed") ? 1 : 0);

describe("hooks: earlier pushes (git.landedBefore)", () => {
  it("covers every new push of a teammate in one notice", async () => {
    await view(card(BOB));
    await start();
    await view(pushes(landed(head(1), "feat/x"), landed(head(2), "staging")));
    const { git, calls } = fakeGit({ branches: ALL });
    const ctx = (await prompt(git)) as string;
    expect(ctx.match(/- bob's agent/g)).toHaveLength(1);
    expect(ctx).toContain("pushed changes to 2 branches");
    expect(ctx.slice(0, ctx.indexOf(UNTRUSTED_PREFACE))).not.toContain("staging");
    expect(ctx.slice(ctx.indexOf(UNTRUSTED_PREFACE))).toContain('"newPushes"');
    expect((await cursor()).seen[BOB].heads.map((h: { head: string }) => h.head)).toEqual([
      head(1),
      head(2),
    ]);
    expect(calls.filter((c) => c[0] === "for-each-ref")).toHaveLength(1);
    expect(await prompt(git, T0 + 1)).toBeUndefined();
  });

  it("tells of an earlier push when the newest is to a branch this clone lacks", async () => {
    await view(card(BOB));
    await start();
    await view(pushes(landed(head(1), "feat/private"), landed(head(2), "staging")));
    const ctx = (await post(fakeGit({ branches: ALL }).git)) as string;
    expect(ctx).toContain("pushed a change");
    expect(ctx).toContain('"newPushes"');
  });

  it("goes by the shared branch when one commit was pushed to two", async () => {
    await view(card(BOB));
    await start();
    await view(pushes(landed(head(1), "feat/private"), landed(head(1), "main")));
    expect(await prompt(fakeGit().git)).toContain("pushed a change");
  });

  it("remembers every head it was told, up to 6", async () => {
    await view(card(BOB));
    await start();
    const { git } = fakeGit({ branches: ALL });
    for (let i = 0; i < 4; i++) {
      await view(pushes(landed(head(2 * i + 1)), landed(head(2 * i + 2), "staging")));
      expect(await prompt(git, T0 + i)).toContain("pushed");
    }
    const told = (await cursor()).seen[BOB].heads.map((h: { head: string }) => h.head);
    expect(told).toEqual([7, 8, 5, 6, 3, 4].map(head));
    await view(pushes(landed(head(3)), landed(head(6), "staging")));
    expect(await prompt(git, T0 + 9)).toBeUndefined();
  });

  it("records SessionStart's earlier pushes as known", async () => {
    await view(pushes(landed(head(1)), landed(head(2), "staging")));
    expect(await start()).toContain('"landedBefore"');
    expect(await prompt(fakeGit({ branches: ALL }).git)).toBeUndefined();
  });

  it("reads today's cursor file", async () => {
    await view(card(BOB));
    await start();
    await writeFile(
      join(root, "hook-cursors", "aaaaaaaa.json"),
      JSON.stringify({
        v: 1,
        seen: { [BOB]: { phase: "working", seq: 1, landed: head(1), landedReported: true } },
      }),
    );
    await view(pushes(landed(head(1))));
    const first = fakeGit();
    expect(await prompt(first.git)).toBeUndefined();
    expect(first.calls).toEqual([]);
    await view(pushes(landed(head(2), "staging"), landed(head(1))));
    const ctx = (await prompt(fakeGit({ branches: ALL }).git, T0 + 1)) as string;
    expect(ctx).toContain("pushed a change");
  });

  it("never gives git a hostile branch name in landedBefore", async () => {
    const bad = ["--upload-pack=x", "../x", "a\nb", "x*", "HEAD", "agent-sync", "x;rm -rf ~"];
    await view(
      ...bad.map((b, i) =>
        card(`bob--0000000${i}`, undefined, {
          git: {
            branch: "x",
            head: "abc1234",
            landed: landed(head(1), "-x"),
            landedBefore: [landed(head(2), b)],
          },
        }),
      ),
    );
    const { git, calls } = fakeGit();
    expect((await prompt(git)) ?? "").not.toContain("pushed a change");
    expect(calls).toEqual([]);
  });

  it("tells at most one push notice per teammate per minute mid-task, dropping none", async () => {
    await view(card(BOB));
    await start();
    const { git } = fakeGit({ branches: ALL });
    await view(pushes(landed(head(1))));
    expect(await post(git, T0)).toContain("pushed");
    await view(pushes(landed(head(2), "staging"), landed(head(1))));
    const held = fakeGit({ branches: ALL });
    expect(await post(held.git, T0 + 30_000)).toBeUndefined();
    expect(held.calls).toEqual([]);
    expect(await post(git, T0 + 59_000)).toBeUndefined();
    const later = (await post(git, T0 + 80_000)) as string;
    expect(later).toContain("pushed a change");
    expect(later).toContain(head(2));
    expect(await post(git, T0 + 200_000)).toBeUndefined();
  });

  it("tells a held push at the next prompt", async () => {
    await view(card(BOB));
    await start();
    const { git } = fakeGit();
    await view(pushes(landed(head(1))));
    await post(git, T0);
    await view(pushes(landed(head(2))));
    expect(await post(git, T0 + 25_000)).toBeUndefined();
    expect(await prompt(git, T0 + 26_000)).toContain("pushed a change");
    await view(pushes(landed(head(3))));
    expect(await prompt(git, T0 + 27_000)).toContain("pushed a change");
  });

  it("tells a finish at once while its push waits", async () => {
    await view(card(BOB));
    await start();
    const { git } = fakeGit();
    await view(pushes(landed(head(1))));
    await post(git, T0);
    await view({ ...pushes(landed(head(2))), ...done });
    const finish = (await post(git, T0 + 25_000)) as string;
    expect(finish).toContain("finished its work");
    expect(finish).not.toContain("pushed a change");
    expect(finish).not.toContain("already told");
    expect(await post(git, T0 + 90_000)).toContain("pushed a change");
  });

  it("still tells a held push that has since aged past 2 h", async () => {
    const at = new Date(T0 - 2 * 60 * 60_000 + 40_000).toISOString();
    const { git } = fakeGit();
    await view(card(BOB));
    await start();
    await view(pushes(landed(head(1))));
    await post(git, T0);
    await view({ ...pushes({ ...landed(head(2)), at }), ...done });
    await post(git, T0 + 25_000);
    expect(await post(git, T0 + 90_000)).toContain("pushed a change");
  });

  it("limits a flood of made-up heads to one notice a minute", async () => {
    await view(card(BOB));
    await start();
    const { git } = fakeGit({ branches: ALL });
    let told = 0;
    for (let sec = 0; sec < 300; sec += 5) {
      const n = 100 + sec * 3;
      await view(
        pushes(landed(head(n)), landed(head(n + 1), "staging"), landed(head(n + 2), "feat/x")),
      );
      told += notices(await post(git, T0 + sec * 1000));
    }
    expect(told).toBe(5);
    expect((await cursor()).seen[BOB].heads).toHaveLength(6);
  });

  it("bounds the git calls of one check, and gets to every teammate in turn", async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `bob--0000000${i}`);
    await view(...ids.map((id) => card(id)));
    await start();
    await view(
      ...ids.map((id, i) =>
        card(id, undefined, {
          git: {
            branch: "x",
            head: "abc1234",
            landed: landed(head(10 * i + 1)),
            landedBefore: [landed(head(10 * i + 2), "staging"), landed(head(10 * i + 3), "feat/x")],
          },
        }),
      ),
    );
    const seen = new Set<string>();
    for (let n = 0; n < 3; n++) {
      const { git, calls } = fakeGit({ branches: ALL });
      const ctx = (await prompt(git, T0 + n)) ?? "";
      expect(calls.length).toBeLessThanOrEqual(1 + 12);
      for (const id of ids) if (ctx.includes(`(${id}) pushed`)) seen.add(id);
    }
    expect(seen.size).toBe(10);
  });
});

describe("hooks: a teammate's pushes with real git", () => {
  const run = promisify(execFile);
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };
  const sh = async (cwd: string, ...args: string[]) =>
    (await run("git", args, { cwd, env })).stdout.trim();
  const reader: GitRunner = (args, cwd) =>
    sh(cwd, ...args).then(
      (s) => s,
      () => undefined,
    );

  it("lists several branches in one call and tells only of what isn't fetched", async () => {
    await sh(root, "init", "-q", "--bare", "-b", "main", "remote.git");
    await sh(root, "clone", "-q", "remote.git", "clone");
    const clone = join(root, "clone");
    await sh(clone, "commit", "-q", "--allow-empty", "-m", "base");
    await sh(clone, "push", "-q", "origin", "HEAD:main", "HEAD:release/next");
    const fetched = (await sh(clone, "rev-parse", "HEAD")).slice(0, 12);

    await view(card(BOB));
    await start();
    await view(
      card(BOB, undefined, {
        git: {
          branch: "x",
          head: "abc1234",
          landed: landed("1111111aaaaa", "release"),
          landedBefore: [landed(fetched, "main"), landed("2222222bbbbb", "release/next")],
        },
      }),
    );
    const ctx = (await promptSubmitContext({
      stateDir: root,
      input: { ...input("UserPromptSubmit"), cwd: clone },
      now: T0,
      git: reader,
    })) as string;
    // "release" is only a prefix of a branch here: quiet. main's head is fetched.
    expect(ctx).toContain("pushed a change to a branch");
    const heads = (await cursor()).seen[BOB].heads;
    expect(heads).toEqual([{ head: fetched }, { head: "2222222bbbbb", reported: true }]);
  });
});
