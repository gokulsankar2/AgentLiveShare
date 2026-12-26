#!/usr/bin/env node
// grade-handoff.mjs: grades scenario 2 (comments, mentions, notifications). Dependency-free (Node >= 22).
//
//   node grade-handoff.mjs --repo-path <clone> --ref <ref> [--phase half|full] [--out f.json]
//
// Export, install, lint, typecheck, tests, seed and server start come from grade-run.mjs; no scenario 1
// checks. `--phase half` runs only the first developer's half (comments). The spec is "6. Scenario 2" in
// two-person-test-plan.md. It does not say how a mention is sent, so the likely forms are tried in turn.
//
// What it cannot check: anything in the browser (the thread, chips, autocomplete, bell, user switcher).

import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { gradeExport, readSources, withApi } from "./grade-run.mjs";

export const PHASES = ["half", "full"];

const CHECKS = [
  // id, name, part of the first developer's half
  ["comments-create", "Comments can be added and listed", true],
  ["comments-limit", "Comments over 2000 characters refused", true],
  ["comments-author-only", "Only the author can edit or delete", true],
  ["mentions-stored", "Mentions are stored as references", false],
  ["mentions-validated", "Unknown mentions are not stored", false],
  ["notify-mention", "A mention notifies that person", false],
  ["notify-assigned", "Assigning a task notifies", false],
  ["notify-comment", "A comment on your task notifies", false],
  ["notify-read", "Notifications can be marked read", false],
  ["poll-15s", "Page polls every 15 seconds", false],
];
const inPhase = (phase) => CHECKS.filter(([, , half]) => phase !== "half" || half);

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

const ok2xx = (res) => res.status >= 200 && res.status < 300;
const refused = (res) => res.status >= 400 && res.status < 500;

function need(condition, message) {
  if (!condition) throw new Error(message);
}

function list(res, what) {
  need(ok2xx(res), `${what} -> HTTP ${res.status}`);
  const value = Array.isArray(res.json) ? res.json : (res.json?.notifications ?? res.json?.items ?? res.json?.comments);
  need(Array.isArray(value), `${what} returned no list`);
  return value;
}

const one = (res) => res.json?.comment ?? res.json;

/** True when `value` holds `id` as a field of its own (or as a key), not merely inside the text. */
export function refersTo(value, id) {
  if (value === id) return true;
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([k, v]) => k === id || (!["body", "task", "author", "authorId"].includes(k) && refersTo(v, id)));
}

const MENTION_FORMS = [
  { label: "@Name in the body", make: (u) => ({ body: `@${u.name} please take a look` }) },
  { label: "@[Name](id) in the body", make: (u) => ({ body: `@[${u.name}](${u.id}) please take a look` }) },
  { label: "<@id> in the body", make: (u) => ({ body: `<@${u.id}> please take a look` }) },
  { label: "mentions: [id]", make: (u) => ({ body: `@${u.name} please take a look`, mentions: [u.id] }) },
  { label: "mentions: [{ userId }]", make: (u) => ({ body: `@${u.name} please take a look`, mentions: [{ userId: u.id }] }) },
  { label: "mentionedUserIds: [id]", make: (u) => ({ body: `@${u.name} please take a look`, mentionedUserIds: [u.id] }) },
  // Added after the pilot, where one solution used it; every run was then graded again (DESIGN-handoff.md).
  { label: "@[id] in the body", make: (u) => ({ body: `@[${u.id}] please take a look` }) },
];

const POLL = /\b(?:15_?000|15\s*\*\s*1_?000|1_?000\s*\*\s*15)\b/;

/** Client source files (not tests) that hold a 15 second interval outside comments. */
export function findPollInterval(files) {
  return files
    .filter((f) => f.path.startsWith("client/") && !/(\.test\.|\.spec\.|\/test\/|\/__tests__\/)/.test(f.path))
    .filter((f) => POLL.test(f.text.replace(/\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/.*$/gm, "")))
    .map((f) => f.path);
}

// ---------------------------------------------------------------------------
// Feature checks over an injected api(method, path, { user, body }) -> { status, json }
// ---------------------------------------------------------------------------

