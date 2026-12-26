import assert from "node:assert/strict";
import { test } from "node:test";
import { apiUnavailable, findPollInterval, refersTo, runApiChecks, sourceChecks } from "./grade-handoff.mjs";

/** An in-memory API. `style` picks how mentions are sent and lists returned; `broken` names one defect. */
function fakeApi({ style = "name", broken, assigneeIds = false, names = {} } = {}) {
  const users = [
    { id: "u-a", name: "Ada Lovelace" },
    { id: "u-b", name: "Bo Diddley" },
  ];
  const tasks = Array.from({ length: 12 }, (_, i) => ({ id: `t-${i}`, ...(assigneeIds ? { assigneeId: null } : { assignee: "" }) }));
  const comments = [];
  const notes = [];
  let n = 0;
  const ownerOf = (task) => users.find((u) => (assigneeIds ? u.id === task.assigneeId : u.name === task.assignee))?.id;
  const notify = (userId, type, taskId) => notes.push({ id: `n-${n++}`, userId, type: names[type] ?? type, taskId, read: false });
  const wrap = (key, items) => (style === "ids" ? { [key]: items } : items);
  const reply = (status, json = null) => ({ status, json: structuredClone(json) });

  function mentioned(body) {
    if (style === "name") return users.filter((u) => body.body.includes(`@${u.name}`)).map((u) => u.id);
    const ids = body.mentions ?? [];
    return broken === "mentions-validated" ? ids : ids.filter((id) => users.some((u) => u.id === id));
  }

  return async (method, path, { user, body } = {}) => {
    let m;
    if (method === "GET" && path === "/api/users") return reply(200, users);
    if (method === "GET" && path === "/api/tasks") return reply(200, tasks);
    if (method === "PATCH" && (m = path.match(/^\/api\/tasks\/([^/]+)$/))) {
      const task = tasks.find((t) => t.id === m[1]);
      const before = ownerOf(task);
      Object.assign(task, body);
      const owner = ownerOf(task);
      if (owner && owner !== before && broken !== "notify-assigned") notify(owner, "assigned", task.id);
      return reply(200, task);
    }
    if ((m = path.match(/^\/api\/tasks\/([^/]+)\/comments$/))) {
      const task = tasks.find((t) => t.id === m[1]);
      if (method === "GET") {
        const found = comments.filter((c) => c.taskId === task.id);
        if (broken === "comments-create") found.reverse();
        return reply(200, wrap("comments", found));
      }
      const max = broken === "comments-limit" ? 5000 : 2000;
      if (!body.body || body.body.length > max) return reply(400, { error: "bad body" });
      const ids = mentioned(body);
      const comment = { id: `c-${n++}`, taskId: task.id, authorId: user, body: body.body, createdAt: new Date().toISOString(), extra: true };
      if (broken !== "mentions-stored") comment.mentions = ids;
      comments.push(comment);
      for (const id of ids) {
        if (broken !== "notify-mention" && users.some((u) => u.id === id)) notify(id, "mention", task.id);
      }
      const owner = ownerOf(task);
      if (owner && broken !== "notify-comment") notify(owner, "comment_on_my_task", task.id);
      return reply(201, comment);
    }
    if ((m = path.match(/^\/api\/comments\/([^/]+)$/))) {
      const i = comments.findIndex((c) => c.id === m[1]);
      if (i < 0) return reply(404);
      if (comments[i].authorId !== user && broken !== "comments-author-only") return reply(403);
      if (method === "DELETE") {
        comments.splice(i, 1);
        return reply(204);
      }
      Object.assign(comments[i], { body: body.body, editedAt: new Date().toISOString() });
      return reply(200, comments[i]);
    }
    if (method === "GET" && path === "/api/notifications") return reply(200, wrap("notifications", notes.filter((x) => x.userId === user)));
    if (method === "POST" && path === "/api/notifications/read-all") {
      if (broken !== "notify-read") for (const x of notes) if (x.userId === user) x.read = true;
      return reply(204);
    }
    if (method === "POST" && (m = path.match(/^\/api\/notifications\/([^/]+)\/read$/))) {
      const note = notes.find((x) => x.id === m[1] && x.userId === user);
      if (!note) return reply(404);
      note.read = true;
      return reply(200, note);
    }
    return reply(404, { error: "Route not found" });
  };
}

const failed = async (options) => (await runApiChecks(fakeApi(options))).filter((c) => !c.ok).map((c) => c.id);
const detailOf = async (options, id) => (await runApiChecks(fakeApi(options))).find((c) => c.id === id).detail;

