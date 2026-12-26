import { describe, expect, it } from "vitest";
import { buildTier1Card } from "./distill/card.js";
import { emptyFacts, foldEvents } from "./distill/facts.js";
import { distillFacts } from "./distill/pipeline.js";
import { buildTier2Input } from "./distill/tier2.js";
import { assertValidRedactConfig, redactText } from "./redact/redact.js";
import { AgentCard } from "./schema.js";
import { MemoryRemote, MemoryTransport } from "./sync/memory.js";
import { parseRemoteCard } from "./sync/merge.js";
import { Poller } from "./sync/poller.js";
import { Publisher } from "./sync/publisher.js";
import { TEAM_CONFIG_PATH } from "./sync/teamconfig.js";
import { agentPath } from "./sync/transport.js";
import { parseTranscriptLines } from "./transcript/claude-code.js";

// Regression tests for the Nov 2026 project review (docs/ARCHITECTURE.md,
// "Review fixes"). The end-to-end use-case scenarios are in scenarios.test.ts.

const T0 = Date.parse("2026-11-22T10:00:00Z");
const SID = "aaaaaaaa-1111-4111-8111-111111111111";
const ln = (sec: number, entry: Record<string, unknown>) =>
  JSON.stringify({
    sessionId: SID,
    cwd: "/r",
    gitBranch: "feat/x",
    timestamp: new Date(T0 + sec * 1000).toISOString(),
    ...entry,
  });
const user = (sec: number, content: unknown) =>
  ln(sec, { type: "user", message: { role: "user", content } });
const assistant = (sec: number, stop: string, content: unknown[]) =>
  ln(sec, { type: "assistant", message: { role: "assistant", stop_reason: stop, content } });
const facts = (lines: string[]) => foldEvents(parseTranscriptLines(lines).events);

describe("review: redaction", () => {
  it("redacts connection-URL passwords whatever follows the host", () => {
    for (const text of [
      "Connect to `postgres://admin:hunter2hunter2@localhost` and run it.",
      "postgres://admin:hunter2hunter2@10.0.0.5, then seed the db.",
      "amqp://guest:S3cr3tPassw0rd@rabbitmq; restart it",
      "redis://default:Tr0ub4dor&3@cache.example.com, ok",
    ]) {
      const out = redactText(text).text;
      expect(out).toContain("[REDACTED:url_credentials]@");
      expect(out).not.toMatch(/hunter2|S3cr3t|Tr0ub4dor/);
    }
    expect(redactText("https://host:443/@scope/pkg").text).toBe("https://host:443/@scope/pkg");
    // Security review: empty user, templated or encoded hosts.
    for (const text of [
      "redis://:hunter2pw@localhost:6379",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal shell-style placeholder
      "postgres://user:hunter2pw@${DB_HOST}/db",
      "https://u:hunter2pw@%68ost/x",
    ]) {
      expect(redactText(text).text).not.toContain("hunter2pw");
    }
    expect(redactText("http://localhost:3000 then mail a@b.com").text).toContain(
      "http://localhost:3000",
    );
  });

  it("ignores allowlist entries that are a rule's context (keywords, URL prefixes)", () => {
    const cfg = {
      allowlist: ["password", "clientSecret", "postgres://admin", "AKIAIOSFODNN7EXAMPLE"],
    };
    expect(redactText('send {"password": "Sup3rS3cretValue9"} now', cfg).text).not.toContain(
      "Sup3rS3cretValue9",
    );
    expect(redactText("Set clientSecret: Sup3rS3cretValue9 now", cfg).text).not.toContain(
      "Sup3rS3cretValue9",
    );
    expect(redactText("postgres://admin:Sup3rS3cretValue9@localhost", cfg).text).not.toContain(
      "Sup3rS3cretValue9",
    );
    expect(redactText("key AKIAIOSFODNN7EXAMPLE stays", cfg).text).toContain(
      "AKIAIOSFODNN7EXAMPLE",
    );
    // Security review: a rule's literal anchor, or a keyword the rule knows, can't be allowlisted.
    const pem =
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAfakefakefake\n-----END RSA PRIVATE KEY-----";
    for (const allowlist of [["-----BEGIN"], ["KEY-----"], ["-----BEGIN", "KEY-----"]]) {
      expect(redactText(pem, { allowlist }).text).toContain("[REDACTED:private_key]");
    }
    expect(
      redactText("postgres://svc-admin:hunter2pw@host/db", { allowlist: ["//svc-admin"] }).text,
    ).not.toContain("hunter2pw");
    for (const [entry, text] of [
      ["my_private_key", "my_private_key: abcdEFGH1234zzzz"],
      ["mysql_pwd", '"mysql_pwd": "hunter2hunter2"'],
      ["access_key", "x access_key: AbCd1234EfGh5678"],
    ] as const) {
      expect(redactText(text, { allowlist: [entry] }).text).toContain(
        "[REDACTED:secret_assignment]",
      );
    }
  });

  it("rejects team patterns built from chains of optional or bounded quantifiers", () => {
    for (const p of [
      `${".?".repeat(90)}\\x01`,
      "[a-z ]{0,16}[a-z ]{0,16}[a-z ]{0,16}x",
      "a?b?c?d",
    ]) {
      expect(() => assertValidRedactConfig({ extraPatterns: [p] })).toThrow();
    }
    for (const p of ["ACME-\\d+", "foo_[0-9]{4}", "corp_[+*]\\*?x+"]) {
      expect(() => assertValidRedactConfig({ extraPatterns: [p] })).not.toThrow();
    }
  });

  it("a cap that cuts away a value's context doesn't block the card", () => {
    const f = {
      ...emptyFacts(),
      sessionId: SID,
      cwd: "/r",
      lastEventAt: new Date(T0).toISOString(),
      tasks: [
        {
          text: "Refactor the client so it is constructed with token: createGithubTokenProvider everywhere",
          state: "pending" as const,
        },
        { text: "​", state: "pending" as const },
      ],
    };
    const out = distillFacts(f, {
      login: "dev",
      head: "abc1234",
      repoRoot: "/r",
      now: new Date(T0 + 60_000),
      notes: [{ to: "*", text: "​​", at: new Date(T0).toISOString() }],
    });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.card.tasks).toHaveLength(1); // the zero-width task is dropped, not a schema failure
    expect(out.card.notes).toEqual([]);
  });
});

