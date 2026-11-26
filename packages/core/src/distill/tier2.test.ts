import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { createScrubber } from "../redact/redact.js";

import type { AgentEvent } from "../transcript/events.js";
import { buildTier1Card } from "./card.js";
import { foldEvents } from "./facts.js";
import { distillFacts } from "./pipeline.js";
import {
  anthropicSummarizer,
  buildTier2Input,
  TIER2_EDIT_TRIGGER,
  TIER2_MIN_INTERVAL_MS,
  TIER2_MODEL,
  Tier2Error,
  Tier2Scheduler,
  tier2CostUsd,
} from "./tier2.js";

// docs/ARCHITECTURE.md §2.2 Tier 2 (opt-in Haiku summaries, Week 4).

const T0 = Date.parse("2026-11-22T10:00:00Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const meta: AgentEvent = {
  kind: "session_meta",
  sessionId: "aaaaaaaa-1111",
  cwd: "/repo",
  gitBranch: "feat/x",
  ts: at(0),
};
const prompt = (text: string, s: number): AgentEvent => ({
  kind: "user_prompt",
  text,
  sidechain: false,
  ts: at(s),
});
const reply = (text: string, s: number): AgentEvent => ({
  kind: "assistant_text",
  text,
  sidechain: false,
  ts: at(s),
});

describe("tier 2: input", () => {
  it("is redacted and length-capped before it leaves the machine", () => {
    const facts = foldEvents([
      meta,
      prompt(`Deploy with AKIAIOSFODNN7EXAMPLE and mail ops@example.com ${"x".repeat(600)}`, 1),
      reply(`Done. ${"y".repeat(900)}`, 2),
      reply("Second reply", 3),
      reply("Third reply", 4),
      { kind: "tool_use", tool: "Bash", id: "b1", ts: at(5) },
      { kind: "tool_error", tool: "Bash", id: "b1", ts: at(6) },
    ]);
    const { scrub } = createScrubber();
    const input = buildTier2Input(facts, undefined, scrub);
    expect(input.recentPrompts[0]).toContain("[REDACTED:aws_access_key]");
    expect(input.recentPrompts[0]).toContain("[REDACTED:email]");
    expect(input.recentPrompts[0]?.length).toBeLessThanOrEqual(500);
    expect(input.recentReplies).toEqual(["Second reply", "Third reply"]); // last 2
    expect(input.recentToolErrors).toEqual(["Bash"]);
    expect(JSON.stringify(input)).not.toContain("AKIAIOSFODNN7EXAMPLE");
  });

  it("keeps sidechain replies out", () => {
    const facts = foldEvents([
      meta,
      { kind: "assistant_text", text: "subagent chatter", sidechain: true, ts: at(1) },
    ]);
    expect(facts.recentReplies).toEqual([]);
  });
});

describe("tier 2: on the card", () => {
  const facts = foldEvents([meta, prompt("Add refresh-token rotation to the auth middleware", 1)]);
  const ctx = { login: "dev", head: "abc1234", repoRoot: "/repo", now: new Date(T0 + 60_000) };

  it("replaces intent, summary, decisions and blockers, scrubbed and capped, and marks distillTier 2", () => {
    const out = distillFacts(facts, {
      ...ctx,
      tier2: {
        intent: "Rotate refresh tokens in the auth middleware. Then more.",
        summary: `Rotation done; tests failing on clock skew. Contact ops@example.com. ${"z".repeat(500)}`,
        decisions: ["Sliding expiry, not fixed window", "  ", "x".repeat(300), "4th", "5th"],
        blockers: ["Clock-skew tests"],
      },
    });
    if (!out.ok) throw new Error(out.reason);
    expect(out.card.meta.distillTier).toBe(2);
    expect(out.card.intent).toBe("Rotate refresh tokens in the auth middleware.");
    expect(out.card.summary).toContain("[REDACTED:email]");
    expect(out.card.summary.length).toBeLessThanOrEqual(400);
    expect(out.card.decisions).toHaveLength(3);
    expect(out.card.decisions[0]).toBe("Sliding expiry, not fixed window");
    expect(out.card.decisions.every((d) => d.length <= 120)).toBe(true);
    expect(out.card.blockers).toEqual(["Clock-skew tests"]);
  });

  it("falls back to Tier-1 fields for empty model output", () => {
    const card = buildTier1Card(facts, {
      ...ctx,
      tier2: { intent: " ", summary: "", decisions: [], blockers: [] },
    });
    expect(card.intent).toBe("Add refresh-token rotation to the auth middleware");
    expect(card.meta.distillTier).toBe(2);
    const tier1 = buildTier1Card(facts, ctx);
    expect(tier1.meta.distillTier).toBe(1);
  });
});

