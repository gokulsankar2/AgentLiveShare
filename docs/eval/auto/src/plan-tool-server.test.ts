import { TODO_TOOLS } from "@als/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createPlanServer,
  PLAN_INSTRUCTIONS,
  PLAN_SERVER_NAME,
  UPDATE_PLAN_USAGE,
  updatePlanReply,
  updatePlanSchema,
  wrapUpSchema,
} from "./plan-tool-server.ts";

const UPDATE_PLAN_TOOL: string = "mcp__ccd_turn__update_plan";
const updatePlan = z.object(updatePlanSchema).strict();
const wrapUp = z.object(wrapUpSchema).strict();

describe("stub plan tool", () => {
  it("registers under the server name ALS maps", () => {
    expect(PLAN_SERVER_NAME).toBe("ccd_turn");
    expect(Object.hasOwn(TODO_TOOLS, `mcp__${PLAN_SERVER_NAME}__update_plan`)).toBe(true);
    expect(Object.hasOwn(TODO_TOOLS, `mcp__${PLAN_SERVER_NAME}__wrap_up`)).toBe(true);
  });

  it("accepts every input shape ALS's update_plan parser reads, and ALS turns it into tasks", () => {
    const full = {
      intro: "Adding columns.",
      items: [
        { content: "Add Column type", status: "in_progress" },
        { content: "Update routes", status: "pending" },
        { content: "Read spec", status: "completed" },
      ],
    };
    expect(updatePlan.parse(full)).toEqual(full);
    const parse = TODO_TOOLS[UPDATE_PLAN_TOOL];
    const tasks = parse?.(full, []) ?? [];
    expect(tasks.map((t) => t.state)).toEqual(["in_progress", "pending", "done"]);
    const advanced = parse?.(updatePlan.parse({ advance: true }), tasks);
    expect(advanced?.map((t) => t.state)).toEqual(["done", "in_progress", "done"]);
    expect(updatePlan.parse({ done: [1], start: 2 })).toEqual({ done: [1], start: 2 });
  });

  it("rejects malformed input", () => {
    expect(() => updatePlan.parse({ items: [{ content: "x", status: "doing" }] })).toThrow();
    expect(() => updatePlan.parse({ items: [] })).toThrow();
    expect(() => updatePlan.parse({ start: 0 })).toThrow();
    expect(() => wrapUp.parse({})).toThrow();
  });

  it("acknowledges without echoing the plan text back", () => {
    expect(updatePlanReply({ items: [{ content: "secret step" }, {}] })).toBe(
      "Plan shown (2 steps).",
    );
    expect(updatePlanReply({ advance: true })).toBe("Plan updated.");
    expect(updatePlanReply({ done: [1] })).toBe("Plan updated.");
    expect(updatePlanReply({})).toBe(UPDATE_PLAN_USAGE);
  });

  it("teaches the exact shape when a call carries nothing ALS can read", async () => {
    // What the agents sent in auto-20261213-052750; zod strips the unknown key, leaving {}.
    const stripped = updatePlan
      .strip()
      .parse({ plan: '[{"step":"Explore","status":"in_progress"}]' });
    expect(updatePlanReply(stripped)).toBe(UPDATE_PLAN_USAGE);
    // The example in the error is itself valid input that ALS turns into tasks.
    const example = JSON.parse(
      UPDATE_PLAN_USAGE.slice(
        UPDATE_PLAN_USAGE.indexOf('{"items"'),
        UPDATE_PLAN_USAGE.indexOf("]}") + 2,
      ),
    );
    const tasks = TODO_TOOLS[UPDATE_PLAN_TOOL]?.(updatePlan.parse(example), []);
    expect(tasks?.map((t) => t.state)).toEqual(["in_progress", "pending"]);
  });

  it("returns isError for an empty call over a real MCP client", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([createPlanServer().connect(a), client.connect(b)]);
    const bad = await client.callTool({ name: "update_plan", arguments: {} });
    expect(bad.isError).toBe(true);
    const good = await client.callTool({
      name: "update_plan",
      arguments: { items: [{ content: "x", status: "in_progress" }] },
    });
    expect(good.isError).toBeFalsy();
    expect(client.getInstructions()).toBe(PLAN_INSTRUCTIONS);
    await client.close();
  });

  it("asks for a plan first, a step advance, and a closing recap", () => {
    expect(PLAN_INSTRUCTIONS).toMatch(/first tool call/);
    expect(PLAN_INSTRUCTIONS).toMatch(/advance: true/);
    expect(PLAN_INSTRUCTIONS).toMatch(/wrap_up/);
  });
});