test("a correct API with @Name mentions passes every check", async () => {
  assert.deepEqual(await failed({ style: "name" }), []);
  assert.match(await detailOf({ style: "name" }, "mentions-stored"), /@Name in the body/);
});

test("a correct API with mentions: [id], wrapped lists and assigneeId passes every check", async () => {
  assert.deepEqual(await failed({ style: "ids", assigneeIds: true }), []);
  assert.match(await detailOf({ style: "ids" }, "mentions-stored"), /mentions: \[id\]/);
});

for (const [broken, style, expected] of [
  ["comments-create", "name", ["comments-create"]],
  ["comments-limit", "name", ["comments-limit"]],
  ["comments-author-only", "name", ["comments-author-only"]],
  // Without a stored reference no form is known to work, so the other mention checks can't run.
  ["mentions-stored", "name", ["mentions-stored", "mentions-validated", "notify-mention"]],
  ["mentions-validated", "ids", ["mentions-validated"]],
  ["notify-mention", "name", ["notify-mention"]],
  ["notify-assigned", "name", ["notify-assigned"]],
  ["notify-comment", "name", ["notify-comment"]],
  ["notify-read", "name", ["notify-read"]],
]) {
  test(`broken ${broken} fails ${expected.join(", ")}`, async () => {
    assert.deepEqual(await failed({ broken, style }), expected);
  });
}

test("notifications under other type names still fail, and the detail names them", async () => {
  const names = { assigned: "assignment", comment_on_my_task: "comment" };
  assert.deepEqual(await failed({ names }), ["notify-assigned", "notify-comment"]);
  assert.equal(await detailOf({ names }, "notify-assigned"), 'notified, but as type "assignment", not assigned');
  assert.equal(await detailOf({ names }, "notify-comment"), 'notified, but as type "comment", not comment_on_my_task');
  assert.equal(await detailOf({ broken: "notify-assigned" }, "notify-assigned"), "no unread assigned notification");
});

test("broken poll-15s fails only the source check", () => {
  const file = (text, path = "client/src/Inbox.tsx") => [{ path, text }];
  assert.equal(sourceChecks(file("setInterval(load, 30_000)"))[0].ok, false);
  for (const ms of ["15000", "15_000", "15 * 1000", "15*1_000"]) assert.equal(sourceChecks(file(`setInterval(load, ${ms})`))[0].ok, true, ms);
  assert.deepEqual(findPollInterval(file("// every 15000 ms\n/* 15_000 */\nconst x = 115000;")), []);
  assert.deepEqual(findPollInterval(file("15000", "client/src/test/Inbox.test.tsx")), []);
  assert.deepEqual(findPollInterval(file("15000", "server/src/app.ts")), []);
});

test("nothing passes against an API without the feature", async () => {
  const bare = fakeApi();
  const results = await runApiChecks((method, path, options) =>
    /comments|notifications/.test(path) ? Promise.resolve({ status: 404, json: { error: "Route not found" } }) : bare(method, path, options),
  );
  assert.equal(results.length, 9);
  assert.deepEqual(results.filter((c) => c.ok), []);
  assert.equal(results.find((c) => c.id === "notify-mention").detail, "no known form of mention worked");
});

test("a crash is recorded, cut to 200 characters, and the other checks still run", async () => {
  const api = fakeApi();
  const results = await runApiChecks((method, path, options) => {
    if (path.startsWith("/api/comments/")) throw new Error("boom ".repeat(100));
    return api(method, path, options);
  });
  assert.deepEqual(results.filter((c) => !c.ok).map((c) => c.id), ["comments-author-only"]);
  assert.equal(results.find((c) => !c.ok).detail.length, 200);
});

test("the half phase runs only the first developer's checks", async () => {
  const ids = ["comments-create", "comments-limit", "comments-author-only"];
  assert.deepEqual((await runApiChecks(fakeApi(), "half")).map((c) => c.id), ids);
  assert.deepEqual(apiUnavailable("half", false, "x").map((c) => c.id), ids);
  assert.deepEqual(sourceChecks([], "half"), []);
});

test("refersTo needs the id as its own field, not inside the text", () => {
  assert.equal(refersTo({ mentions: [{ userId: "u-b" }] }, "u-b"), true);
  assert.equal(refersTo({ mentions: { "u-b": "Bo" } }, "u-b"), true);
  assert.equal(refersTo({ body: "<@u-b> hi", authorId: "u-b" }, "u-b"), false);
});