describe("tier 2: when to call", () => {
  it("needs a prompt first, then a new prompt, a plan change or 10 edits, at most every 3 minutes", () => {
    const s = new Tier2Scheduler();
    const base = foldEvents([meta]);
    expect(s.due(base, T0)).toBe(false);
    let f = foldEvents([prompt("Add refresh-token rotation to the auth middleware", 1)], base);
    expect(s.due(f, T0)).toBe(true);
    s.markRun(f, T0);
    f = foldEvents([prompt("Also handle the clock skew in the tests please", 2)], f);
    expect(s.due(f, T0 + TIER2_MIN_INTERVAL_MS - 1)).toBe(false); // 3-minute cap
    expect(s.due(f, T0 + TIER2_MIN_INTERVAL_MS)).toBe(true);
    s.markRun(f, T0 + TIER2_MIN_INTERVAL_MS);
    const later = T0 + 2 * TIER2_MIN_INTERVAL_MS;
    expect(s.due(f, later)).toBe(false); // nothing new
    const edits = Array.from(
      { length: TIER2_EDIT_TRIGGER - 1 },
      (_, i): AgentEvent => ({
        kind: "file_edit",
        path: `/repo/f${i}.ts`,
        tool: "Edit",
        ts: at(10 + i),
      }),
    );
    f = foldEvents(edits, f);
    expect(s.due(f, later)).toBe(false);
    f = foldEvents([{ kind: "file_edit", path: "/repo/last.ts", tool: "Edit", ts: at(30) }], f);
    expect(s.due(f, later)).toBe(true);
    s.markRun(f, later);
    f = foldEvents([{ kind: "todos", items: [{ text: "A", state: "pending" }], ts: at(40) }], f);
    expect(s.due(f, later + TIER2_MIN_INTERVAL_MS)).toBe(true);
  });

  it("runs once more after the agent's turn ends (its final reply), within the 3-minute cap", () => {
    const s = new Tier2Scheduler();
    let f = foldEvents([meta, prompt("Add refresh-token rotation to the auth middleware", 1)]);
    s.markRun(f, T0);
    f = foldEvents([{ kind: "turn_end", ts: at(60) }], f);
    expect(s.due(f, T0 + 60_000)).toBe(false); // the cap still holds
    expect(s.due(f, T0 + TIER2_MIN_INTERVAL_MS)).toBe(true);
    s.markRun(f, T0 + TIER2_MIN_INTERVAL_MS);
    expect(s.due(f, T0 + 3 * TIER2_MIN_INTERVAL_MS)).toBe(false); // once per turn end
  });

  it("prices calls at Claude Haiku 5.5 list rates", () => {
    expect(tier2CostUsd(1_000_000, 0)).toBeCloseTo(0.1);
    expect(tier2CostUsd(0, 1_000_000)).toBeCloseTo(0.5);
    expect(tier2CostUsd(2_000, 200)).toBeCloseTo(0.0003);
  });
});