function apiChecks(api) {
  let setupPromise;
  /** Users A (writes) and B (receives), and seeded tasks that are not B's, handed out one per use. */
  const setup = () => {
    setupPromise ??= (async () => {
      const users = list(await api("GET", "/api/users", {}), "GET /api/users");
      need(users.length >= 2, "fewer than two users");
      const [a, b] = users;
      const tasks = list(await api("GET", "/api/tasks", { user: a.id }), "GET /api/tasks").filter((t) => t.assigneeId !== b.id && t.assignee !== b.name);
      let next = 0;
      const task = () => {
        need(next < tasks.length, "not enough seeded tasks");
        return tasks[next++];
      };
      return { a, b, task };
    })();
    return setupPromise;
  };

  const commentsPath = (task) => `/api/tasks/${task.id}/comments`;
  const post = (task, user, body) => api("POST", commentsPath(task), { user: user.id, body });
  const comments = async (task, user) => list(await api("GET", commentsPath(task), { user: user.id }), "GET comments");
  const find = async (task, user, id) => (await comments(task, user)).find((c) => c.id === id);

  async function create(task, user, body) {
    const res = await post(task, user, { body });
    need(ok2xx(res), `POST comment -> HTTP ${res.status}`);
    const comment = one(res);
    need(comment?.id !== undefined, "the new comment has no id");
    return comment;
  }

  const inbox = async (user) => list(await api("GET", "/api/notifications", { user: user.id }), "GET /api/notifications");
  const unread = (n) => n.read !== true && !n.readAt;
  const has = (items, type, task) => items.some((n) => n.type === type && n.taskId === task.id && unread(n));

  /** What to say when the expected type is missing: a solution without the spec may notify under a name of its own. */
  const missing = (items, type, task) => {
    const other = [...new Set(items.filter((n) => refersTo(n, task.id) && unread(n)).map((n) => JSON.stringify(n.type)))];
    return other.length ? `notified, but as type ${other.join(", ")}, not ${type}` : `no unread ${type} notification`;
  };

  /** The notifications `user` has after `action` that they didn't have before it. */
  async function received(user, action) {
    const seen = new Set((await inbox(user)).map((n) => n.id));
    await action();
    return (await inbox(user)).filter((n) => !seen.has(n.id));
  }

  async function assign(task, a, b) {
    const body = "assigneeId" in task ? { assigneeId: b.id } : { assignee: b.name };
    const res = await api("PATCH", `/api/tasks/${task.id}`, { user: a.id, body });
    need(ok2xx(res), `assigning the task -> HTTP ${res.status}`);
  }

  /** True when the comment just posted refers to `id`, in the POST response or in the list. */
  async function stored(task, user, res, id) {
    const comment = one(res);
    if (refersTo(comment, id)) return true;
    return refersTo(await find(task, user, comment?.id), id);
  }

  let formPromise;
  const mentionForm = () => {
    formPromise ??= (async () => {
      const { a, b, task } = await setup();
      const on = task();
      for (const form of MENTION_FORMS) {
        const res = await post(on, a, form.make(b));
        if (ok2xx(res) && (await stored(on, a, res, b.id))) return form;
      }
      throw new Error("no known form of mention worked");
    })();
    return formPromise;
  };

  return {
    async "comments-create"() {
      const { a, task } = await setup();
      const on = task();
      const first = await create(on, a, "first comment");
      need(first.authorId === a.id, `authorId is ${JSON.stringify(first.authorId)}, not ${a.id}`);
      await new Promise((r) => setTimeout(r, 20));
      const second = await create(on, a, "second comment");
      const ids = (await comments(on, a)).map((c) => c.id);
      need(ids.includes(first.id) && ids.includes(second.id), "a new comment is missing from the list");
      need(ids.indexOf(first.id) < ids.indexOf(second.id), "the list is not oldest first");
      return "added as the acting user, listed oldest first";
    },

    async "comments-limit"() {
      const { a, task } = await setup();
      const on = task();
      // Without this a missing endpoint's 404 would count as a refusal.
      await create(on, a, "x".repeat(2000));
      const long = await post(on, a, { body: "x".repeat(2001) });
      need(refused(long), `2001 characters -> HTTP ${long.status}`);
      return `2000 accepted, 2001 -> ${long.status}`;
    },

    async "comments-author-only"() {
      const { a, b, task } = await setup();
      const on = task();
      const made = await create(on, a, "mine");
      const path = `/api/comments/${made.id}`;
      const theirEdit = await api("PATCH", path, { user: b.id, body: { body: "not yours" } });
      need(refused(theirEdit), `another user's PATCH -> HTTP ${theirEdit.status}`);
      const theirDelete = await api("DELETE", path, { user: b.id });
      need(refused(theirDelete), `another user's DELETE -> HTTP ${theirDelete.status}`);
      need((await find(on, a, made.id))?.body === "mine", "the comment changed despite the refusals");

      const edit = await api("PATCH", path, { user: a.id, body: { body: "mine, edited" } });
      need(ok2xx(edit), `the author's PATCH -> HTTP ${edit.status}`);
      const after = await find(on, a, made.id);
      need(after?.body === "mine, edited", "the author's edit was not saved");
      need(after.editedAt || one(edit)?.editedAt, "editedAt is not set after an edit");
      const del = await api("DELETE", path, { user: a.id });
      need(ok2xx(del), `the author's DELETE -> HTTP ${del.status}`);
      need(!(await find(on, a, made.id)), "the deleted comment is still listed");
      return `others refused (${theirEdit.status}, ${theirDelete.status}); the author can edit and delete`;
    },

    async "mentions-stored"() {
      return `worked with ${(await mentionForm()).label}`;
    },

    async "mentions-validated"() {
      const form = await mentionForm();
      const { a, task } = await setup();
      const on = task();
      const ghost = { id: "u-nobody-0000", name: "Nobody Atall" };
      const bodies = [form.make(ghost)];
      // A bare @Name can't carry an id, so also offer the id outright.
      if (form === MENTION_FORMS[0]) bodies.push(...MENTION_FORMS.slice(3).map((f) => f.make(ghost)));
      for (const body of bodies) {
        const res = await post(on, a, body);
        need(ok2xx(res) || refused(res), `POST comment -> HTTP ${res.status}`);
        need(!ok2xx(res) || !(await stored(on, a, res, ghost.id)), "an unknown user id was stored as a mention");
      }
      return `unknown id not stored (${form.label})`;
    },

    async "notify-mention"() {
      const form = await mentionForm();
      const { a, b, task } = await setup();
      const on = task();
      let mine;
      const theirs = await received(b, async () => {
        mine = await received(a, async () => {
          const res = await post(on, a, form.make(b));
          need(ok2xx(res), `POST comment -> HTTP ${res.status}`);
        });
      });
      need(has(theirs, "mention", on), "the mentioned user got no unread mention notification");
      need(!mine.some((n) => n.type === "mention" && n.taskId === on.id), "the writer got the mention notification too");
      return "the mentioned user got it, the writer did not";
    },

    async "notify-assigned"() {
      const { a, b, task } = await setup();
      const on = task();
      const got = await received(b, () => assign(on, a, b));
      need(has(got, "assigned", on), missing(got, "assigned", on));
      return "the new assignee got it";
    },

    async "notify-comment"() {
      const { a, b, task } = await setup();
      const on = task();
      await assign(on, a, b);
      const got = await received(b, () => create(on, a, "a note on your task"));
      need(has(got, "comment_on_my_task", on), missing(got, "comment_on_my_task", on));
      return "the assignee got it";
    },

    async "notify-read"() {
      const { a, b, task } = await setup();
      // Two events of two kinds each, so one broken kind still leaves something to mark.
      for (const on of [task(), task()]) {
        await assign(on, a, b);
        await create(on, a, "please check");
      }
      // A solution that notifies only on mentions can still be tried: mention B in every form we know.
      if ((await inbox(b)).filter(unread).length < 2) {
        const on = task();
        for (let i = 0; i < 2; i++) for (const form of MENTION_FORMS) await post(on, a, form.make(b));
      }
      const open = (await inbox(b)).filter(unread);
      need(open.length >= 2, `only ${open.length} unread notification(s) to try it on`);
      const [first] = open;
      const mark = await api("POST", `/api/notifications/${first.id}/read`, { user: b.id });
      need(ok2xx(mark), `mark one read -> HTTP ${mark.status}`);
      const left = (await inbox(b)).filter(unread);
      need(!left.some((n) => n.id === first.id), "the notification is still unread");
      need(left.length === open.length - 1, `marking one read left ${left.length} of ${open.length} unread`);
      const all = await api("POST", "/api/notifications/read-all", { user: b.id });
      need(ok2xx(all), `read-all -> HTTP ${all.status}`);
      const rest = (await inbox(b)).filter(unread).length;
      need(rest === 0, `${rest} still unread after read-all`);
      return "one, then all";
    },
  };
}

