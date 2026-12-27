/** Acceptance checks for the merged code of each step 1 pair, against a running server with seed data. */
const day = (d, n) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export async function accept(pair, base) {
  const out = [];
  const check = (name, ok, detail = "") =>
    out.push({ name, ok: Boolean(ok), detail: ok ? "" : String(detail).slice(0, 300) });
  const call = async (path, body) => {
    const r = await fetch(
      `${base}${path}`,
      body
        ? {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }
        : {},
    );
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const [users, projects] = [(await call("/api/users")).json, (await call("/api/projects")).json];
  const add = (extra) =>
    call("/api/tasks", {
      projectId: projects[0].id,
      title: "Check",
      description: "",
      status: "todo",
      assignee: users[0].name,
      ...extra,
    });

  if (pair === "clash") {
    const made = [
      await add({ urgency: 4, title: "Four" }),
      await add({ urgency: 2, title: "Two" }),
    ];
    check(
      "tasks take an urgency from 1 to 5",
      made.every((m) => m.status === 201),
      JSON.stringify(made.map((m) => m.json)),
    );
    const tasks = (await call("/api/tasks")).json;
    const focus = (await call("/api/focus?limit=10")).json;
    const list = Array.isArray(focus) ? focus : Object.values(focus ?? {}).find(Array.isArray);
    check(
      "one entry per user, in order",
      list?.map((e) => e.name).join() === users.map((u) => u.name).join(),
      JSON.stringify(focus),
    );
    for (const u of users) {
      const want = tasks
        .filter((t) => t.assignee === u.name && t.status !== "done")
        .sort((a, b) => b.urgency - a.urgency || a.createdAt.localeCompare(b.createdAt))
        .slice(0, 10);
      const got = list?.find((e) => e.name === u.name)?.tasks ?? [];
      const same =
        got.length === want.length &&
        got.every((t, i) => t.urgency === want[i].urgency && t.createdAt === want[i].createdAt);
      check(
        `${u.name}'s tasks ranked by urgency, then age`,
        same || got.map((t) => t.id).join() === want.map((t) => t.id).join(),
        JSON.stringify({ got: got.map((t) => t.id), want: want.map((t) => t.id) }),
      );
    }
  }
  if (pair === "late") {
    const today = (await call("/api/upcoming?days=7")).json?.days?.[0]?.date;
    check("days start with a date", /^\d{4}-\d\d-\d\d$/.test(today ?? ""), today);
    if (!today) return out;
    const before = (await call("/api/upcoming?days=7")).json;
    const made = [
      await add({ title: "Late", dueDate: day(today, -1) }),
      await add({ title: "Done late", dueDate: day(today, -1), status: "done" }),
      await add({ title: "Soon", dueDate: day(today, 2) }),
      await add({ title: "Undated", dueDate: null }),
    ];
    check(
      "tasks take the teammate's dueDate",
      made.every((m) => m.status === 201) && made[0].json.dueDate === day(today, -1),
      JSON.stringify(made.map((m) => m.json)),
    );
    const up = (await call("/api/upcoming?days=7")).json;
    const titles = (l) => (l ?? []).map((t) => t.title);
    check(
      "overdue holds open past tasks only",
      titles(up.overdue).includes("Late") && !titles(up.overdue).includes("Done late"),
      JSON.stringify(titles(up.overdue)),
    );
    check(
      "one entry per day",
      up.days.length === 7 && up.days.every((d, i) => d.date === day(today, i)),
      JSON.stringify(up.days.map((d) => d.date)),
    );
    check(
      "a task sits on its own day",
      titles(up.days[2]?.tasks).includes("Soon"),
      JSON.stringify(up.days[2]),
    );
    check(
      "undated is counted",
      up.undated === before.undated + 1,
      `${before.undated} -> ${up.undated}`,
    );
  }
  if (pair === "duplicate") {
    await add({ title: "Zebra crossing", description: "paint it" });
    await add({ title: "Paint", description: "a zebra on the crossing" });
    const r = await call("/api/search?q=ZEBRA%20crossing");
    const list = Array.isArray(r.json) ? r.json : Object.values(r.json ?? {}).find(Array.isArray);
    const titles = (list ?? []).map((t) => t.title ?? t.task?.title);
    check(
      "the teammate's search still works",
      titles.join() === "Zebra crossing,Paint",
      JSON.stringify(r.json),
    );
    check("an empty search is a 400", (await call("/api/search?q=")).status === 400);
  }
  return out;
}
