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
      ownAgentIds: [ME],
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

  it("stays silent with no view, no teammates, or only idle/ended ones", async () => {
    expect(
      await sessionStartContext({ stateDir: root, input: startInput, now: T0 }),
    ).toBeUndefined();
    await view([
      card(ME),
      card("old--00000001", { status: "ended" }),
      card("zed--00000002", { status: "idle" }),
    ]);
    expect(
      await sessionStartContext({ stateDir: root, input: startInput, now: T0 }),
    ).toBeUndefined();
  });

  it("falls back to a count instead of cutting the framed block when the list is too long", async () => {
    const many = Array.from({ length: 40 }, (_, i) =>
      card(`u${i}--${i.toString(16).padStart(8, "0")}`, { intent: "x".repeat(190) }),
    );
    await view(many);
    const ctx = await sessionStartContext({ stateDir: root, input: startInput, now: T0 });
    expect(ctx).toContain("40 teammate agents are active; the list is too long to include");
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
    expect(Object.keys(installed.hooks).sort()).toEqual(["PreToolUse", "SessionStart"]);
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
      "Agent Live Share heads-up: a teammate's agent is working on this file. 1 other listed card is stale (no update for over 10 minutes). This is advisory and the edit has not been blocked. If the overlap matters, ask the user before continuing; use post_note only if the user wants to message the teammate.",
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
      /^Agent Live Share heads-up: a teammate's agent worked on this file recently, but its card hasn't updated in over 10 minutes, so it may be asleep or finished\./,
    );
    expect(ctx).not.toContain("is working on this file");
  });
});
