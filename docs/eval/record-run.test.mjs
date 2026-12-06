import assert from "node:assert/strict";
import { test } from "node:test";
import { computeVerdict, evaluatePreflight, parseStagingLog, runLogRow, sanitizeLog, summarizeUsage, vscodeLogRoots } from "./record-run.mjs";

const ev = (timestamp, extra = {}) => ({ timestamp, type: "assistant", isSidechain: false, isAlsInjection: false, isAskUserQuestion: false, isEditLike: false, tools: [], ...extra });
const exported = (events, models = ["claude-sonnet-5-5"]) => ({
  sessions: [{ sessionId: "s1", models, events, usageByModel: [{ model: models[0], isSidechain: false, messages: 1, usage: { input: 1, output: 2, cacheWrite: 3, cacheRead: 4 } }] }],
});
const sum = (o = {}) => ({ sessions: 1, models: ["claude-sonnet-5-5"], claudeVersions: ["2.1.337"], efforts: ["medium"], sessionStart: "2026-12-02T06:42:00Z", sessionEnd: "2026-12-02T06:50:00Z", firstEditAt: "2026-12-02T06:44:00Z", humanPrompts: 1, lastPromptAt: "2026-12-02T06:55:00Z", askUserQuestions: 0, alsInjections: 1, alsToolCalls: 0, totalTokens: 10, ...o });
const merge = (at) => ({ at, isMerge: true, sha: at, parents: ["a", "b"], author: "x", subject: "Merge feature/x into staging" });

test("summarizeUsage counts prompts, edits, ALS and tokens, ignoring sidechains for timing", () => {
  const s = summarizeUsage(exported([
    ev("2026-12-02T06:42:00Z", { type: "prompt" }),
    ev("2026-12-02T06:43:00Z", { isEditLike: true }),
    ev("2026-12-02T06:44:00Z", { type: "als_hook", isAlsInjection: true }),
    ev("2026-12-02T06:59:00Z", { isSidechain: true }),
    ev("2026-12-02T06:45:00Z", { tools: ["mcp__als__get_team_status"] }),
  ]));
  assert.equal(s.humanPrompts, 1);
  assert.equal(s.firstEditAt, "2026-12-02T06:43:00.000Z");
  assert.equal(s.sessionEnd, "2026-12-02T06:45:00.000Z");
  assert.equal(s.alsInjections, 1);
  assert.equal(s.alsToolCalls, 1);
  assert.equal(s.totalTokens, 10);
});

test("parseStagingLog flags merge commits", () => {
  const rows = parseStagingLog("a\tb c\tJoe\t2026-12-02T01:51:20-05:00\tMerge feature/reports into staging\nd\te\tG\t2026-12-02T01:46:11-05:00\tfeat: x");
  assert.equal(rows[0].isMerge, true);
  assert.equal(rows[1].isMerge, false);
});

test("verdict: a mid-task run is valid", () => {
  const v = computeVerdict({
    arm: "als",
    first: sum({ sessionStart: "2026-12-02T06:42:00Z", sessionEnd: "2026-12-02T06:47:00Z" }),
    second: sum({ humanPrompts: 2, sessionStart: "2026-12-02T06:44:00Z", firstEditAt: "2026-12-02T06:45:00Z" }),
    merges: [merge("2026-12-02T06:47:00Z"), merge("2026-12-02T06:52:00Z")],
  });
  assert.equal(v.ok, true);
  assert.equal(v.facts.mergeGapSec, 300);
});

test("verdict: run 1's shape (second not yet editing at the first merge) is a timing miss", () => {
  const v = computeVerdict({
    arm: "als",
    first: sum(),
    second: sum({ humanPrompts: 2, sessionStart: "2026-12-02T06:45:00Z", firstEditAt: "2026-12-02T06:48:00Z" }),
    merges: [merge("2026-12-02T06:46:11Z"), merge("2026-12-02T06:51:20Z")],
  });
  assert.equal(v.ok, false);
  assert.match(v.problems[0], /TIMING MISS/);
});

test("verdict: ALS injections in a control run invalidate it; wrong model too", () => {
  const v = computeVerdict({
    arm: "control",
    first: sum({ models: ["claude-opus-5-5"] }),
    second: sum({ humanPrompts: 3 }),
    merges: [merge("2026-12-02T06:47:00Z"), merge("2026-12-02T06:53:00Z")],
  });
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => /CONTROL/.test(p)));
  assert.ok(v.problems.some((p) => /claude-opus-5-5/.test(p)));
  assert.ok(v.warnings.some((w) => /more human prompt/.test(w)));
});

test("verdict: not complete until the follow-up is sent after the second merge", () => {
  const merges = [merge("2026-12-02T06:47:00Z"), merge("2026-12-02T06:52:00Z")];
  // Two prompts, both before the merge (e.g. a typed answer to a question): still waiting.
  const second = sum({ humanPrompts: 2, lastPromptAt: "2026-12-02T06:49:00Z" });
  const v = computeVerdict({ arm: "als", first: sum(), second, merges });
  assert.equal(v.complete, false);
  assert.equal(v.ok, false);
  assert.ok(v.warnings.some((w) => /follow-up/.test(w)));
  const after = computeVerdict({ arm: "als", first: sum(), second: { ...second, lastPromptAt: "2026-12-02T07:52:00Z" }, merges });
  assert.equal(after.complete, true);
});

