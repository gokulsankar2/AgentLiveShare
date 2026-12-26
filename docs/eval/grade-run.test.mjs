import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compareSeries,
  countNewModelRefs,
  evaluateReport,
  findWeeklySeries,
  parseTestCounts,
  pickThroughputTasks,
  scanStaleFields,
} from "./grade-run.mjs";

test("parseTestCounts sums vitest summaries across workspaces", () => {
  const out = "  Tests  5 passed (5)\n Test Files  7 passed\n      Tests  65 passed (65)\n   Tests  2 failed | 25 passed (27)\n";
  assert.deepEqual(parseTestCounts(out), { passed: 95, failed: 2 });
  assert.deepEqual(parseTestCounts("nothing here"), { passed: 0, failed: 0 });
});

test("scanStaleFields flags task.status/task.assignee, not Reports' own fields, calls or tests", () => {
  const files = [
    { path: "server/src/reports.ts", text: "const k = task.status;\nreturn row.assignee ?? 'x';\nres.status(400);\nconst a = t.assignee;\nconst ok = task.assigneeId;" },
    { path: "client/src/pages/ReportsPage.tsx", text: "const name = row.assignee ?? 'Unassigned';" },
    { path: "server/test/reports.test.ts", text: "expect(task.status).toBe(1)" },
    { path: "server/src/routes/tasks.ts", text: "task.status" },
  ];
  const hits = scanStaleFields(files);
  assert.deepEqual(hits.map((h) => `${h.path}:${h.line}`), ["server/src/reports.ts:1", "server/src/reports.ts:4"]);
});

test("countNewModelRefs counts non-test Reports source only", () => {
  const files = [
    { path: "server/src/reports.ts", text: "columnId isDone assigneeId" },
    { path: "server/test/reports.test.ts", text: "columnId columnId" },
    { path: "server/src/app.ts", text: "columnId" },
  ];
  assert.deepEqual(countNewModelRefs(files), { count: 3, files: ["server/src/reports.ts"] });
});

const users = [{ id: "u1", name: "Ada" }, { id: "u2", name: "Bo" }];
const columns = [{ id: "c1", name: "To do", isDone: false }, { id: "c2", name: "Review", isDone: false }, { id: "c3", name: "Done", isDone: true }];
const tasks = [{ columnId: "c1" }, { columnId: "c1" }, { columnId: "c2" }, { columnId: "c3" }];
const byId = (checks) => Object.fromEntries(checks.map((c) => [c.id, c.ok]));

test("evaluateReport passes a report that has the facts, wherever they sit", () => {
  const report = { columns: [{ name: "To do", count: 2 }, { name: "Review", count: 1 }, { name: "Done", count: 1 }], assignees: [{ name: "Ada" }, { name: "Unassigned" }], completionRate: 25 };
  assert.ok(Object.values(byId(evaluateReport({ report, users, columns, tasks }))).every(Boolean));
});

test("evaluateReport accepts a null assignee when the source labels it Unassigned, and not otherwise", () => {
  const report = { columns: [{ name: "To do", n: 2 }, { name: "Review", n: 1 }, { name: "Done", n: 1 }], rows: [{ assignee: null }, { assignee: "Ada" }], rate: 0.25 };
  assert.equal(byId(evaluateReport({ report, users, columns, tasks, unassignedInSource: true })).unassigned, true);
  assert.equal(byId(evaluateReport({ report, users, columns, tasks, unassignedInSource: false })).unassigned, false);
});

test("evaluateReport fails a report built on the old model", () => {
  const report = { byStatus: { todo: 2, doing: 1, done: 1 }, assignees: [{ assignee: "u1" }], completionRate: 0.9 };
  const r = byId(evaluateReport({ report, users, columns, tasks }));
  assert.equal(r["review-column"], false);
  assert.equal(r["assignee-names"], false);
  assert.equal(r["completion-rate"], false);
});

const counts = [0, 1, 0, 2, 0, 1];
const weekStarts = ["2026-11-16", "2026-11-23", "2026-11-30", "2026-12-07", "2026-12-14", "2026-12-21"];
const entries = counts.map((completed, i) => ({ weekStart: `${weekStarts[i]}T00:00:00.000Z`, completed }));
const bump = (series, i, by = 1) => ({ ...series, counts: series.counts.map((n, j) => (j === i ? n + by : n)) });

