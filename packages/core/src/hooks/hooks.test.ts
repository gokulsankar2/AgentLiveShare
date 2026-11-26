import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentCard } from "../schema.js";
import { UNTRUSTED_PREFACE } from "../teamview/tools.js";
import {
  hookOutput,
  MAX_HOOK_CONTEXT,
  parseHookInput,
  preToolUseContext,
  promptSubmitContext,
  sessionStartContext,
} from "./hooks.js";
import {
  alsHookCommands,
  HOOK_MARKER,
  HooksSettingsError,
  installHooks,
  mergeAlsHooks,
  removeAlsHooks,
  shellQuote,
  uninstallHooks,
} from "./settings.js";

// docs/ARCHITECTURE.md §2.5 "Making it live" (Week 4).

const T0 = Date.parse("2026-11-22T10:00:00Z");
const REPO = "/work/widgets";
const SELF_SID = "aaaaaaaa-1111-4111-8111-111111111111";
const ME = "me--aaaaaaaa";
const BOB = "bob--0badc0de";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "als-hooks-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const card = (agentId: string, extra: Partial<AgentCard> = {}): AgentCard => ({
  v: 1,
  agentId,
  owner: { login: agentId.split("--")[0] as string },
  tool: "claude-code",
  seq: 1,
  updatedAt: new Date(T0 - 20_000).toISOString(),
  status: "active",
  git: { branch: "feat/billing-docs", head: "abc1234" },
  intent: "Write the API docs for the billing endpoints",
  summary: "",
  tasks: [],
  files: { modified: ["src/billing/invoice.ts"], inProgress: ["src/billing/invoice.ts"] },
  claims: [],
  decisions: [],
  blockers: [],
  notes: [],
  meta: { distillTier: 1, redactions: 0, engine: "0.1.0" },
  ...extra,
});

async function view(cards: AgentCard[]) {
  await writeFile(
    join(root, "view.json"),
    JSON.stringify({
      v: 1,
      fetchedAt: new Date(T0 - 2_000).toISOString(),
      serverOffsetMs: 0,
      pollIntervalMs: 10_000,
      // Every "me--" agent is published from this machine.
      ownAgentIds: [
        ME,
        ...cards.map((c) => c.agentId).filter((id) => id.startsWith("me--") && id !== ME),
      ],
      agents: Object.fromEntries(cards.map((c) => [c.agentId, { card: c }])),
    }),
  );
}

const startInput = {
  session_id: SELF_SID,
  hook_event_name: "SessionStart",
  source: "startup",
  cwd: REPO,
};
const editInput = (file_path: string) => ({
  session_id: SELF_SID,
  hook_event_name: "PreToolUse",
  cwd: REPO,
  tool_name: "Edit",
  tool_input: { file_path, old_string: "a", new_string: "b" },
});

describe("hooks: SessionStart (als status --brief)", () => {
  it("puts the framed team summary in context, without this session", async () => {
    await view([card(ME, { intent: "My own work" }), card(BOB)]);
    const ctx = await sessionStartContext({ stateDir: root, input: startInput, now: T0 });
    expect(ctx).toContain(
      "Agent Live Share: what teammates' coding agents in this repository are doing",
    );
    expect(ctx).toContain(UNTRUSTED_PREFACE);
    expect(ctx).toContain(BOB);
    expect(ctx).not.toContain("My own work");
    expect(ctx).toContain("call check_conflicts");
  });

  it("stays silent with no view, no teammates, or only agents that finished hours ago", async () => {
    expect(
      await sessionStartContext({ stateDir: root, input: startInput, now: T0 }),
    ).toBeUndefined();
    const hoursAgo = new Date(T0 - 3 * 60 * 60_000).toISOString();
    await view([
      card(ME),
      card("old--00000001", { status: "ended", updatedAt: hoursAgo }),
      card("zed--00000002", { status: "idle", updatedAt: hoursAgo }),
    ]);
    expect(
      await sessionStartContext({ stateDir: root, input: startInput, now: T0 }),
    ).toBeUndefined();
  });

  it("lists a teammate whose agent finished recently, with what it changed (use case 1)", async () => {
    await view([
      card(ME),
      card(BOB, {
        status: "ended",
        updatedAt: new Date(T0 - 40 * 60_000).toISOString(),
        files: { modified: ["src/billing/invoice.ts"], inProgress: [] },
        notes: [
          { to: "me", text: "Invoice totals done; tests left", at: new Date(T0).toISOString() },
        ],
      }),
    ]);
    const ctx = await sessionStartContext({ stateDir: root, input: startInput, now: T0 });
    expect(ctx).toContain("Teammate agents in this repo: 1 finished in the last 2 hours.");
    expect(ctx).toContain('"phase": "finished"');
    expect(ctx).toContain("src/billing/invoice.ts");
    expect(ctx).toContain("Invoice totals done; tests left");
    expect(ctx).toContain("get_handoff_context");
  });

  it("falls back to a count instead of cutting the framed block when the list is too long", async () => {
    const many = Array.from({ length: 40 }, (_, i) =>
      card(`u${i}--${i.toString(16).padStart(8, "0")}`, { intent: "x".repeat(190) }),
    );
    await view(many);
    const ctx = await sessionStartContext({ stateDir: root, input: startInput, now: T0 });
    expect(ctx).toContain(
      "40 teammate agents are working or finished recently; the list is too long to include",
    );
    expect(ctx).not.toContain(UNTRUSTED_PREFACE);
    expect((ctx ?? "").length).toBeLessThan(MAX_HOOK_CONTEXT);
  });
});

