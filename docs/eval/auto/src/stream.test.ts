import { describe, expect, it } from "vitest";
import { applyStreamLine, initialStreamState } from "./stream.ts";

const feed = (lines: string[]) => lines.reduce(applyStreamLine, initialStreamState());
const j = (o: unknown) => JSON.stringify(o);

describe("applyStreamLine", () => {
  it("reads the init line", () => {
    const s = feed([
      j({
        type: "system",
        subtype: "init",
        session_id: "s1",
        model: "claude-sonnet-5-5",
        claude_code_version: "2.1.337",
      }),
    ]);
    expect(s).toMatchObject({
      sessionId: "s1",
      model: "claude-sonnet-5-5",
      claudeVersion: "2.1.337",
    });
  });

  it("counts a message split over several lines once", () => {
    const part = (c: unknown) =>
      j({
        type: "assistant",
        session_id: "s1",
        message: { id: "m1", model: "claude-sonnet-5-5", content: [c] },
      });
    const s = feed([
      part({ type: "text", text: "hi" }),
      part({ type: "tool_use", name: "Bash", input: {} }),
      j({ type: "assistant", message: { id: "m2", content: [] } }),
      j({ type: "assistant", uuid: "u3", message: { content: [] } }),
      j({ type: "user", message: {} }),
    ]);
    expect(s.assistantTurns).toBe(3);
    expect(s.assistantMessageIds).toEqual(["m1", "m2", "u3"]);
  });

  it("ignores synthetic model", () => {
    const s = feed([
      j({ type: "assistant", message: { id: "m1", model: "claude-sonnet-5-5", content: [] } }),
      j({ type: "assistant", message: { id: "m2", model: "<synthetic>", content: [] } }),
    ]);
    expect(s.model).toBe("claude-sonnet-5-5");
  });

  it("detects api errors and rate limits", () => {
    let s = feed([
      j({
        type: "assistant",
        error: "authentication_failed",
        is_api_error_message: true,
        message: { id: "e1" },
      }),
    ]);
    expect(s.apiErrors).toEqual(["authentication_failed"]);
    expect(s.rateLimited).toBe(false);
    s = applyStreamLine(s, j({ type: "assistant", error: "rate_limit", message: { id: "e2" } }));
    expect(s.rateLimited).toBe(true);
    s = feed([
      j({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        terminal_reason: "Usage limit reached",
      }),
    ]);
    expect(s.rateLimited).toBe(true);
  });

  it("caps api errors at 20", () => {
    const lines = Array.from({ length: 30 }, (_, i) =>
      j({ type: "assistant", error: "x", message: { id: `m${i}` } }),
    );
    expect(feed(lines).apiErrors).toHaveLength(20);
  });

  it("parses results", () => {
    let s = feed([
      j({
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 7,
        total_cost_usd: 1.23,
        duration_ms: 4000,
        session_id: "s1",
      }),
    ]);
    expect(s.result).toEqual({
      subtype: "success",
      isError: false,
      numTurns: 7,
      costUsd: 1.23,
      durationMs: 4000,
      terminalReason: null,
    });
    s = feed([
      j({ type: "result", subtype: "error_max_budget_usd", is_error: true, total_cost_usd: 15.5 }),
    ]);
    expect(s.result).toMatchObject({
      subtype: "error_max_budget_usd",
      isError: true,
      costUsd: 15.5,
      numTurns: null,
    });
  });

  it("counts junk lines and ignores blanks", () => {
    const s = feed(["", "  ", "not json", "[1,2]", "42", j({ type: "weird" })]);
    expect(s.badLines).toBe(3);
    expect(s.assistantTurns).toBe(0);
  });

  it("is pure and never retains message text", () => {
    const secret = "AKIAIOSFODNN7EXAMPLE";
    const before = initialStreamState();
    const s = applyStreamLine(
      before,
      j({
        type: "assistant",
        message: {
          id: "m1",
          content: [
            { type: "text", text: secret },
            { type: "tool_use", input: { cmd: secret } },
          ],
        },
      }),
    );
    expect(JSON.stringify(s)).not.toContain(secret);
    expect(before.assistantTurns).toBe(0);
  });
});

describe("rate_limit_event", () => {
  const ev = (five: number, seven: number, status = "allowed") =>
    JSON.stringify({
      type: "rate_limit_event",
      rate_limit_info: {
        status,
        unifiedWindows: {
          five_hour: { utilization: five, status },
          seven_day: { utilization: seven, status: "allowed" },
        },
      },
    });
  it("tracks first and last utilization", () => {
    const s = [ev(0.29, 0.48), ev(0.35, 0.49)].reduce(applyStreamLine, initialStreamState());
    expect(s.planUsage).toEqual({
      firstFiveHour: 0.29,
      firstSevenDay: 0.48,
      lastFiveHour: 0.35,
      lastSevenDay: 0.49,
      fiveHourResetsAt: null,
      sevenDayResetsAt: null,
    });
    expect(s.rateLimited).toBe(false);
  });
  it("parses resetsAt timestamps from rate_limit_event", () => {
    const s = applyStreamLine(
      initialStreamState(),
      JSON.stringify({
        type: "rate_limit_event",
        rate_limit_info: {
          status: "allowed",
          resetsAt: 1797228000,
          unifiedWindows: {
            five_hour: { utilization: 0.95, resetsAt: 1797228000, status: "allowed" },
            seven_day: { utilization: 0.78, resetsAt: "2026-12-18T00:00:00Z", status: "allowed" },
          },
        },
      }),
    );
    expect(s.planUsage.fiveHourResetsAt).toBe(new Date(1797228000 * 1000).toISOString());
    expect(s.planUsage.sevenDayResetsAt).toBe("2026-12-18T00:00:00.000Z");
  });
  it("allowed_warning is not a rate limit, rejected is", () => {
    expect(applyStreamLine(initialStreamState(), ev(0.9, 0.5, "allowed_warning")).rateLimited).toBe(
      false,
    );
    expect(applyStreamLine(initialStreamState(), ev(1, 0.5, "rejected")).rateLimited).toBe(true);
  });
});

describe("output tokens", () => {
  const result = (n?: number) =>
    JSON.stringify({
      type: "result",
      subtype: "success",
      ...(n === undefined ? {} : { usage: { output_tokens: n } }),
    });

  it("adds usage.output_tokens over every result event, and leaves it out when none has it", () => {
    const state = [result(10), result(5), result()].reduce(applyStreamLine, initialStreamState());
    expect(state.result?.outputTokens).toBe(15);
    expect(applyStreamLine(initialStreamState(), result()).result).not.toHaveProperty(
      "outputTokens",
    );
  });
});
