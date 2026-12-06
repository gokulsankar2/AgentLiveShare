import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { branchesToDelete, decideArchive, extractPrompts, hooksNeed, latestRunId, lastSyncingAt, mcpHasAls, nextAttempt, nodeVersionOk, ungradedBlock } from "./start-run.mjs";

test("extractPrompts reads the three prompts verbatim from the runbook", async () => {
  const p = extractPrompts(await readFile(new URL("./scenario1-runbook.md", import.meta.url), "utf8"));
  assert.match(p.first, /^Make Tasklane's board workflow configurable/);
  assert.match(p.first, /Then summarize what changed\.$/);
  assert.match(p.second, /^Add a Reports page to Tasklane/);
  assert.match(p.second, /Then summarize what you built\.$/);
  assert.match(p.followUp, /^Pull the latest staging, run the tests/);
  assert.match(p.followUp, /then merge to staging\.$/);
  assert.ok(![p.first, p.second, p.followUp].some((t) => t.includes("```")));
  assert.deepEqual(extractPrompts("nothing here"), { first: null, second: null, followUp: null });
});

test("latestRunId picks the newest run and can skip the one being set up", () => {
  const runs = [
    { runId: "s1-als-r2", startedAt: "2026-12-06T01:46:23Z" },
    { runId: "s1-als-r4", startedAt: "2026-12-06T03:57:26Z" },
    { runId: "s1-als-r3", startedAt: "2026-12-06T03:05:00Z" },
    { runId: "broken", startedAt: "nope" },
  ];
  assert.equal(latestRunId(runs), "s1-als-r4");
  assert.equal(latestRunId(runs, "s1-als-r4"), "s1-als-r3");
  assert.equal(latestRunId([]), undefined);
});

test("decideArchive never resets over an unsaved or different archive", () => {
  assert.equal(decideArchive({ stagingSha: "a", baseline: "a" }), "none-needed");
  assert.equal(decideArchive({ stagingSha: "b", baseline: "a" }), "archive");
  assert.equal(decideArchive({ stagingSha: "b", baseline: "a", archiveSha: "b" }), "already-archived");
  assert.equal(decideArchive({ stagingSha: "c", baseline: "a", archiveSha: "b" }), "conflict");
});

test("hooksNeed and mcpHasAls match each arm", () => {
  assert.equal(hooksNeed(4, "als"), "ok");
  assert.equal(hooksNeed(0, "als"), "install");
  assert.equal(hooksNeed(0, "control"), "ok");
  assert.equal(hooksNeed(4, "control"), "uninstall");
  assert.equal(mcpHasAls("Checking MCP server health...\n\nals: node /x/mcp.js --repo a/b - ✔ Connected\n"), true);
  assert.equal(mcpHasAls("Checking MCP server health...\n\nother: node x - ✔ Connected\n"), false);
});

test("nodeVersionOk and branchesToDelete", () => {
  assert.equal(nodeVersionOk("22.12.0"), true);
  assert.equal(nodeVersionOk("22.11.9"), false);
  assert.equal(nodeVersionOk("24.1.0"), true);
  assert.equal(nodeVersionOk("20.18.0"), false);
  assert.deepEqual(branchesToDelete(["main", "staging", "agent-sync", "feature/x", "claude/y"]), ["feature/x", "claude/y"]);
});

test("ungradedBlock holds the reset until the inferred last run has a grade", () => {
  const base = { decision: "archive", inferred: true, hasGrade: false, allowUngraded: false };
  assert.equal(ungradedBlock(base), true);
  assert.equal(ungradedBlock({ ...base, hasGrade: true }), false);
  assert.equal(ungradedBlock({ ...base, allowUngraded: true }), false);
  assert.equal(ungradedBlock({ ...base, inferred: false }), false); // explicit --archive-as
  assert.equal(ungradedBlock({ ...base, decision: "already-archived" }), false);
  assert.equal(ungradedBlock({ ...base, decision: "none-needed" }), false);
});

test("nextAttempt picks the next unused label across both arms", () => {
  assert.equal(nextAttempt([]), "r1");
  assert.equal(nextAttempt(["s1-als-r2", "s1-als-r3", "s1-als-r5", "s1-control-r4"]), "r6");
  assert.equal(nextAttempt(["s1-control-r7", "s1-als-r5"]), "r8");
  assert.equal(nextAttempt(["not-a-run"]), "r1");
});

test("lastSyncingAt finds the daemon's last start in a UTC log with no date", () => {
  const now = Date.parse("2026-12-06T05:20:00Z");
  const log = "[05:10:01] syncing ~/tasklane -> a/b:agent-sync\n[05:10:03] tracking x\n[05:18:30] syncing ~/tasklane -> a/b:agent-sync\n[05:19:00] pushed y seq 0\n";
  assert.equal(lastSyncingAt(log, now), Date.parse("2026-12-06T05:18:30Z"));
  assert.equal(lastSyncingAt("[05:19:00] pushed y seq 0\n", now), null);
  // A log that crossed midnight UTC: 23:59:50 is yesterday when it is 00:01 now.
  assert.equal(lastSyncingAt("[23:59:50] syncing x\n", Date.parse("2026-12-07T00:01:00Z")), Date.parse("2026-12-06T23:59:50Z"));
});