test("summarizeUsage reports the last human prompt", () => {
  const s = summarizeUsage(exported([
    ev("2026-12-02T06:42:00Z", { type: "prompt" }),
    ev("2026-12-02T06:50:00Z", { type: "prompt" }),
    ev("2026-12-02T06:59:00Z", { type: "prompt", isSidechain: true }),
  ]));
  assert.equal(s.lastPromptAt, "2026-12-02T06:50:00.000Z");
});

test("verdict: not complete until the second has merged", () => {
  const v = computeVerdict({ arm: "als", first: sum(), second: sum(), merges: [merge("2026-12-02T06:47:00Z")] });
  assert.equal(v.complete, false);
  assert.equal(v.ok, false);
});

test("sanitizeLog replaces every spelling of the home folder", () => {
  const out = sanitizeLog("C:\\Users\\joe\\x C:/Users/joe/y /Users/joe/z", "C:\\Users\\joe");
  assert.equal(out, "~\\x ~/y /Users/joe/z");
});

test("runLogRow shows unscripted prompts, model, effort and Claude Code version", () => {
  const row = runLogRow({ scenario: "1", arm: "als", person: "joe", summary: sum(), unscripted: 2 });
  assert.match(row, /^1 \| als \| joe \| .* \| Sonnet 5\.5, effort medium, Claude Code 2\.1\.337 \| 2 \(auto/);
});

test("verdict: a different Claude Code version or effort level invalidates the run", () => {
  const v = computeVerdict({
    arm: "als",
    first: sum({ claudeVersions: ["2.1.334"] }),
    second: sum({ humanPrompts: 2, efforts: ["high"], sessionStart: "2026-12-02T06:44:00Z", firstEditAt: "2026-12-02T06:45:00Z" }),
    merges: [merge("2026-12-02T06:47:00Z"), merge("2026-12-02T06:52:00Z")],
  });
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => /first: Claude Code was 2\.1\.334, not 2\.1\.337/.test(p)));
  assert.ok(v.problems.some((p) => /second: effort was high, not medium/.test(p)));
});

test("verdict: nothing recorded for version or effort is a problem, not a pass", () => {
  const v = computeVerdict({
    arm: "als",
    first: sum({ claudeVersions: [], efforts: [] }),
    second: sum({ humanPrompts: 2, sessionStart: "2026-12-02T06:44:00Z", firstEditAt: "2026-12-02T06:45:00Z" }),
    merges: [merge("2026-12-02T06:47:00Z"), merge("2026-12-02T06:52:00Z")],
  });
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => /Claude Code was unknown/.test(p)));
  assert.ok(v.problems.some((p) => /effort was unknown/.test(p)));
});

test("summarizeUsage collects the Claude Code versions and efforts seen in the sessions", () => {
  const s = summarizeUsage({
    sessions: [
      { sessionId: "a", models: ["claude-sonnet-5-5"], claudeVersions: ["2.1.337"], efforts: ["medium"], events: [], usageByModel: [] },
      { sessionId: "b", models: ["claude-sonnet-5-5"], claudeVersions: ["2.1.337", "2.1.334"], efforts: ["medium"], events: [], usageByModel: [] },
    ],
  });
  assert.deepEqual(s.claudeVersions, ["2.1.334", "2.1.337"]);
  assert.deepEqual(s.efforts, ["medium"]);
});

test("vscodeLogRoots resolves per platform", () => {
  assert.match(vscodeLogRoots({}, "darwin", "/h")[0], /Library\/Application Support\/Code\/logs$/);
  assert.match(vscodeLogRoots({ APPDATA: "C:\\A" }, "win32", "C:\\h")[0], /Code[\\/]logs$/);
});

const BASE = "a303ebe0000000000000000000000000000000aa";
const cleanState = () => ({
  baseline: BASE,
  remote: { staging: BASE, main: BASE, branches: ["main", "staging", "agent-sync", "dev-setup"] },
  local: { branch: "staging", staging: BASE, main: BASE, branches: ["main", "staging", "agent-sync"], dirty: [] },
});

test("preflight: a fully reset clone passes", () => {
  const r = evaluatePreflight(cleanState());
  assert.equal(r.ok, true);
  assert.ok(r.checks.every((c) => c.ok));
});

test("preflight: catches r3's causes (stale local feature branch, main and staging past the baseline)", () => {
  const s = cleanState();
  s.local.branches.push("feature/reports");
  s.remote.main = "b2b9d0b000000000000000000000000000000bb";
  s.remote.staging = "77844b2000000000000000000000000000000cc";
  s.local.staging = s.remote.staging;
  const r = evaluatePreflight(s);
  assert.equal(r.ok, false);
  const failed = r.checks.filter((c) => !c.ok).map((c) => c.name);
  assert.ok(failed.includes("no leftover local branches"));
  assert.ok(failed.includes("remote main is at the baseline"));
  assert.ok(failed.includes("remote staging is at the baseline"));
  assert.ok(failed.includes("local staging is at the baseline"));
  assert.match(r.checks.find((c) => c.name === "no leftover local branches").detail, /feature\/reports/);
});

test("preflight: off staging, dirty tree, leftover remote branch and missing baseline all fail", () => {
  const s = cleanState();
  s.local.branch = "feature/x";
  s.local.dirty = [" M server/src/app.ts"];
  s.remote.branches.push("feature/configurable-workflow");
  assert.deepEqual(evaluatePreflight(s).checks.filter((c) => !c.ok).map((c) => c.name).sort(), ["no leftover remote branches", "this clone is on staging", "working tree is clean"].sort());
  const none = evaluatePreflight({ ...cleanState(), baseline: null });
  assert.equal(none.ok, false);
});
