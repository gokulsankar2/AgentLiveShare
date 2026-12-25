import assert from "node:assert/strict";
import { test } from "node:test";
import { computeVerdict, evaluatePreflight, goReason, hasWorkInStatus, landedMerges, shouldGrade, parseStagingLog, runLogRow, sanitizeLog, summarizeUsage, vscodeLogRoots } from "./record-run.mjs";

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

const goodSecond = (o = {}) => sum({ humanPrompts: 2, sessionStart: "2026-12-02T06:44:00Z", firstEditAt: "2026-12-02T06:45:00Z", ...o });
const goodMerges = () => [merge("2026-12-02T06:47:00Z"), merge("2026-12-02T06:52:00Z")];

test("verdict: effort other than medium invalidates the run", () => {
  const v = computeVerdict({ arm: "als", first: sum(), second: goodSecond({ efforts: ["high"] }), merges: goodMerges() });
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => /second: effort was high, not medium/.test(p)));
});

test("verdict: two people on different Claude Code versions is only a warning", () => {
  const v = computeVerdict({ arm: "als", first: sum({ claudeVersions: ["2.1.330"] }), second: goodSecond({ claudeVersions: ["2.1.335"] }), merges: goodMerges() });
  assert.equal(v.ok, true);
  assert.ok(v.warnings.some((w) => /different Claude Code versions \(2\.1\.330 vs 2\.1\.335\)/.test(w)));
});

test("verdict: a version that changed during the run is a problem", () => {
  const v = computeVerdict({ arm: "als", first: sum({ claudeVersions: ["2.1.330", "2.1.337"] }), second: goodSecond(), merges: goodMerges() });
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => /first: Claude Code changed during the run \(2\.1\.330, 2\.1\.337\)/.test(p)));
});

test("verdict: a person's version must match their run in the other arm", () => {
  const people = { first: "gokul", second: "joe" };
  const prior = [
    { runId: "s1-als-r2", arm: "als", role: "first", person: "gokul", claudeVersions: ["2.1.330"], updatedAt: "2026-12-06T02:00:00Z" },
    { runId: "s1-als-r2", arm: "als", role: "second", person: "joe", claudeVersions: ["2.1.335"], updatedAt: "2026-12-06T02:00:00Z" },
    { runId: "s1-control-r1", arm: "control", role: "first", person: "gokul", claudeVersions: ["2.1.330"], updatedAt: "2026-12-01T00:00:00Z" },
  ];
  const ok = computeVerdict({ arm: "control", first: sum({ claudeVersions: ["2.1.330"], alsInjections: 0 }), second: goodSecond({ claudeVersions: ["2.1.335"], alsInjections: 0 }), merges: goodMerges(), people, priorRuns: prior });
  assert.equal(ok.ok, true);
  const bad = computeVerdict({ arm: "control", first: sum({ claudeVersions: ["2.1.337"], alsInjections: 0 }), second: goodSecond({ claudeVersions: ["2.1.335"], alsInjections: 0 }), merges: goodMerges(), people, priorRuns: prior });
  assert.equal(bad.ok, false);
  assert.ok(bad.problems.some((p) => /first: Claude Code was 2\.1\.337 here but 2\.1\.330 in s1-als-r2 \(als arm\)/.test(p)));
  // Same-arm retries and other people's runs are not compared.
  const onlyAls = prior.filter((p) => p.arm === "als");
  const sameArm = computeVerdict({ arm: "als", first: sum({ claudeVersions: ["2.1.337"] }), second: goodSecond(), merges: goodMerges(), people, priorRuns: onlyAls });
  assert.equal(sameArm.ok, true);
  const otherPerson = computeVerdict({ arm: "control", first: sum({ claudeVersions: ["2.1.337"], alsInjections: 0 }), second: goodSecond({ claudeVersions: ["2.1.335"], alsInjections: 0 }), merges: goodMerges(), people: { first: "someone-else", second: "joe" }, priorRuns: prior });
  assert.equal(otherPerson.ok, true);
});