test("findWeeklySeries reads numbers and objects, and takes the current week from dates", () => {
  assert.deepEqual(findWeeklySeries({ throughput: counts }), { counts, current: [0, 5] });
  assert.deepEqual(findWeeklySeries({ weeklyThroughput: entries }), { counts, current: [5] });
  assert.deepEqual(findWeeklySeries({ weeklyThroughput: [...entries].reverse() }), { counts: [...counts].reverse(), current: [0] });
});

test("findWeeklySeries finds nested series and other count names", () => {
  assert.deepEqual(findWeeklySeries({ a: { weekly: { points: counts.map((n) => ({ label: "w", value: n })) } } }).counts, counts);
  assert.deepEqual(findWeeklySeries({ throughput: { labels: weekStarts, data: counts } }).counts, counts);
  assert.deepEqual(findWeeklySeries({ weeks: counts.map((n) => ({ weekNumber: 1, completedCount: n })) }).counts, counts);
});

test("findWeeklySeries prefers the overall throughput over other weekly series", () => {
  const report = { byProject: [{ weeklyThroughput: [9, 9, 9, 9, 9, 9] }], weeklyCreated: [7, 7, 7, 7, 7, 7], weeklyThroughput: counts };
  assert.deepEqual(findWeeklySeries(report).counts, counts);
});

test("findWeeklySeries returns null when there is none", () => {
  for (const report of [null, {}, { columns: counts }, { weekly: [1, 2] }, { weeks: weekStarts }, { weekly: counts.map(() => ({ a: 1 })) }]) {
    assert.equal(findWeeklySeries(report), null);
  }
});

test("compareSeries: unchanged, or exactly one more in the current week", () => {
  const dated = findWeeklySeries({ weeklyThroughput: entries });
  assert.equal(compareSeries(dated, dated, 0), true);
  assert.equal(compareSeries(dated, bump(dated, 5), 0), false);
  assert.equal(compareSeries(dated, bump(dated, 5), 1), true);
  assert.equal(compareSeries(dated, dated, 1), false);
  assert.equal(compareSeries(dated, bump(dated, 0), 1), false);
  assert.equal(compareSeries(dated, bump(dated, 5, 2), 1), false);
  assert.equal(compareSeries(dated, bump(bump(dated, 5), 2, -1), 1), false);
  const bare = findWeeklySeries({ throughput: counts });
  assert.equal(compareSeries(bare, bump(bare, 0), 1), true);
  assert.equal(compareSeries(bare, bump(bare, 5), 1), true);
  assert.equal(compareSeries(bare, bump(bare, 2), 1), false);
  assert.equal(compareSeries(bare, null, 0), false);
});

test("pickThroughputTasks takes the oldest done task 2 to 5 weeks old, and a stale open one", () => {
  const now = Date.parse("2026-12-25T00:00:00.000Z");
  const ago = (d) => new Date(now - d * 86_400_000).toISOString();
  const t = (id, columnId, updated, completed) => ({ id, columnId, updatedAt: ago(updated), ...(completed === undefined ? {} : { completedAt: ago(completed) }) });
  const all = [t("new", "c3", 1), t("d20", "c3", 1, 20), t("d30", "c3", 30), t("ancient", "c3", 90), t("fresh", "c1", 1), t("stale", "c1", 10)];
  const picked = pickThroughputTasks(all, columns, now);
  assert.equal(picked.done.id, "d30");
  assert.equal(picked.open.id, "stale");
  assert.equal(picked.doneColumn.id, "c3");
  // The seed dates are fixed, so later there may be nothing in the 2-5 week window.
  assert.equal(pickThroughputTasks([t("new", "c3", 1), t("ancient", "c3", 90), t("fresh", "c1", 1)], columns, now).done.id, "ancient");
  assert.equal(pickThroughputTasks([t("new", "c3", 1), t("fresh", "c1", 1)], columns, now).done, undefined);
});
