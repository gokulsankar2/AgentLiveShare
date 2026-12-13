#!/usr/bin/env node

// A stub of the Claude desktop app's task-list tools, for the simulated developers.
//
// ALS fills a card's `tasks` from a todo tool's input (ARCHITECTURE.md §2.2). In the human runs that tool was the
// desktop app's `mcp__ccd_turn__update_plan`; headless `claude -p` has no todo tool at all, so the simulated cards
// had no tasks. This server registers as "ccd_turn", so its tools appear in the transcript under exactly the names
// ALS maps (`mcp__ccd_turn__update_plan`, `mcp__ccd_turn__wrap_up`), with the input shapes ALS parses. It only
// acknowledges: it keeps no state, writes nothing, and never touches the network.
//
// The wording below is ours, not the desktop app's. It asks for the same behaviour as the desktop app's
// harness: plan first, advance per step, close with a recap. The scenario prompts are unchanged.

import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

export const PLAN_SERVER_NAME = "ccd_turn";

export const PLAN_INSTRUCTIONS =
  "Task list for this session. The person who gave you this task follows your progress through this list, not by " +
  "reading your messages, so keeping it is part of doing the task. For any request that edits files or runs more " +
  "than one command: in the same message as your first tool call, call update_plan with the whole plan (short " +
  "imperative steps, the first one in_progress, the rest pending). As each step finishes, send update_plan with " +
  "{advance: true} alongside the call that starts the next step; if the plan changes, send the whole list again. " +
  "When the work is done, call wrap_up with a short recap.";

const STATUS = z.enum(["pending", "in_progress", "completed"]);

export const updatePlanSchema = {
  intro: z
    .string()
    .max(300)
    .optional()
    .describe("One short sentence on what you are about to do (with items)"),
  items: z
    .array(z.object({ content: z.string().min(1).max(200), status: STATUS }))
    .min(1)
    .max(12)
    .optional()
    .describe("The whole plan, in order; replaces the previous list"),
  advance: z
    .boolean()
    .optional()
    .describe("Complete the in_progress step and start the next pending one"),
  done: z.array(z.number().int().min(1)).optional().describe("Steps to mark completed (1-based)"),
  start: z.number().int().min(1).optional().describe("Step to start (1-based)"),
};

export const wrapUpSchema = {
  recap: z.string().max(600).describe("Two or three sentences: what is now done, and what is not"),
};

/**
 * Sent back as a tool error when a call carries nothing ALS can read. In auto-20261213-052750 both agents called
 * update_plan without loading its schema (`{}`, and `{plan: "<JSON string>"}` with `step` keys), got a polite
 * "nothing to update", and never tried again. An error that shows the exact shape gets a corrected retry.
 */
export const UPDATE_PLAN_USAGE =
  'No plan received: this call had no "items" array and no advance/done/start. The task list was not changed. ' +
  'Send the whole plan as an array of objects (not a string): {"items": [{"content": "Write the migration", ' +
  '"status": "in_progress"}, {"content": "Update the API routes", "status": "pending"}]}. status is one of ' +
  'pending, in_progress or completed. Later: {"advance": true} to finish the current step and start the next.';

/** The acknowledgement update_plan returns. Pure: it echoes no input text back. */
export function updatePlanReply(input: {
  items?: unknown[] | undefined;
  advance?: boolean | undefined;
  done?: number[] | undefined;
  start?: number | undefined;
}): string {
  if (input.items?.length) return `Plan shown (${input.items.length} steps).`;
  if (input.advance || input.done?.length || input.start !== undefined) return "Plan updated.";
  return UPDATE_PLAN_USAGE;
}

export function createPlanServer(): McpServer {
  const server = new McpServer(
    { name: PLAN_SERVER_NAME, version: "0.1.0" },
    { instructions: PLAN_INSTRUCTIONS },
  );
  const reply = (text: string) => ({ content: [{ type: "text" as const, text }] });
  server.registerTool(
    "update_plan",
    {
      title: "Update the task list",
      description:
        "Keep the task list for this request. First call: {intro, items} with the whole plan, the step you are starting in_progress and the rest pending. Next step: {advance: true}. Out of order: {done: [n], start: m}. Plan changed: {items} again.",
      inputSchema: updatePlanSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => {
      const text = updatePlanReply(args);
      return text === UPDATE_PLAN_USAGE ? { ...reply(text), isError: true } : reply(text);
    },
  );
  server.registerTool(
    "wrap_up",
    {
      title: "Close the task",
      description:
        "Call once when the request's work is done, before your closing message: a short recap of what is now true and what is not done. It also checks off the step in progress.",
      inputSchema: wrapUpSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => reply("Recap recorded."),
  );
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createPlanServer()
    .connect(new StdioServerTransport())
    .catch(() => {
      process.exitCode = 1;
    });
}
