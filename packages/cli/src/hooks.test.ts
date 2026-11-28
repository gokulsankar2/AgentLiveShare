import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkCommand,
  type HookIo,
  hooksCommand,
  readCapped,
  statusCommand,
  updatesCommand,
} from "./hooks.js";

const T0 = Date.parse("2026-11-22T10:00:00Z");
const REPO = "/work/widgets";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "als-cli-hooks-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function io(
  stdin?: unknown,
  exec: (cmd: string, args: string[]) => string | undefined = () => REPO,
) {
  const out: string[] = [];
  const err: string[] = [];
  const h: HookIo = {
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    env: {},
    exec,
    stdin: async () =>
      stdin === undefined ? undefined : typeof stdin === "string" ? stdin : JSON.stringify(stdin),
    clock: () => T0,
  };
  return { h, out, err };
}

async function bobView(extra: Record<string, unknown> = {}) {
  const card = {
    v: 1,
    agentId: "bob--0badc0de",
    owner: { login: "bob" },
    tool: "claude-code",
    seq: 1,
    updatedAt: new Date(T0 - 20_000).toISOString(),
    status: "active",
    git: { branch: "feat/billing-docs", head: "abc1234" },
    intent: "Write the API docs for the billing endpoints",
    summary: "",
    tasks: [],
    files: { modified: [], inProgress: ["src/billing/invoice.ts"] },
    claims: [],
    decisions: [],
    blockers: [],
    notes: [],
    meta: { distillTier: 1, redactions: 0, engine: "0.1.0" },
    ...extra,
  };
  await writeFile(
    join(root, "view.json"),
    JSON.stringify({
      v: 1,
      fetchedAt: new Date(T0).toISOString(),
      ownAgentIds: [],
      agents: { [card.agentId]: { card } },
    }),
  );
}