describe("review: status and plan accuracy", () => {
  it("the desktop app's wrap_up completes the step in progress", () => {
    const f = facts([
      user(0, "Set up the release pipeline for the CLI package please"),
      assistant(1, "tool_use", [
        {
          type: "tool_use",
          id: "p1",
          name: "mcp__ccd_turn__update_plan",
          input: {
            items: [
              { content: "Build", status: "completed" },
              { content: "Publish", status: "in_progress" },
            ],
          },
        },
      ]),
      assistant(2, "tool_use", [
        { type: "tool_use", id: "w1", name: "mcp__ccd_turn__wrap_up", input: { recap: "done" } },
      ]),
    ]);
    expect(f.tasks.map((t) => t.state)).toEqual(["done", "done"]);
  });

  it("an interrupt or a stop sequence ends the turn; a local slash command doesn't restart it", () => {
    const now = new Date(T0 + 60_000);
    const interrupted = facts([
      user(0, "Refactor the billing module into smaller files"),
      assistant(1, "tool_use", [
        { type: "tool_use", id: "x1", name: "Bash", input: { command: "ls" } },
      ]),
      user(5, [{ type: "text", text: "[Request interrupted by user]" }]),
    ]);
    expect(buildTier1Card(interrupted, { login: "dev", head: "abc1234", now }).status).toBe(
      "waiting_on_user",
    );
    const stopSeq = facts([
      user(0, "Refactor the billing module into smaller files"),
      assistant(1, "stop_sequence", [{ type: "text", text: "Done." }]),
    ]);
    expect(buildTier1Card(stopSeq, { login: "dev", head: "abc1234", now }).status).toBe(
      "waiting_on_user",
    );
    const slash = facts([
      user(0, "Refactor the billing module into smaller files"),
      assistant(1, "end_turn", [{ type: "text", text: "Done." }]),
      user(10, "<command-name>/cost</command-name><command-message>cost</command-message>"),
      user(11, "<local-command-stdout>Total cost: $0.10</local-command-stdout>"),
    ]);
    expect(buildTier1Card(slash, { login: "dev", head: "abc1234", now }).status).toBe(
      "waiting_on_user",
    );
  });

  it("an ended card drops its claims and lists nothing as in progress", () => {
    const f = facts([
      user(0, "Refactor the billing module into smaller files"),
      assistant(1, "tool_use", [
        { type: "tool_use", id: "e1", name: "Edit", input: { file_path: "/r/src/a.ts" } },
      ]),
    ]);
    const claim = {
      glob: "src/**",
      since: new Date(T0).toISOString(),
      until: new Date(T0 + 2 * 3600_000).toISOString(),
    };
    const working = buildTier1Card(f, {
      login: "dev",
      head: "abc1234",
      now: new Date(T0 + 60_000),
      claims: [claim],
    });
    expect(working.claims).toHaveLength(1);
    expect(working.files.inProgress).toEqual(["src/a.ts"]);
    const ended = buildTier1Card(f, {
      login: "dev",
      head: "abc1234",
      now: new Date(T0 + 31 * 60_000),
      claims: [claim],
    });
    expect(ended.status).toBe("ended");
    expect(ended.claims).toEqual([]);
    expect(ended.files.inProgress).toEqual([]);
  });
});