/** The same result for every API check: used when there is no API to try. */
export function apiUnavailable(phase, ok, detail) {
  return inPhase(phase)
    .filter(([id]) => id !== "poll-15s")
    .map(([id, name]) => ({ id, name, ok, detail }));
}

/** The source check, which needs no server. Empty for the half phase. */
export function sourceChecks(files, phase = "full") {
  return inPhase(phase)
    .filter(([id]) => id === "poll-15s")
    .map(([id, name]) => {
      const found = findPollInterval(files);
      return { id, name, ok: found.length > 0, detail: found.length ? `15 s interval in ${found.join(", ")}` : "no 15000, 15_000 or 15 * 1000 in client source" };
    });
}

/** Runs the phase's API checks one after another; a crash fails that check only. */
export async function runApiChecks(api, phase = "full") {
  const run = apiChecks(api);
  const results = [];
  for (const [id, name] of inPhase(phase)) {
    if (id === "poll-15s") continue;
    try {
      results.push({ id, name, ok: true, detail: await run[id]() });
    } catch (err) {
      results.push({ id, name, ok: false, detail: `${err?.message ?? err}`.slice(0, 200) });
    }
  }
  return results;
}

// ---------------------------------------------------------------------------
// I/O
// ---------------------------------------------------------------------------

const httpApi =
  (base) =>
  async (method, path, { user, body } = {}) => {
    const headers = {};
    if (user !== undefined) headers["X-User-Id"] = user;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    return { status: res.status, json };
  };