describe("hooks: PreToolUse (als check)", () => {
  it("warns when a teammate is editing the file, without blocking", async () => {
    await view([card(ME), card(BOB)]);
    const ctx = await preToolUseContext({
      stateDir: root,
      input: editInput(`${REPO}/src/billing/invoice.ts`),
      repoRoot: REPO,
      now: T0,
    });
    expect(ctx).toContain("the edit has not been blocked");
    expect(ctx).toContain('"reasons": [\n          "editing"');
    expect(ctx).toContain(UNTRUSTED_PREFACE);
    const out = JSON.parse(hookOutput("PreToolUse", ctx ?? ""));
    expect(out).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: ctx },
    });
    // Never a permission decision: "allow" would skip the user's prompt.
    expect(JSON.stringify(out)).not.toContain("permissionDecision");
  });

  it("covers notebooks and claims, and stays silent for free files, your own claims, or no path", async () => {
    const claim = {
      glob: "notebooks/**",
      since: new Date(T0 - 60_000).toISOString(),
      until: new Date(T0 + 3_600_000).toISOString(),
    };
    await view([
      card(ME, { claims: [{ ...claim, glob: "docs/**" }] }),
      card(BOB, { claims: [claim] }),
    ]);
    const run = (input: Record<string, unknown>) =>
      preToolUseContext({ stateDir: root, input: input as never, repoRoot: REPO, now: T0 });
    const nb = await run({
      ...editInput(""),
      tool_name: "NotebookEdit",
      tool_input: { notebook_path: `${REPO}/notebooks/a.ipynb` },
    });
    expect(nb).toContain("claimed notebooks/**");
    expect(await run(editInput(`${REPO}/README.md`))).toBeUndefined();
    expect(await run(editInput(`${REPO}/docs/guide.md`))).toBeUndefined(); // only my own claim
    expect(await run({ ...editInput(""), tool_input: {} })).toBeUndefined();
    expect(await run(editInput("/elsewhere/x.ts"))).toBeUndefined();
  });

  it("parses hook stdin leniently and rejects junk", () => {
    expect(
      parseHookInput(JSON.stringify({ ...editInput("/x"), extra: { anything: 1 } }))?.tool_name,
    ).toBe("Edit");
    expect(parseHookInput("not json")).toBeUndefined();
    expect(parseHookInput(JSON.stringify({ tool_input: "nope" }))).toBeUndefined();
  });
});