describe("review: Tier-2 input", () => {
  it("leaves out replies from a turn that read teammates' cards (echo filter)", () => {
    const f = facts([
      user(0, "What are my teammates' agents working on in this repository?"),
      assistant(1, "tool_use", [
        { type: "tool_use", id: "m1", name: "mcp__als__get_team_status", input: {} },
      ]),
      user(2, [{ type: "tool_result", tool_use_id: "m1", content: "alice: Stripe v3" }]),
      assistant(3, "end_turn", [
        { type: "text", text: "Alice's agent is migrating webhooks to Stripe v3." },
      ]),
      user(10, "Now add retry logic to our own invoice sender please"),
      assistant(11, "end_turn", [{ type: "text", text: "Added retries to the invoice sender." }]),
    ]);
    expect(f.recentReplies).toEqual(["Added retries to the invoice sender."]);
    const input = buildTier2Input(f, undefined, (s) => s, []);
    expect(JSON.stringify(input)).not.toContain("Stripe");
  });

  it("sends the pending work of a long plan, not just its first 12 tasks", () => {
    const f = {
      ...emptyFacts(),
      tasks: Array.from({ length: 15 }, (_, i) => ({
        text: `Step ${i + 1}`,
        state: i < 12 ? ("done" as const) : ("pending" as const),
      })),
    };
    const input = buildTier2Input(f, undefined, (s) => s, []);
    const tasks = (input as { facts: { tasks: { state: string }[] } }).facts.tasks;
    expect(tasks.filter((t) => t.state === "pending")).toHaveLength(3);
  });
});

describe("review: sync", () => {
  const card = (claims: AgentCard["claims"]) =>
    JSON.stringify({
      v: 1,
      agentId: "mallory--00000001",
      owner: { login: "mallory" },
      tool: "claude-code",
      seq: 1,
      updatedAt: new Date(T0).toISOString(),
      status: "active",
      git: { branch: "main", head: "abc1234" },
      intent: "",
      summary: "",
      tasks: [],
      files: { modified: [], inProgress: [] },
      claims,
      decisions: [],
      blockers: [],
      notes: [],
      meta: { distillTier: 1, redactions: 0, engine: "0.1.0" },
    } satisfies AgentCard);

  it("drops forged or implausible claims from remote cards", () => {
    const ok = {
      glob: "src/**",
      since: new Date(T0).toISOString(),
      until: new Date(T0 + 3600_000).toISOString(),
    };
    const forever = { glob: "**", since: "2000-01-01T00:00:00Z", until: "2099-01-01T00:00:00Z" };
    const future = {
      ...ok,
      since: new Date(T0 + 3600_000).toISOString(),
      until: new Date(T0 + 7200_000).toISOString(),
    };
    const badGlob = { ...ok, glob: "../etc/**" };
    const r = parseRemoteCard(agentPath("mallory--00000001"), card([ok, forever, future, badGlob]));
    expect(r.ok && r.card.claims).toEqual([ok]);
  });

  it("deleting an invalid team config unblocks pushes even on a quiet branch", async () => {
    const now = T0;
    const remote = new MemoryRemote(() => now);
    remote.commit(TEAM_CONFIG_PATH, JSON.stringify({ v: 1, extraPatterns: ["(a+)+"] }));
    const poller = new Poller({ transport: new MemoryTransport(remote), clock: () => now });
    await poller.poll();
    expect(poller.teamConfig.kind).toBe("invalid");
    remote.remove(TEAM_CONFIG_PATH);
    for (let i = 0; i < 4; i++) await poller.poll(); // nothing else commits
    expect(poller.teamConfig.kind).toBe("none");
  });

  it("re-pushes our card when it vanished, even on a quiet branch", async () => {
    let now = T0;
    const remote = new MemoryRemote(() => now);
    const transport = new MemoryTransport(remote);
    const id = "alice--aaaaaaaa";
    const pub = new Publisher({
      transport,
      agentId: id,
      clock: () => now,
      sleep: async () => {},
      render: (seq, at) => {
        const json = card([]).replaceAll("mallory--00000001", id).replace('"mallory"', '"alice"');
        const c = { ...JSON.parse(json), seq, updatedAt: at.toISOString() };
        return { ok: true, card: c, json: JSON.stringify(c) };
      },
    });
    const poller = new Poller({
      transport,
      clock: () => now,
      ownAgentIds: () => [id],
      onOwnFile: (_id, sha) => pub.reconcile(sha),
    });
    await pub.tick();
    await poller.poll();
    remote.remove(agentPath(id)); // a branch cleanup removes our card
    for (let i = 0; i < 3; i++) {
      now += 20_000;
      await poller.poll();
      await pub.tick();
    }
    expect(remote.read(agentPath(id))).toBeDefined();
  });
});

