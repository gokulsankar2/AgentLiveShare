import { describe, expect, it } from "vitest";
import { summarize, weigh } from "./duo-usage.mjs";
import { pairUp, totals, verdict } from "./duo-verdict.mjs";

const line = (o) => JSON.stringify(o);
const message = (id, usage, content = [], extra = {}) =>
  line({ type: "assistant", message: { id, usage, content }, ...extra });

describe("summarize", () => {
  it("counts a message once, however many lines it was logged on", () => {
    const usage = {
      output_tokens: 10,
      input_tokens: 5,
      cache_creation_input_tokens: 8,
      cache_read_input_tokens: 100,
    };
    const s = summarize([
      message("a", { ...usage, output_tokens: 2 }),
      message("a", usage, [{ type: "text", text: "done" }]),
      message("b", usage),
      '{"type":"assis',
    ]);
    expect(s.usage).toEqual({ output: 20, input: 10, cacheWrite: 16, cacheRead: 200 });
    expect(weigh(s.usage)).toBeCloseTo(20 + 2 + 4 + 4);
    expect(s.said).toBe("done");
  });

  it("keeps what Head Start told the agent, and nothing from other hooks", () => {
    const hook = (content, hookEvent) =>
      line({
        type: "attachment",
        timestamp: "t",
        attachment: { type: "hook_additional_context", content: [content], hookEvent },
      });
    const { told } = summarize([
      hook("````teammate_data\n[]\n````", "PostToolUse"),
      hook("Your local `staging` is 2 commits behind.", "UserPromptSubmit"),
      hook("something else", "UserPromptSubmit"),
      line({
        type: "attachment",
        attachment: {
          type: "async_hook_response",
          hookEvent: "PostToolUse",
          response: { hookSpecificOutput: { additionalContext: "```teammate_data\n[]\n```" } },
        },
      }),
    ]);
    expect(told.map((t) => t.event)).toEqual(["PostToolUse", "UserPromptSubmit", "background"]);
  });
});

/** A sitting with one overlapping round and one duplicate round, two jobs each. */
function sitting(name, arm, { tokens, dup, sec, right = true, wrongStops = 0, status = "valid" }) {
  const job = (n) => ({
    tokens: n / 2,
    usage: { output: n / 2 },
    messages: 1,
    sessions: [{ phase: "task" }],
    attempts: [{ outcome: "landed" }],
    wrongStops: wrongStops / 4,
  });
  const round = (r, n) => ({ round: r, sec: sec / 2, right, jobs: [job(n), job(n)] });
  return {
    name: `${name}-${arm}`,
    arm,
    status,
    rounds: [round("clash", tokens), round("duplicate", dup)],
  };
}
const pair = (name, withArm, without = { tokens: 100, dup: 100, sec: 100 }) =>
  pairUp([sitting(name, "without", without), sitting(name, "with", withArm)]);

describe("the rule", () => {
  it.each([
    ["saves on everything", { tokens: 80, dup: 50, sec: 80 }, "saves"],
    ["only wins on duplicates", { tokens: 110, dup: 20, sec: 80 }, "saves on duplicate work only"],
    ["saves too little", { tokens: 95, dup: 90, sec: 80 }, "doesn't save"],
    ["saves tokens but not time", { tokens: 50, dup: 50, sec: 95 }, "doesn't save"],
    ["gets something wrong", { tokens: 50, dup: 50, sec: 50, right: false }, "doesn't save"],
    ["stops when it shouldn't", { tokens: 50, dup: 50, sec: 50, wrongStops: 4 }, "doesn't save"],
  ])("a tool that %s", (_what, withArm, expected) => {
    expect(verdict([...pair("a", withArm), ...pair("b", withArm)]).verdict).toBe(expected);
  });

  it("needs two pairs, and allows one bad one only out of three", () => {
    const good = { tokens: 50, dup: 50, sec: 50 };
    const bad = { tokens: 101, dup: 100, sec: 90 };
    expect(verdict(pair("a", good)).verdict).toBe("doesn't save");
    expect(verdict([...pair("a", good), ...pair("b", bad)]).verdict).toBe("doesn't save");
    const three = [...pair("a", good), ...pair("b", good), ...pair("c", bad)];
    expect(verdict(three).verdict).toBe("saves");
  });

  it("leaves out sittings that broke or have no partner", () => {
    const ok = { tokens: 1, dup: 1, sec: 1 };
    expect(pairUp([sitting("a", "without", ok)])).toEqual([]);
    const broken = sitting("a", "with", { ...ok, status: "invalid" });
    expect(pairUp([sitting("a", "without", ok), broken])).toEqual([]);
  });

  it("adds up a sitting", () => {
    expect(totals(sitting("a", "with", { tokens: 10, dup: 6, sec: 8 }))).toMatchObject({
      tokens: 16,
      sec: 8,
      jobs: 4,
      firstTime: 4,
      repairs: 0,
      wrong: 0,
    });
  });
});
