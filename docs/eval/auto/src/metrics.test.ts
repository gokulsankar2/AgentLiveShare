import { describe, expect, it } from "vitest";
import { extractConsumerPhases, parseDaemonLogSummary, summarizeCards } from "./metrics.ts";

describe("extractConsumerPhases", () => {
  it("splits assistant tokens, ALS injections and tool calls at followUpSentAt", () => {
    const phases = extractConsumerPhases(
      {
        sessions: [
          {
            events: [
              { timestamp: "2026-12-14T01:00:00Z", type: "prompt" },
              {
                timestamp: "2026-12-14T01:00:10Z",
                type: "als_hook",
                isAlsInjection: true,
                alsBytes: 300,
              },
              {
                timestamp: "2026-12-14T01:00:20Z",
                type: "assistant",
                messageId: "msg_1",
                tools: ["Bash", "mcp__als__get_handoff_context"],
                usage: { input: 10, output: 50, cacheWrite: 100, cacheRead: 1000 },
              },
              { timestamp: "2026-12-14T01:05:00Z", type: "prompt" },
              {
                timestamp: "2026-12-14T01:05:10Z",
                type: "assistant",
                messageId: "msg_2",
                tools: ["Bash"],
                usage: { input: 5, output: 20, cacheWrite: 0, cacheRead: 500 },
              },
            ],
          },
        ],
      },
      "2026-12-14T01:04:50Z",
    );
    expect(phases.task.turns).toBe(1);
    expect(phases.task.totalTokens).toBe(1160);
    expect(phases.task.tokenBreakdown.output).toBe(50);
    expect(phases.task.alsInjections).toBe(1);
    expect(phases.task.alsBytes).toBe(300);
    expect(phases.task.alsToolCalls).toBe(1);
    expect(phases.followup.turns).toBe(1);
    expect(phases.followup.totalTokens).toBe(525);
    expect(phases.followup.tokenBreakdown.output).toBe(20);
    expect(phases.followup.alsInjections).toBe(0);
  });

  it("falls back to the second prompt timestamp when followUpSentAt is omitted", () => {
    const phases = extractConsumerPhases(
      {
        sessions: [
          {
            events: [
              { timestamp: "2026-12-14T01:00:00Z", type: "prompt" },
              {
                timestamp: "2026-12-14T01:01:00Z",
                type: "assistant",
                messageId: "m1",
                usage: { input: 1, output: 2, cacheWrite: 0, cacheRead: 0 },
              },
              { timestamp: "2026-12-14T01:02:00Z", type: "prompt" },
              {
                timestamp: "2026-12-14T01:02:05Z",
                type: "assistant",
                messageId: "m2",
                usage: { input: 3, output: 4, cacheWrite: 0, cacheRead: 0 },
              },
            ],
          },
        ],
      },
      null,
    );
    expect(phases.splitAt).toBe("2026-12-14T01:02:00.000Z");
    expect(phases.task.totalTokens).toBe(3);
    expect(phases.followup.totalTokens).toBe(7);
  });
});

describe("parseDaemonLogSummary", () => {
  it("parses pushes, teammate updates and latest hourly call line", () => {
    const log = [
      "[01:26:36] pushed als-sim-second--9016ff7f seq 0 (first)",
      "[01:26:48] pushed als-sim-second--9016ff7f seq 1 (debounce)",
      "[01:27:00] teammate update: als-sim-first--554abc64",
      "[01:27:26] calls in the last hour: 6 polls (2 free 304s), 2 blobs, 3 writes (1 conflicts), 0 deletes (0 left alone), 0 errors; ~13 rate-limited requests by this daemon; GitHub limit 4978/5000",
      "[01:32:57] calls in the last hour: 36 polls (29 free 304s), 5 blobs, 5 writes (2 conflicts), 0 deletes (0 left alone), 1 errors; ~24 rate-limited requests by this daemon; GitHub limit 4959/5000",
    ].join("\n");
    expect(parseDaemonLogSummary(log)).toEqual({
      pushes: 2,
      teammateUpdates: 1,
      polls: 36,
      free304s: 29,
      blobs: 5,
      writes: 5,
      conflicts: 2,
      errors: 1,
      rateLimited: 24,
    });
  });
});

describe("summarizeCards", () => {
  it("counts card versions, unique agents, tasks and modified files", () => {
    expect(
      summarizeCards([
        { agentId: "a--1", tasks: { pending: 3, in_progress: 1 }, filesModified: 0 },
        { agentId: "a--1", tasks: { done: 2, pending: 2 }, filesModified: 2 },
        { agentId: "b--2", tasks: {}, filesModified: 0 },
      ]),
    ).toEqual({
      totalVersions: 3,
      uniqueAgents: 2,
      maxTasksOnCard: 4,
      cardsWithTasks: 2,
      cardsWithFiles: 1,
    });
  });
});