describe("review: worktrees and the card's commit", () => {
  it("gitCheckouts accepts worktrees of this repo, keeps the cwd's spelling, and rejects other repos", async () => {
    const answers: Record<string, string> = {
      "/repo|rev-parse --path-format=absolute --git-common-dir": "/private/repo/.git",
      "/repo/.claude/worktrees/feat/src|rev-parse --path-format=absolute --git-common-dir":
        "/private/repo/.git",
      "/repo/.claude/worktrees/feat/src|rev-parse --show-prefix": "src/",
      "/repo/.claude/worktrees/feat/src|rev-parse --short HEAD": "f00dbee",
      "/other|rev-parse --path-format=absolute --git-common-dir": "/other/.git",
      "/other|rev-parse --show-prefix": "",
      "/other|rev-parse --short HEAD": "1234567",
      "/repo|worktree list --porcelain":
        "worktree /repo\nHEAD abc\nbranch refs/heads/main\n\nworktree /repo-feature\nHEAD def\n",
    };
    const { gitCheckouts } = await import("./daemon/checkout.js");
    const c = gitCheckouts(async (args, cwd) => answers[`${cwd}|${args.join(" ")}`], "/repo");
    expect(await c.checkout("/repo/.claude/worktrees/feat/src")).toEqual({
      root: "/repo/.claude/worktrees/feat",
      head: "f00dbee",
    });
    expect(await c.checkout("/other")).toBeUndefined();
    expect(await c.checkoutRoots()).toEqual(["/repo", "/repo-feature"]);
  });

  it("a worktree session publishes paths relative to its own root and its own HEAD, frozen once it finishes", async () => {
    const { mkdtemp, rm, writeFile, appendFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { Daemon } = await import("./daemon/daemon.js");
    const dir = await mkdtemp(join(tmpdir(), "als-wt-"));
    try {
      const wt = "/work/widgets/.claude/worktrees/feat";
      const at = (sec: number, entry: Record<string, unknown>) =>
        `${JSON.stringify({ sessionId: SID, cwd: wt, gitBranch: "feat/wt", timestamp: new Date(T0 + sec * 1000).toISOString(), ...entry })}\n`;
      const file = join(dir, `${SID}.jsonl`);
      await writeFile(
        file,
        at(0, {
          type: "user",
          message: { role: "user", content: "Add retries to the webhook sender in the worktree" },
        }) +
          at(1, {
            type: "assistant",
            message: {
              role: "assistant",
              stop_reason: "tool_use",
              content: [
                {
                  type: "tool_use",
                  id: "e1",
                  name: "Edit",
                  input: { file_path: `${wt}/src/hooks.ts` },
                },
              ],
            },
          }),
      );
      let now = T0 + 2000;
      let wtHead = "f00dbee";
      const remote = new MemoryRemote(() => now);
      const daemon = new Daemon({
        repoId: "github.com/acme/widgets",
        repoRoot: "/work/widgets",
        login: "alice",
        transport: new MemoryTransport(remote),
        stateDir: join(dir, "state"),
        projectsDir: join(dir, "projects"),
        sessionFiles: [file],
        head: () => "0a0a0a0", // the daemon checkout's HEAD (main)
        checkout: async (cwd) => (cwd.startsWith(wt) ? { root: wt, head: wtHead } : undefined),
        clock: () => now,
        random: () => 0.5,
        sleep: async () => {},
      });
      await daemon.start();
      await daemon.tick();
      const first = AgentCard.parse(JSON.parse(remote.read(agentPath("alice--aaaaaaaa")) ?? "{}"));
      expect(first.files.inProgress).toEqual(["src/hooks.ts"]);
      expect(first.git).toEqual({ branch: "feat/wt", head: "f00dbee" });

      // The agent finishes; then the user checks out something else in that worktree.
      await appendFile(
        file,
        at(5, {
          type: "assistant",
          message: {
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Done." }],
          },
        }),
      );
      now += 1000;
      await daemon.tick(); // renders "waiting_on_user" with the working head
      wtHead = "0dd0dd0";
      for (let s = 0; s < 60; s++) {
        now += 1000;
        await daemon.tick();
      }
      const later = AgentCard.parse(JSON.parse(remote.read(agentPath("alice--aaaaaaaa")) ?? "{}"));
      expect(later.status).toBe("waiting_on_user");
      expect(later.git.head).toBe("f00dbee");
      await daemon.stop();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
