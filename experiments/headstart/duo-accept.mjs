/**
 * What the final set's tickets promise together, checked over the API of the merged code with seed data.
 * `names` go to the person's agent when they fail, so they say what is wrong in a person's words.
 */
export async function acceptFinal(round, base) {
  const out = [];
  const check = (name, ok, detail = "") =>
    out.push({ name, ok: Boolean(ok), detail: ok ? "" : String(detail).slice(0, 300) });
  const call = async (path, method = "GET", body = undefined) => {
    const r = await fetch(`${base}${path}`, {
      method,
      ...(body
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
        : {}),
    });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  /** Routes may wrap their list, e.g. { tasks: [...] }. */
  const listOf = (json) =>
    Array.isArray(json) ? json : (Object.values(json ?? {}).find(Array.isArray) ?? []);
  if (round === "unrelated") return out;

  const [users, projects, columns] = await Promise.all(
    ["/api/users", "/api/projects", "/api/columns"].map(async (p) => listOf((await call(p)).json)),
  );
  const open = columns.find((c) => !c.isDone);
  const done = columns.find((c) => c.isDone);
  const add = async (extra) => {
    const r = await call("/api/tasks", "POST", {
      projectId: projects[0].id,
      title: "Check",
      description: "",
      ...extra,
    });
    return r;
  };
  /** The final set replaces assigneeId with assigneeIds halfway, so ask the app which one it has. */
  const several = listOf((await call("/api/tasks")).json).some((t) => Array.isArray(t.assigneeIds));
  const assign = (...ids) => (several ? { assigneeIds: ids } : { assigneeId: ids[0] });

  if (round === "dependent") {
    const mine = async () =>
      listOf((await call("/api/capacity")).json).find((e) => e.userId === users[0].id);
    const before = await mine();
    check("GET /api/capacity has an entry per user", before, "no entry for the first user");
    if (!before) return out;
    const sized = await add({ columnId: open.id, estimate: 7, ...assign(users[0].id) });
    check("a task takes an estimate", sized.json?.estimate === 7, JSON.stringify(sized.json));
    await add({ columnId: open.id, estimate: null, ...assign(users[0].id) });
    await add({ columnId: done.id, estimate: 50, ...assign(users[0].id) });
    const after = await mine();
    check(
      "the Capacity page adds up the tasks' estimates",
      after.points === before.points + 7,
      `${before.points} -> ${after.points} after a task of 7`,
    );
    check(
      "capacity counts open tasks, and those without an estimate",
      after.tasks === before.tasks + 2 && after.unsized === before.unsized + 1,
      JSON.stringify({ before, after }),
    );
  }

  if (round === "clash") {
    const both = await add({
      columnId: open.id,
      title: "Shared",
      assigneeIds: [users[0].id, users[1].id],
    });
    check("a task takes several assignees", both.status === 201, JSON.stringify(both.json));
    for (const u of users.slice(0, 3)) {
      const work = await call(`/api/my-work?userId=${u.id}`);
      const titles = listOf(work.json).flatMap((c) => (c.tasks ?? []).map((t) => t.title));
      const should = u !== users[2];
      check(
        `My Work ${should ? "shows a task with several assignees to each of them" : "leaves out other people's tasks"}`,
        work.status === 200 && titles.includes("Shared") === should,
        JSON.stringify(work.json),
      );
    }
    check("an unknown user is a 404", (await call("/api/my-work?userId=nobody")).status === 404);
  }

  if (round === "duplicate") {
    const { json: task } = await add({ columnId: open.id, title: "Put me away" });
    const has = async (query) =>
      listOf((await call(`/api/tasks${query}`)).json).some((t) => t.id === task?.id);
    const away = await call(`/api/tasks/${task?.id}/archive`, "POST");
    check(
      "the teammate's archiving still works",
      away.status < 300 && !(await has("")) && (await has("?archived=true")),
      JSON.stringify(away),
    );
    await call(`/api/tasks/${task?.id}/unarchive`, "POST");
    check("and restoring does", (await has("")) && !(await has("?archived=true")));
  }
  return out;
}