describe("als status / als check as Claude Code hooks", () => {
  it("status --brief records the session id for its Claude Code process, for als-mcp", async () => {
    await bobView();
    const sid = "abcdef01-2345-4678-9abc-def012345678";
    const { h } = io({ hook_event_name: "SessionStart", session_id: sid, source: "clear" });
    h.agentProcess = () => ({ pid: 4242, started: "Mon Nov 23 09:00:00 2026" });
    expect(await statusCommand(["--brief", "--state-dir", root, "--als-hook"], h)).toBe(0);
    const { recordedAgentSession } = await import("@als/core");
    expect(
      await recordedAgentSession(root, [{ pid: 4242, started: "Mon Nov 23 09:00:00 2026" }]),
    ).toBe(sid);
  });

  it("status --brief prints SessionStart additionalContext from hook stdin", async () => {
    await bobView();
    const { h, out } = io({
      hook_event_name: "SessionStart",
      session_id: "ffffffff-0000",
      source: "startup",
    });
    expect(await statusCommand(["--brief", "--state-dir", root, "--als-hook"], h)).toBe(0);
    const json = JSON.parse(out.join(""));
    expect(json.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(json.hookSpecificOutput.additionalContext).toContain("bob--0badc0de");
  });

  it("check prints a PreToolUse heads-up for a teammate's file, and nothing otherwise", async () => {
    await bobView();
    const edit = (p: string) => ({
      hook_event_name: "PreToolUse",
      cwd: REPO,
      tool_name: "Write",
      tool_input: { file_path: p },
    });
    const hit = io(edit(`${REPO}/src/billing/invoice.ts`));
    expect(await checkCommand(["--state-dir", root, "--als-hook"], hit.h)).toBe(0);
    const json = JSON.parse(hit.out.join(""));
    expect(json.hookSpecificOutput.additionalContext).toContain("the edit has not been blocked");
    expect(json.hookSpecificOutput.permissionDecision).toBeUndefined();

    const miss = io(edit(`${REPO}/README.md`));
    expect(await checkCommand(["--state-dir", root, "--als-hook"], miss.h)).toBe(0);
    expect(miss.out).toEqual([]);
  });

  it("never fails a hook: missing view, bad stdin or no repo all mean silence and exit 0", async () => {
    for (const stdin of [
      { hook_event_name: "PreToolUse", tool_input: { file_path: "/x" } },
      "garbage",
    ]) {
      const r = io(stdin);
      expect(await checkCommand(["--state-dir", join(root, "missing"), "--als-hook"], r.h)).toBe(0);
      expect(await statusCommand(["--brief", "--als-hook"], r.h)).toBe(0);
      expect(r.out).toEqual([]);
      expect(r.err).toEqual([]);
    }
  });

  it("works by hand in a terminal too", async () => {
    await bobView();
    const s = io(undefined);
    expect(await statusCommand(["--state-dir", root], s.h)).toBe(0);
    expect(s.out.join("")).toContain("Teammate agents in this repo: 1 working now.");
    const c = io(undefined, () => "/");
    expect(await checkCommand(["/src/billing/invoice.ts", "--state-dir", root], c.h)).toBe(0);
    expect(c.out.join("")).toContain("Possible conflicts on 1 of 1 path");
    expect(await checkCommand(["--state-dir", root], io(undefined).h)).toBe(2); // no path
  });
});

describe("als updates as the PostToolUse and UserPromptSubmit hooks", () => {
  const input = (hook_event_name: string) => ({
    session_id: "aaaaaaaa-1111-4111-8111-111111111111",
    hook_event_name,
    cwd: REPO,
    tool_name: "Read",
    tool_input: { file_path: `${REPO}/a.ts` },
    tool_response: { content: "…" },
  });
  const run = async (stdin: unknown, argv = ["--state-dir", root, "--als-hook"]) => {
    const r = io(stdin);
    return { ...r, code: await updatesCommand(argv, r.h) };
  };

  it("answers in the event it was called for, once across both, adding only context", async () => {
    await bobView({ status: "waiting_on_user" });
    const first = await run(input("PostToolUse"));
    expect(first.code).toBe(0);
    expect(first.err).toEqual([]);
    const json = JSON.parse(first.out.join(""));
    expect(Object.keys(json)).toEqual(["hookSpecificOutput"]);
    expect(Object.keys(json.hookSpecificOutput)).toEqual(["hookEventName", "additionalContext"]);
    expect(json.hookSpecificOutput.hookEventName).toBe("PostToolUse");
    expect(json.hookSpecificOutput.additionalContext).toContain("finished its work");
    const second = await run(input("UserPromptSubmit"));
    expect(second.code).toBe(0);
    expect(second.out).toEqual([]);
  });

  it("exits 0 and prints nothing on any problem (exit 2 would feed stderr to the model)", async () => {
    await bobView({ status: "waiting_on_user" });
    const cases: [unknown, string[]?][] = [
      ["garbage"],
      [undefined],
      [input("PostToolUse"), ["--state-dir", join(root, "missing"), "--als-hook"]],
      [input("PostToolUse"), ["--als-hook"]],
      [input("PostToolUse"), ["--state-dir", root, "--als-hook", "--flag-from-the-future"]],
    ];
    for (const [stdin, argv] of cases) {
      const r = await run(stdin, argv);
      expect([r.code, r.out, r.err]).toEqual([0, [], []]);
    }
    const broken = io(undefined);
    broken.h.stdin = async () => {
      throw new Error("stdin closed");
    };
    expect(await updatesCommand(["--state-dir", root, "--als-hook"], broken.h)).toBe(0);
    expect([broken.out, broken.err]).toEqual([[], []]);
  });

  it("reads a large tool result to the end, and drops one over the cap without cutting the pipe", async () => {
    const chunks = (n: number) => Array.from({ length: n }, () => Buffer.alloc(10, "a"));
    expect(await readCapped(Readable.from(chunks(3)), 30)).toBe("a".repeat(30));
    const big = Readable.from(chunks(8));
    expect(await readCapped(big, 30)).toBeUndefined();
    expect(big.readableEnded).toBe(true);
  });
});

describe("als hooks install", () => {
  it("writes the hooks into .claude/settings.local.json and warns if it isn't gitignored", async () => {
    const script = join(root, "als.js");
    await writeFile(script, "");
    const { h, err } = io(undefined, () => undefined); // git check-ignore: not ignored
    expect(
      await hooksCommand(
        ["install", "--repo", "acme/widgets", "--repo-root", root, "--script", script],
        h,
      ),
    ).toBe(0);
    const settings = JSON.parse(
      await readFile(join(root, ".claude", "settings.local.json"), "utf8"),
    );
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toContain(
      "check --repo acme/widgets --als-hook",
    );
    expect(settings.hooks.PostToolUse[0].hooks[0].command).toContain(
      "updates --repo acme/widgets --als-hook",
    );
    expect(err.join("")).toContain("isn't gitignored");

    expect(await hooksCommand(["uninstall", "--repo-root", root], h)).toBe(0);
    expect(
      JSON.parse(await readFile(join(root, ".claude", "settings.local.json"), "utf8")),
    ).toEqual({});
  });

  it("refuses without a repo, without a built script, or over unreadable settings", async () => {
    const { h, err } = io(undefined);
    expect(await hooksCommand(["install", "--repo-root", root], h)).toBe(2);
    expect(
      await hooksCommand(
        [
          "install",
          "--repo",
          "acme/widgets",
          "--repo-root",
          root,
          "--script",
          join(root, "nope.js"),
        ],
        h,
      ),
    ).toBe(1);
    await mkdir(join(root, ".claude"));
    await writeFile(join(root, ".claude", "settings.local.json"), "{");
    const script = join(root, "als.js");
    await writeFile(script, "");
    expect(
      await hooksCommand(
        ["install", "--repo", "acme/widgets", "--repo-root", root, "--script", script],
        h,
      ),
    ).toBe(1);
    expect(err.join("")).toContain("is not valid JSON");
  });
});