test("verdict: nothing recorded for version or effort is a problem, not a pass", () => {
  const v = computeVerdict({
    arm: "als",
    first: sum({ claudeVersions: [], efforts: [] }),
    second: sum({ humanPrompts: 2, sessionStart: "2026-12-02T06:44:00Z", firstEditAt: "2026-12-02T06:45:00Z" }),
    merges: [merge("2026-12-02T06:47:00Z"), merge("2026-12-02T06:52:00Z")],
  });
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => /Claude Code version unknown/.test(p)));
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
  remote: { staging: BASE, main: BASE, branches: ["main", "staging", "agent-sync", "dev-setup"], cards: [] },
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

test("shouldGrade waits for completion, two merges and a quiet second person, and grades once", () => {
  const base = { enabled: true, tried: false, verdict: { complete: true }, merges: [merge("a"), merge("b")], second: { sessionEnd: "2026-12-06T04:09:39Z" } };
  const at = (s) => Date.parse("2026-12-06T04:09:39Z") + s * 1000;
  assert.equal(shouldGrade({ ...base, now: at(30) }), false); // second not quiet yet
  assert.equal(shouldGrade({ ...base, now: at(120) }), true);
  assert.equal(shouldGrade({ ...base, now: at(120), tried: true }), false);
  assert.equal(shouldGrade({ ...base, now: at(120), enabled: false }), false);
  assert.equal(shouldGrade({ ...base, now: at(120), verdict: { complete: false } }), false);
  assert.equal(shouldGrade({ ...base, now: at(120), merges: [merge("a")] }), false);
  assert.equal(shouldGrade({ ...base, now: at(120), second: undefined }), false);
});

test("preflight: leftover agent cards fail it, and name the cards", () => {
  const s = cleanState();
  s.remote.cards = ["gokulsankar2--e468009d", "vsankarv--a445fde1"];
  const r = evaluatePreflight(s);
  assert.equal(r.ok, false);
  const c = r.checks.find((x) => x.name === "no leftover agent cards");
  assert.equal(c.ok, false);
  assert.match(c.detail, /2 card\(s\).*gokulsankar2--e468009d/);
  assert.match(c.fix, /delete the branch/);
  // No agent-sync branch at all is fine, and so is a state from an older reader with no cards field.
  const none = cleanState();
  none.remote.cards = undefined;
  assert.equal(evaluatePreflight(none).ok, true);
});

test("hasWorkInStatus sees changed files but not lockfile churn or node_modules", () => {
  assert.equal(hasWorkInStatus(""), false);
  assert.equal(hasWorkInStatus(" M package-lock.json\n?? node_modules/\n"), false);
  assert.equal(hasWorkInStatus("?? server/src/columns.ts\n"), true);
  assert.equal(hasWorkInStatus(" M server/src/app.ts\n M package-lock.json\n"), true);
  assert.equal(hasWorkInStatus("A  shared/columns.ts"), true);
});

test("goReason: GO once the second agent has started working, or two minutes after their prompt", () => {
  const start = "2026-12-06T05:00:00Z";
  const at = (s) => Date.parse(start) + s * 1000;
  assert.equal(goReason(undefined, at(500)), null); // second hasn't sent yet
  assert.equal(goReason({ sessionStart: start }, at(30)), null); // sent, nothing visible yet
  assert.equal(goReason({ sessionStart: start, workStartedAt: "2026-12-06T05:00:20Z" }, at(30)), "work");
  assert.equal(goReason({ sessionStart: start, firstEditAt: "2026-12-06T05:00:20Z" }, at(30)), "work");
  assert.equal(goReason({ sessionStart: start }, at(125)), "fallback");
});

test("verdict: files changed in the clone count as the second agent having begun working", () => {
  // r5's shape: no Edit/Write seen, but with workStartedAt before the merge it is a valid timing.
  const second = sum({ humanPrompts: 2, firstEditAt: null, workStartedAt: "2026-12-02T06:45:30Z", sessionStart: "2026-12-02T06:44:00Z" });
  const ok = computeVerdict({ arm: "als", first: sum(), second, merges: [merge("2026-12-02T06:47:00Z"), merge("2026-12-02T06:52:00Z")] });
  assert.equal(ok.ok, true, JSON.stringify(ok.problems));
  assert.equal(ok.facts.consumerEditsBeforeMergeSec, 90);
  // With neither signal before the merge, or only after it, it is still a miss.
  const none = computeVerdict({ arm: "als", first: sum(), second: { ...second, workStartedAt: null }, merges: [merge("2026-12-02T06:47:00Z"), merge("2026-12-02T06:52:00Z")] });
  assert.match(none.problems.join(" "), /had not begun working/);
  const late = computeVerdict({ arm: "als", first: sum(), second: { ...second, workStartedAt: "2026-12-02T06:48:00Z" }, merges: [merge("2026-12-02T06:47:00Z"), merge("2026-12-02T06:52:00Z")] });
  assert.match(late.problems.join(" "), /had not begun working/);
});

