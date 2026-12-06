import assert from "node:assert/strict";
import { test } from "node:test";
import { countNewModelRefs, evaluateReport, parseTestCounts, scanStaleFields } from "./grade-run.mjs";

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