describe("tier 2: the Anthropic call", () => {
  type Body = Record<string, unknown>;
  function client(respond: (body: Body, signal?: AbortSignal | null) => Promise<Response>) {
    const bodies: Body[] = [];
    const fetch: typeof globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Body;
      bodies.push(body);
      return respond(body, init?.signal);
    };
    return { anthropic: new Anthropic({ apiKey: "test-key-not-real", fetch }), bodies };
  }
  const message = (text: string, stop_reason = "end_turn") =>
    new Response(
      JSON.stringify({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: TIER2_MODEL,
        content: [{ type: "text", text }],
        stop_reason,
        stop_sequence: null,
        usage: { input_tokens: 1800, output_tokens: 150 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  const input = {
    previousCard: undefined,
    facts: { gitBranch: "main", tasks: [], files: [] },
    recentPrompts: ["Add rotation"],
    recentReplies: [],
    recentToolErrors: [],
  };
  const good = { intent: "Add rotation.", summary: "Started.", decisions: [], blockers: [] };

  it("asks Haiku for structured output at low effort, with no tool forcing, and returns usage", async () => {
    const { anthropic, bodies } = client(async () => message(JSON.stringify(good)));
    const r = await anthropicSummarizer({ client: anthropic }).summarize(input);
    expect(r).toEqual({ output: good, inputTokens: 1800, outputTokens: 150 });
    const body = bodies[0] as Body;
    expect(body.model).toBe("claude-haiku-5-5");
    expect(body.max_tokens).toBe(2000);
    expect(body).not.toHaveProperty("tool_choice");
    expect(body).not.toHaveProperty("tools");
    expect(body.output_config).toMatchObject({ effort: "low", format: { type: "json_schema" } });
    expect(String(body.system)).toContain(
      "No code, no commands, no URLs, no credentials, no personal data.",
    );
    expect(JSON.parse(String((body.messages as { content: string }[])[0]?.content))).toEqual(input);
  });

  it("treats a refusal, a cut-off answer or unparseable output as no result", async () => {
    for (const [res, msg] of [
      [message("", "refusal"), "refused"],
      [message('{"intent":', "max_tokens"), "ran out of tokens"],
    ] as const) {
      const { anthropic } = client(async () => res);
      await expect(anthropicSummarizer({ client: anthropic }).summarize(input)).rejects.toThrow(
        msg,
      );
    }
    const { anthropic } = client(async () => message('{"intent": 3}'));
    await expect(anthropicSummarizer({ client: anthropic }).summarize(input)).rejects.toThrow(
      "no parseable output",
    );
    expect(new Tier2Error("x").name).toBe("Tier2Error");
  });

  it("gives up after the timeout and never retries", async () => {
    const slow = client(
      (_b, signal) =>
        new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    const started = Date.now();
    await expect(
      anthropicSummarizer({ client: slow.anthropic, timeoutMs: 100 }).summarize(input),
    ).rejects.toBeDefined();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(slow.bodies).toHaveLength(1);

    const failing = client(async () => new Response("{}", { status: 529 }));
    await expect(
      anthropicSummarizer({ client: failing.anthropic }).summarize(input),
    ).rejects.toBeDefined();
    expect(failing.bodies).toHaveLength(1); // maxRetries: 0
  });

  it("checks credentials up front with one call that carries no session content", async () => {
    const check = async (respond: () => Promise<Response>) => {
      const urls: string[] = [];
      const fetch: typeof globalThis.fetch = async (url, init) => {
        urls.push(`${init?.method ?? "GET"} ${new URL(String(url)).pathname}`);
        expect(init?.body ?? undefined).toBeUndefined();
        return respond();
      };
      const anthropic = new Anthropic({ apiKey: "test-key-not-real", fetch });
      const r = await anthropicSummarizer({ client: anthropic, timeoutMs: 100 }).check?.();
      return { r, urls };
    };
    const json = (status: number) =>
      new Response(JSON.stringify({ type: "error", error: { type: "x", message: "x" } }), {
        status,
        headers: { "content-type": "application/json" },
      });
    const ok = await check(async () =>
      Response.json({ id: TIER2_MODEL, type: "model", display_name: "Haiku", created_at: "" }),
    );
    expect(ok).toEqual({ r: "ok", urls: [`GET /v1/models/${TIER2_MODEL}`] });
    expect((await check(async () => json(401))).r).toBe("no_credentials");
    expect((await check(async () => json(403))).r).toBe("no_credentials");
    expect((await check(async () => json(529))).r).toBe("unreachable");
    expect(
      (
        await check(async () => {
          throw new TypeError("fetch failed");
        })
      ).r,
    ).toBe("unreachable");
  });
});
