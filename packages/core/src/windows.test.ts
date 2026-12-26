import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitCheckouts } from "./daemon/checkout.js";
import { Daemon } from "./daemon/daemon.js";
import { isValidClaimGlob } from "./daemon/outbox.js";
import { isInsideRepo } from "./daemon/session.js";
import { claudeProjectSlug, isProjectDirFor } from "./daemon/state.js";
import { foldEvents } from "./distill/facts.js";
import { distillFacts } from "./distill/pipeline.js";
import { postToolUseContext, preToolUseContext, promptSubmitContext } from "./hooks/hooks.js";
import type { AgentCard } from "./schema.js";
import { MemoryRemote, MemoryTransport } from "./sync/memory.js";
import { agentPath } from "./sync/transport.js";
import { checkConflicts, normalizeRepoPath } from "./teamview/tools.js";
import { loadView } from "./teamview/view.js";
import { parseTranscriptLines } from "./transcript/claude-code.js";

// docs/ARCHITECTURE.md "Windows paths": a teammate on Windows. Transcripts
// there carry C:\ paths while git prints C:/ ones. These run on macOS/Linux,
// so every Windows path is fed in as a string.

const WIN_ROOT = "C:/Users/dev/Desktop/tasklane";
const WIN_CWD = "C:\\Users\\dev\\Desktop\\tasklane";
const MAC_ROOT = "/home/mac/tasklane";
const SHARED = "server/routes/tasks.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "als-win-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const fixtureLines = async () =>
  (
    await readFile(
      new URL("../../../fixtures/transcripts/synthetic-windows.jsonl", import.meta.url),
      "utf8",
    )
  )
    .split("\n")
    .filter(Boolean);

async function windowsOutcome(repoRoot = WIN_ROOT) {
  const { events } = parseTranscriptLines(await fixtureLines());
  const facts = foldEvents(events);
  return distillFacts(facts, {
    login: "winnie",
    head: "abc1234",
    repoRoot,
    now: new Date(Date.parse(facts.lastEventAt ?? "") + 60_000),
    redact: { neverSyncPaths: ["secrets\\**"] },
  });
}

async function windowsCard(repoRoot?: string): Promise<AgentCard> {
  const out = await windowsOutcome(repoRoot);
  if (!out.ok) throw new Error(out.reason);
  return out.card;
}

describe("windows: the card a Windows teammate publishes", () => {
  it("lists repo-relative / paths, drops never-sync and outside files, and passes the egress gate", async () => {
    const card = await windowsCard();
    expect(card.files.modified).toEqual([
      "client/src/components/Filters.tsx",
      "server/routes/tasks.ts",
      "client/src/api.ts",
      "client/src/App.tsx",
      "server/db.ts",
    ]);
    const json = JSON.stringify(card);
    for (const leak of [".env", "secrets", "other-drive", "unc.ts", "sibling.ts", "outside.ts"])
      expect(json).not.toContain(leak);
  });

  it("redacts the Windows home folder in free text", async () => {
    const card = await windowsCard();
    expect(card.intent).toBe(
      "Add status filters to the task list in ~\\Desktop\\tasklane\\server and keep the API stable.",
    );
    expect(card.meta.redactions).toBeGreaterThan(0);
  });

  it("is the same card whichever way the root is spelled", async () => {
    const expected = (await windowsCard()).files.modified;
    for (const spelled of [
      WIN_CWD,
      "c:\\Users\\dev\\Desktop\\tasklane\\",
      `c:${WIN_ROOT.slice(2)}`,
    ])
      expect((await windowsCard(spelled)).files.modified).toEqual(expected);
  });
});

const T0 = Date.parse("2026-11-29T12:00:00Z");
const SELF_SID = "aaaaaaaa-1111-4111-8111-111111111111";
const ME = "me--aaaaaaaa";

const baseCard = (agentId: string, extra: Partial<AgentCard> = {}): AgentCard => ({
  v: 1,
  agentId,
  owner: { login: agentId.split("--")[0] as string },
  tool: "claude-code",
  seq: 1,
  updatedAt: new Date(T0 - 20_000).toISOString(),
  status: "active",
  git: { branch: "feat/x", head: "abc1234" },
  intent: "Add status filters",
  summary: "",
  tasks: [],
  files: { modified: [SHARED], inProgress: [SHARED] },
  claims: [],
  decisions: [],
  blockers: [],
  notes: [],
  meta: { distillTier: 1, redactions: 0, engine: "0.1.0" },
  ...extra,
});