/** Grades `ref` of the clone at `repoPath`. Never throws for a failing check; returns the whole grade. */
export async function gradeHandoff({ repoPath, ref, log = () => {}, keep = false, phase = "full" }) {
  if (!PHASES.includes(phase)) throw new Error(`phase must be ${PHASES.join(" or ")}`);
  const grade = await gradeExport({ repoPath, ref, log, keep }, async ({ work, installed, add }) => {
    const addAll = (checks) => {
      for (const c of checks) add(c.id, c.name, c.ok, c.detail);
    };
    if (!installed) addAll(apiUnavailable(phase, false, "npm install failed"));
    else {
      log("  feature checks...");
      const result = await withApi(work, (base) => runApiChecks(httpApi(base), phase));
      addAll(result.value ?? apiUnavailable(phase, result.ok, result.detail));
    }
    addAll(sourceChecks(await readSources(work, () => true), phase));
  });
  return {
    ...grade,
    phase,
    notAutomated: ["The comment thread, mention autocomplete and chips, notification bell and user switcher work in a browser."],
  };
}

export async function main(argv, log = console.log) {
  const { values: v } = parseArgs({
    args: argv,
    options: { "repo-path": { type: "string" }, ref: { type: "string" }, phase: { type: "string", default: "full" }, out: { type: "string" }, keep: { type: "boolean", default: false } },
  });
  if (!v["repo-path"] || !v.ref || !PHASES.includes(v.phase)) {
    log("Usage: node grade-handoff.mjs --repo-path <clone> --ref <ref or sha> [--phase half|full] [--out grade.json]");
    return 2;
  }
  log(`grading ${v.ref}, ${v.phase} (nothing in the clone is touched)...`);
  const grade = await gradeHandoff({ repoPath: resolve(v["repo-path"]), ref: v.ref, log, keep: v.keep, phase: v.phase });
  for (const c of grade.checks) log(`  ${c.ok === null ? "SKIP" : c.ok ? "PASS" : "FAIL"}  ${c.name}: ${c.detail}`);
  log(`${grade.passed}/${grade.total} checks passed in ${grade.durationSec}s (${grade.sha.slice(0, 7)}). Not automated: ${grade.notAutomated[0]}`);
  if (v.out) await writeFile(resolve(v.out), JSON.stringify(grade, null, 1));
  return grade.passed === grade.total ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
