import { createServer } from "node:http";
import { afterEach, expect, it } from "vitest";
import { accept } from "./accept.mjs";

const day = (n) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
let server;
afterEach(() => server?.close());

/** A tiny correct implementation of all three pairs; `broken` swaps in one mistake. */
async function serve(broken = {}) {
  const users = [
    { id: "u1", name: "Maya" },
    { id: "u2", name: "Ben" },
  ];
  const old = "2026-01-01T00:00:00.000Z";
  const tasks = [
    {
      id: "t1",
      title: "Old",
      description: "",
      status: "todo",
      assignee: "Maya",
      urgency: 3,
      dueDate: null,
      createdAt: old,
    },
    {
      id: "t2",
      title: "Done",
      description: "",
      status: "done",
      assignee: "Maya",
      urgency: 5,
      dueDate: null,
      createdAt: old,
    },
  ];
  const get = {
    "/api/users": () => users,
    "/api/projects": () => [{ id: "p1" }],
    "/api/tasks": () => tasks,
    "/api/focus": () =>
      users.map((u) => ({
        userId: u.id,
        name: u.name,
        tasks: tasks
          .filter((t) => t.assignee === u.name && t.status !== "done")
          .sort(
            (a, b) =>
              (broken.focus ? a.urgency - b.urgency : b.urgency - a.urgency) ||
              a.createdAt.localeCompare(b.createdAt),
          ),
      })),
    "/api/upcoming": (q) => {
      const open = tasks.filter((t) => broken.upcoming || t.status !== "done");
      return {
        overdue: open.filter((t) => t.dueDate && t.dueDate < day(0)),
        days: Array.from({ length: Number(q.get("days")) }, (_, i) => ({
          date: day(i),
          tasks: open.filter((t) => t.dueDate === day(i)),
        })),
        undated: open.filter((t) => !t.dueDate).length,
      };
    },
    "/api/search": (q) => {
      const words = q.get("q").toLowerCase().split(/\s+/).filter(Boolean);
      if (!words.length) return null;
      const all = (s) => words.every((w) => s.toLowerCase().includes(w));
      return broken.search
        ? tasks.filter((t) => all(t.title))
        : [
            ...tasks.filter((t) => all(t.title)),
            ...tasks.filter((t) => !all(t.title) && all(`${t.title} ${t.description}`)),
          ];
    },
  };
  server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    let body = "";
    for await (const c of req) body += c;
    let status = 200;
    let json;
    if (req.method === "POST") {
      json = {
        id: `t${tasks.length + 1}`,
        urgency: 3,
        dueDate: null,
        createdAt: new Date().toISOString(),
        ...JSON.parse(body),
      };
      tasks.push(json);
      status = 201;
    } else json = get[url.pathname]?.(url.searchParams);
    if (!json) status = 400;
    res
      .writeHead(status, { "content-type": "application/json" })
      .end(JSON.stringify(json ?? { error: "x" }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${server.address().port}`;
}
const failed = (checks) => checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`);

it.each(["clash", "late", "duplicate"])("%s: passes a correct app", async (pair) => {
  const checks = await accept(pair, await serve());
  expect(checks.length).toBeGreaterThan(1);
  expect(failed(checks)).toEqual([]);
});
it.each([
  ["clash", { focus: true }],
  ["late", { upcoming: true }],
  ["duplicate", { search: true }],
])("%s: fails a wrong one", async (pair, broken) => {
  expect(failed(await accept(pair, await serve(broken))).length).toBeGreaterThan(0);
});
