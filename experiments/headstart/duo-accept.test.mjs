import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { acceptFinal } from "./duo-accept.mjs";

/** The API as the final set's tickets describe it. `broken` leaves one promise out. */
function app({ several, broken = "" }) {
  const users = ["u1", "u2", "u3"].map((id) => ({ id, name: id }));
  const columns = [
    { id: "c1", name: "To do", isDone: false },
    { id: "c2", name: "Done", isDone: true },
  ];
  const tasks = [];
  const who = (t) => (several ? t.assigneeIds : [t.assigneeId].filter(Boolean));
  const add = (t) => {
    const task = { id: `t${tasks.length}`, archivedAt: null, estimate: null, ...t };
    if (several) task.assigneeIds ??= [];
    tasks.push(task);
    return task;
  };
  add({ columnId: "c1", title: "seed", estimate: 3, ...(several ? {} : { assigneeId: "u1" }) });
  const routes = (method, url, body) => {
    const [, , what, id, verb] = url.pathname.split("/");
    if (what === "users") return users;
    if (what === "projects") return [{ id: "p1" }];
    if (what === "columns") return columns;
    if (what === "capacity")
      return users.map((u) => {
        const mine = tasks.filter((t) => t.columnId === "c1" && who(t).includes(u.id));
        const points = mine.reduce((n, t) => n + (t.estimate ?? 0), 0);
        const unsized = mine.filter((t) => t.estimate === null).length;
        return {
          userId: u.id,
          points: broken === "points" ? 0 : points,
          tasks: mine.length,
          unsized,
        };
      });
    if (what === "my-work") {
      const user = url.searchParams.get("userId");
      if (!users.some((u) => u.id === user)) return undefined;
      const mine = tasks.filter((t) => t.columnId === "c1" && who(t)[0] === user);
      const all = tasks.filter((t) => t.columnId === "c1" && who(t).includes(user));
      return {
        userId: user,
        columns: [{ columnId: "c1", tasks: broken === "first" ? mine : all }],
      };
    }
    if (method === "POST" && !id) return add(body);
    const task = tasks.find((t) => t.id === id);
    if (task) {
      task.archivedAt = verb === "archive" ? "now" : null;
      return task;
    }
    const archived = url.searchParams.get("archived") === "true";
    return tasks.filter((t) => broken === "archive" || Boolean(t.archivedAt) === archived);
  };
  return createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const url = new URL(req.url, "http://x");
    const out = routes(req.method, url, raw ? JSON.parse(raw) : undefined);
    const created = req.method === "POST" && url.pathname === "/api/tasks";
    res.writeHead(out === undefined ? 404 : created ? 201 : 200, {
      "content-type": "application/json",
    });
    res.end(JSON.stringify(out ?? { error: "Not found" }));
  });
}

let server;
afterEach(() => server?.close());
async function failures(round, options) {
  server = app(options);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const checks = await acceptFinal(round, `http://127.0.0.1:${server.address().port}`);
  expect(checks.length).toBeGreaterThan(1);
  return checks.filter((c) => !c.ok).map((c) => c.name);
}

describe("the final set's checks", () => {
  it.each([
    ["dependent", { several: false }],
    ["dependent", { several: true }],
    ["clash", { several: true }],
    ["duplicate", { several: true }],
  ])("pass for %s on an app that does what the tickets say", async (round, options) => {
    expect(await failures(round, options)).toEqual([]);
  });

  it.each([
    ["dependent", "points", "the Capacity page adds up the tasks' estimates"],
    ["clash", "first", "My Work shows a task with several assignees to each of them"],
    ["duplicate", "archive", "the teammate's archiving still works"],
  ])("catch a broken promise in %s", async (round, broken, name) => {
    expect(await failures(round, { several: true, broken })).toContain(name);
  });
});