async function writeView(cards: AgentCard[]) {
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

const conflictsFor = async (repoRoot: string, path: string, cwd?: string) =>
  checkConflicts(
    {
      view: await loadView(join(root, "view.json"), T0),
      self: ME,
      now: T0,
      repoRoot,
      ...(cwd ? { cwd } : {}),
    },
    [path],
  );

describe("windows: conflicts match across machines", () => {
  it("a Mac teammate's check finds the Windows teammate's file", async () => {
    const theirs = await windowsCard();
    await writeView([{ ...theirs, updatedAt: new Date(T0 - 20_000).toISOString() }]);
    const r = await conflictsFor(MAC_ROOT, `${MAC_ROOT}/${SHARED}`, MAC_ROOT);
    expect(r.matches).toBe(1);
    expect(r.text).toContain(theirs.agentId);
  });

  it("a Windows teammate's check finds the Mac teammate's file, however the path is spelled", async () => {
    await writeView([baseCard("mac--0badc0de")]);
    for (const [path, cwd] of [
      [`${WIN_CWD}\\server\\routes\\tasks.ts`, WIN_CWD],
      [`c:\\Users\\dev\\Desktop\\tasklane\\server\\routes\\tasks.ts`, undefined],
      [`${WIN_ROOT}/${SHARED}`, WIN_CWD],
      ["server\\routes\\tasks.ts", WIN_CWD],
      ["server\\routes\\tasks.ts", undefined],
      ["routes\\tasks.ts", `c:\\Users\\dev\\Desktop\\tasklane\\server`],
      ["..\\server\\routes\\tasks.ts", `${WIN_CWD}\\client`],
    ] as const) {
      const r = await conflictsFor(WIN_ROOT, path, cwd);
      expect([path, r.matches]).toEqual([path, 1]);
    }
  });

  it("matches a claim glob from a Windows path", async () => {
    const claim = {
      glob: "server/routes/**",
      since: new Date(T0 - 60_000).toISOString(),
      until: new Date(T0 + 60 * 60_000).toISOString(),
    };
    await writeView([
      baseCard("mac--0badc0de", { files: { modified: [], inProgress: [] }, claims: [claim] }),
    ]);
    const r = await conflictsFor(WIN_ROOT, `${WIN_CWD}\\server\\routes\\new.ts`);
    expect(r.text).toContain("claimed server/routes/**");
  });

  it("treats another drive, UNC paths and sibling folders as outside the repo", () => {
    for (const p of [
      "D:\\Users\\dev\\Desktop\\tasklane\\a.ts",
      "\\\\fileserver\\share\\tasklane\\a.ts",
      "C:\\Users\\dev\\Desktop\\tasklane-old\\a.ts",
      WIN_CWD,
    ])
      expect(normalizeRepoPath(p, WIN_ROOT, WIN_CWD)).toBeUndefined();
    expect(normalizeRepoPath("D:a.ts", WIN_ROOT, WIN_CWD)).toBeUndefined();
    expect(normalizeRepoPath("..\\..\\a.ts", WIN_ROOT, WIN_CWD)).toBeUndefined();
    expect(normalizeRepoPath("..\\a.ts", WIN_ROOT)).toBeUndefined();
  });

  it("the PreToolUse heads-up fires for a Windows hook input", async () => {
    await writeView([baseCard(ME), baseCard("mac--0badc0de")]);
    const ctx = await preToolUseContext({
      stateDir: root,
      input: {
        session_id: SELF_SID,
        cwd: WIN_CWD,
        tool_name: "Edit",
        tool_input: { file_path: `c:\\Users\\dev\\Desktop\\tasklane\\server\\routes\\tasks.ts` },
      },
      repoRoot: WIN_ROOT,
      now: T0,
    });
    expect(ctx).toContain("a teammate's agent is working on this file right now");
  });

  it("overlapsYourFiles matches a Windows card against a Mac card", async () => {
    // Mine is the Windows card, built from the Windows transcript.
    const mine = { ...(await windowsCard()), agentId: ME, owner: { login: "me" } };
    const theirs = baseCard("mac--0badc0de", {
      status: "waiting_on_user",
      files: { modified: [SHARED], inProgress: [] },
    });
    await writeView([mine, theirs]);
    const input = { session_id: SELF_SID, cwd: WIN_CWD };
    for (const run of [
      () => promptSubmitContext({ stateDir: root, input, now: T0 }),
      () => postToolUseContext({ stateDir: root, input, now: T0 + 60_000 }),
    ]) {
      await rm(join(root, "hook-cursors"), { recursive: true, force: true });
      expect(await run()).toContain(`"overlapsYourFiles": [\n      "${SHARED}"`);
    }
  });
});

describe("windows: checkouts, project folders and claim globs", () => {
  it("resolves a subfolder session: backslash cwd, forward-slash git output, mixed drive case", async () => {
    const sub = `${WIN_CWD.replace("C:", "c:")}\\client\\src`;
    const wt = `${WIN_CWD}\\.claude\\worktrees\\feat`;
    const answers: Record<string, string> = {
      [`${WIN_ROOT}|common`]: `${WIN_ROOT}/.git`,
      // A worktree's common dir comes from its .git file: any drive-letter case.
      [`${sub}|common`]: `c:/Users/dev/Desktop/tasklane/.git`,
      [`${sub}|prefix`]: "client/src/",
      [`${sub}|head`]: "f00dbee",
      [`${wt}|common`]: `${WIN_ROOT}/.git`,
      [`${wt}|prefix`]: "",
      [`${wt}|head`]: "c0ffee0",
      "D:\\other|common": "D:/other/.git",
      "D:\\other|prefix": "",
      "D:\\other|head": "1234567",
    };
    const c = gitCheckouts(async (args, cwd) => {
      const kind = args.includes("--git-common-dir")
        ? "common"
        : args.includes("--show-prefix")
          ? "prefix"
          : "head";
      return answers[`${cwd}|${kind}`];
    }, WIN_ROOT);
    expect(await c.checkout(sub)).toEqual({ root: WIN_ROOT, head: "f00dbee" });
    expect(await c.checkout(wt)).toEqual({
      root: `${WIN_ROOT}/.claude/worktrees/feat`,
      head: "c0ffee0",
    });
    expect(await c.checkout("D:\\other")).toBeUndefined();
  });

  it("knows a Windows cwd is inside a C:/ root", () => {
    expect(isInsideRepo(WIN_CWD, WIN_ROOT)).toBe(true);
    expect(isInsideRepo("c:\\Users\\dev\\Desktop\\tasklane\\client", WIN_ROOT)).toBe(true);
    expect(isInsideRepo("C:\\Users\\dev\\Desktop\\tasklane-old", WIN_ROOT)).toBe(false);
    expect(isInsideRepo("D:\\Users\\dev\\Desktop\\tasklane", WIN_ROOT)).toBe(false);
  });

  it("finds Claude Code's project folder whatever the drive-letter case", () => {
    const slug = "C--Users-dev-Desktop-tasklane";
    expect(claudeProjectSlug(WIN_ROOT)).toBe(slug);
    expect(claudeProjectSlug(WIN_CWD)).toBe(slug);
    for (const dir of [slug, `c${slug.slice(1)}`, `${slug}-client`, `c${slug.slice(1)}-client`])
      expect(isProjectDirFor(dir, WIN_ROOT)).toBe(true);
    expect(isProjectDirFor(`D${slug.slice(1)}`, WIN_ROOT)).toBe(false);
    expect(isProjectDirFor(`${slug}x`, WIN_ROOT)).toBe(false);
    // POSIX slugs stay case-sensitive.
    expect(isProjectDirFor("-work-Widgets", "/work/widgets")).toBe(false);
    expect(isProjectDirFor("-work-widgets-pkg", "/work/widgets")).toBe(true);
  });

  it("the daemon publishes a session found in a lower-case c-- folder, worktree included", async () => {
    const wtRoot = `${WIN_ROOT}/.claude/worktrees/feat`;
    const wtCwd = `${WIN_CWD}\\.claude\\worktrees\\feat`.replace("C:", "c:");
    const projects = join(root, "projects");
    const sid = (c: string) => `${c.repeat(8)}-1111-4111-8111-111111111111`;
    const transcript = async (sessionId: string, cwd: string) => {
      const dir = join(projects, `c${claudeProjectSlug(cwd).slice(1)}`);
      await mkdir(dir, { recursive: true });
      const at = (sec: number, entry: Record<string, unknown>) =>
        `${JSON.stringify({ sessionId, cwd, gitBranch: "feat/x", timestamp: new Date(Date.now() + sec).toISOString(), ...entry })}\n`;
      await writeFile(
        join(dir, `${sessionId}.jsonl`),
        at(0, {
          type: "user",
          message: { role: "user", content: "Add status filters to the task list" },
        }) +
          at(1, {
            type: "assistant",
            message: {
              role: "assistant",
              stop_reason: "tool_use",
              content: [
                {
                  type: "tool_use",
                  id: "t1",
                  name: "Edit",
                  input: { file_path: `${cwd}\\server\\routes\\tasks.ts` },
                },
              ],
            },
          }),
      );
    };
    await transcript(sid("a"), WIN_CWD);
    await transcript(sid("b"), wtCwd);

    const now = Date.now();
    const remote = new MemoryRemote(() => now);
    const daemon = new Daemon({
      repoId: "github.com/acme/tasklane",
      repoRoot: WIN_ROOT,
      login: "winnie",
      transport: new MemoryTransport(remote),
      stateDir: join(root, "state"),
      projectsDir: projects,
      head: () => "abc1234",
      checkout: async (cwd) =>
        cwd === wtCwd ? { root: wtRoot, head: "c0ffee0" } : { root: WIN_ROOT, head: "abc1234" },
      checkoutRoots: async () => [WIN_ROOT, wtRoot],
      clock: () => now,
      random: () => 0.5,
      sleep: async () => {},
    });
    expect(await daemon.start()).toEqual({ ok: true });
    await daemon.tick();
    for (const id of ["winnie--aaaaaaaa", "winnie--bbbbbbbb"]) {
      const pushed = JSON.parse(remote.read(agentPath(id)) ?? "{}") as AgentCard;
      expect(pushed.files?.inProgress).toEqual([SHARED]);
    }
    await daemon.stop();
  });

  it("rejects an absolute Windows path as a claim glob", () => {
    for (const g of ["C:/Users/dev/tasklane/src/**", "c:/x", "D:", "src\\auth\\**"])
      expect(isValidClaimGlob(g)).toBe(false);
    expect(isValidClaimGlob("server/routes/**")).toBe(true);
  });
});