describe("hooks: installing into .claude/settings.local.json", () => {
  const cmds = alsHookCommands("/ext dir/als.js", "acme/widgets");

  it("builds quoted commands carrying the marker", () => {
    expect(cmds.status).toBe(
      `node '/ext dir/als.js' status --brief --repo acme/widgets ${HOOK_MARKER}`,
    );
    expect(cmds.check).toBe(`node '/ext dir/als.js' check --repo acme/widgets ${HOOK_MARKER}`);
    expect(cmds.updates).toBe(`node '/ext dir/als.js' updates --repo acme/widgets ${HOOK_MARKER}`);
    expect(shellQuote("it's")).toBe("'it'\\''s'");
  });

  it("merges without touching other settings or hooks, and re-installing replaces ours", () => {
    const theirs = {
      permissions: { allow: ["Bash(ls)"] },
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "lint-guard" }] }],
        Stop: [{ hooks: [{ type: "command", command: "notify" }] }],
      },
    };
    const once = mergeAlsHooks(theirs, cmds);
    const twice = mergeAlsHooks(once, alsHookCommands("/new/als.js", "acme/widgets"));
    expect(twice.permissions).toEqual(theirs.permissions);
    const hooks = twice.hooks as Record<
      string,
      { matcher?: string; hooks: { command: string; timeout?: number }[] }[]
    >;
    expect(hooks.Stop).toEqual(theirs.hooks.Stop);
    expect(hooks.PreToolUse?.map((g) => g.matcher)).toEqual([
      "Bash",
      "Edit|Write|MultiEdit|NotebookEdit",
    ]);
    expect(hooks.PreToolUse?.[1]?.hooks[0]).toEqual({
      type: "command",
      command: `node /new/als.js check --repo acme/widgets ${HOOK_MARKER}`,
      timeout: 10,
    });
    expect(hooks.SessionStart).toEqual([
      {
        matcher: "startup|resume|clear|compact",
        hooks: [
          {
            type: "command",
            command: `node /new/als.js status --brief --repo acme/widgets ${HOOK_MARKER}`,
            timeout: 15,
          },
        ],
      },
    ]);
    expect(hooks.UserPromptSubmit).toEqual([
      {
        hooks: [
          {
            type: "command",
            command: `node /new/als.js updates --repo acme/widgets ${HOOK_MARKER}`,
            timeout: 10,
          },
        ],
      },
    ]);
    expect(removeAlsHooks(twice)).toEqual(theirs);
    expect(removeAlsHooks(mergeAlsHooks(undefined, cmds))).toEqual({});
  });

  it("refuses to rewrite a settings file it can't parse, and installs/uninstalls on disk", async () => {
    await mkdir(join(root, ".claude"));
    const path = join(root, ".claude", "settings.local.json");
    await writeFile(path, "{ not json");
    await expect(installHooks(root, cmds)).rejects.toBeInstanceOf(HooksSettingsError);
    expect(await readFile(path, "utf8")).toBe("{ not json"); // untouched
    expect(() => mergeAlsHooks({ hooks: [] }, cmds)).toThrow(HooksSettingsError);

    await writeFile(path, JSON.stringify({ model: "x" }));
    await installHooks(root, cmds);
    const installed = JSON.parse(await readFile(path, "utf8"));
    expect(installed.model).toBe("x");
    expect(Object.keys(installed.hooks).sort()).toEqual([
      "PreToolUse",
      "SessionStart",
      "UserPromptSubmit",
    ]);
    await uninstallHooks(root);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ model: "x" });
  });
});