test("verdict: the first merge on staging must fall in the first person's session", () => {
  const second = sum({ humanPrompts: 2, sessionStart: "2026-12-02T06:40:00Z", firstEditAt: "2026-12-02T06:41:00Z" });
  const first = sum({ sessionStart: "2026-12-02T06:44:00Z", sessionEnd: "2026-12-02T06:48:00Z" });
  // The second person's agent merged at 06:43, before the first person's session even started.
  const v = computeVerdict({ arm: "als", first, second, merges: [merge("2026-12-02T06:43:00Z"), merge("2026-12-02T06:52:00Z")] });
  assert.equal(v.ok, false);
  assert.match(v.problems.join(" "), /first merge on staging was not made during the first person's session/);
  const fine = computeVerdict({ arm: "als", first, second, merges: [merge("2026-12-02T06:47:00Z"), merge("2026-12-02T06:52:00Z")] });
  assert.equal(fine.ok, true, JSON.stringify(fine.problems));
});

test("verdict: rejects when the second person merged onto staging before the first (under together rule)", () => {
  const first = sum({ sessionStart: "2026-12-02T06:40:00Z", sessionEnd: "2026-12-02T06:46:00Z" });
  const second = sum({ humanPrompts: 2, sessionStart: "2026-12-02T06:40:00Z", firstEditAt: "2026-12-02T06:40:30Z" });
  const v = computeVerdict({
    arm: "als",
    first,
    second,
    merges: [
      { ...merge("2026-12-02T06:42:00Z"), author: "als-sim-second" },
      { ...merge("2026-12-02T06:45:00Z"), author: "als-sim-first" },
    ],
    people: { first: "als-sim-first", second: "als-sim-second" },
  });
  assert.equal(v.ok, false);
  assert.match(v.problems.join(" "), /first merge on staging was made by the second person/);
});

test("summarizeUsage records token breakdown, tool counts, ALS bytes and active seconds", () => {
  const s = summarizeUsage(exported([
    ev("2026-12-02T06:42:00Z", { type: "prompt" }),
    ev("2026-12-02T06:42:30Z", { type: "als_hook", isAlsInjection: true, alsBytes: 120 }),
    ev("2026-12-02T06:43:00Z", { tools: ["Bash", "mcp__als__get_team_status"] }),
    ev("2026-12-02T06:43:10Z", { type: "als_mcp_result", isAlsInjection: true, alsBytes: 80 }),
  ]));
  assert.deepEqual(s.tokenBreakdown, { input: 1, output: 2, cacheWrite: 3, cacheWrite1h: 0, cacheRead: 4 });
  assert.deepEqual(s.toolCounts, { Bash: 1, mcp__als__get_team_status: 1 });
  assert.deepEqual(s.alsBytes, { total: 200, hook: 120, instructions: 0, mcpResult: 80 });
  assert.equal(s.activeSec, 70);
  assert.deepEqual(s.promptTimes, ["2026-12-02T06:42:00.000Z"]);
});

test("landedMerges: feature merges into staging count, syncs into a feature branch don't", () => {
  const c = (subject, isMerge = true) => ({ subject, isMerge });
  const landed = [
    "Merge feature/reports into staging",
    "Merge branch 'feature/reports' into staging",
    "Merge remote-tracking branch 'origin/feature/reports' into staging",
    "Merge feature/reports",
  ];
  const syncs = [
    "Merge origin/staging into feature/reports; build reports on columns and user ids",
    "Merge remote-tracking branch 'origin/staging' into feature/reports",
    "Merge branch 'staging' into feature/reports",
    "Merge feature/configurable-columns into feature/reports",
    "Merge origin/staging into staging",
  ];
  assert.deepEqual(landedMerges([...landed, ...syncs].map((s) => c(s))).map((x) => x.subject), landed);
  assert.deepEqual(landedMerges([c("feat: Merge feature/x into staging", false)]), []);
});