describe("hooks: live vs stale in the heads-up (Week-4 live check)", () => {
  const stale = new Date(T0 - 49 * 60_000).toISOString();

  it("says how many listed cards are stale, and points at the user rather than post_note", async () => {
    await view([card(ME), card(BOB), card("old--00000009", { updatedAt: stale })]);
    const ctx = await preToolUseContext({
      stateDir: root,
      input: editInput(`${REPO}/src/billing/invoice.ts`),
      repoRoot: REPO,
      now: T0,
    });
    expect(ctx?.split("\n")[0]).toBe(
      "Agent Live Share heads-up: a teammate's agent is working on this file right now. a teammate's agent worked on this file, but its card hasn't updated in over 10 minutes, so it may be asleep or stopped. This is advisory and the edit has not been blocked. If the overlap matters, ask the user before continuing; use post_note only if the user wants to message the teammate.",
    );
    expect(ctx).not.toContain("consider coordinating first");
  });

  it("doesn't call a stale card a live conflict", async () => {
    await view([card(ME), card(BOB, { updatedAt: stale })]);
    const ctx = await preToolUseContext({
      stateDir: root,
      input: editInput(`${REPO}/src/billing/invoice.ts`),
      repoRoot: REPO,
      now: T0,
    });
    expect(ctx?.split("\n")[0]).toMatch(
      /^Agent Live Share heads-up: a teammate's agent worked on this file, but its card hasn't updated in over 10 minutes, so it may be asleep or stopped\./,
    );
    expect(ctx).not.toContain("is working on this file");
  });

  it("says a finished agent finished, not that it is working (review, Nov 2026)", async () => {
    await view([
      card(ME),
      card(BOB, {
        status: "waiting_on_user",
        files: { modified: ["src/billing/invoice.ts"], inProgress: ["src/billing/invoice.ts"] },
      }),
    ]);
    const ctx = await preToolUseContext({
      stateDir: root,
      input: editInput(`${REPO}/src/billing/invoice.ts`),
      repoRoot: REPO,
      now: T0,
    });
    expect(ctx?.split("\n")[0]).toContain(
      "a teammate's agent recently finished work that changed this file; that change may be on another branch or not pushed yet",
    );
    expect(ctx).not.toContain("working on this file");
    expect(ctx).toContain('"reasons": [\n          "modified"');
    expect(ctx).toContain('"phase": "finished"');
  });

  it("doesn't count a finished or sleeping teammate's leftover claim as live", async () => {
    const claim = {
      glob: "src/**",
      since: new Date(T0 - 30 * 60_000).toISOString(),
      until: new Date(T0 + 60 * 60_000).toISOString(),
    };
    const run = () =>
      preToolUseContext({
        stateDir: root,
        input: editInput(`${REPO}/src/other.ts`),
        repoRoot: REPO,
        now: T0,
      });
    // Ended: the claim holds nothing any more.
    await view([card(ME), card(BOB, { status: "ended", claims: [claim] })]);
    expect(await run()).toBeUndefined();
    // Asleep: counted once, as stale.
    await view([card(ME), card(BOB, { updatedAt: stale, claims: [claim] })]);
    const ctx = await run();
    expect(ctx).toContain("may be asleep or stopped");
    expect(ctx).not.toContain("right now");
  });
});

describe("hooks: UserPromptSubmit (als updates)", () => {
  const promptInput = { session_id: SELF_SID, hook_event_name: "UserPromptSubmit", cwd: REPO };
  const run = (now = T0) => promptSubmitContext({ stateDir: root, input: promptInput, now });

  it("tells a running agent once that a teammate's agent finished, with the files it also edited", async () => {
    const mine = card(ME, {
      files: { modified: ["src/billing/invoice.ts", "src/x.ts"], inProgress: ["src/x.ts"] },
    });
    await view([mine, card(BOB)]);
    // Session start: Bob is working; that's the baseline.
    await sessionStartContext({ stateDir: root, input: startInput, now: T0 });
    expect(await run()).toBeUndefined();

    await view([
      mine,
      card(BOB, {
        status: "waiting_on_user",
        seq: 2,
        files: { modified: ["src/billing/invoice.ts"], inProgress: [] },
      }),
    ]);
    const ctx = await run(T0 + 60_000);
    expect(ctx).toContain(
      "- bob's agent (bob--0badc0de) finished its work in this repository. It changed 1 file you have also edited.",
    );
    expect(ctx).toContain('"overlapsYourFiles": [\n      "src/billing/invoice.ts"');
    expect(ctx).toContain("ask the user before continuing");
    expect(ctx).toContain(UNTRUSTED_PREFACE);
    // Told once.
    expect(await run(T0 + 120_000)).toBeUndefined();
  });

  it("reports a teammate that started working, and marks your own other sessions", async () => {
    await view([card(ME)]);
    await sessionStartContext({ stateDir: root, input: startInput, now: T0 });
    await view([card(ME), card("me--22222222", { intent: "Second session" })]);
    const ctx = await run();
    expect(ctx).toContain(
      "- Your other session (me--22222222) started working in this repository.",
    );
    expect(ctx).toContain('"yours": true');
  });

  it("reports recently finished agents on the first prompt when there's no baseline, and stays quiet without a session id or view", async () => {
    expect(await run()).toBeUndefined(); // no view
    await view([card(ME), card(BOB, { status: "idle" })]);
    expect(
      await promptSubmitContext({ stateDir: root, input: { hook_event_name: "x" }, now: T0 }),
    ).toBeUndefined();
    expect(await run()).toContain("finished its work");
    const out = JSON.parse(hookOutput("UserPromptSubmit", "x"));
    expect(out).toEqual({
      hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "x" },
    });
  });
});
