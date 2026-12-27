#!/usr/bin/env node
// grade-run.mjs: grades a finished scenario 1 result against the acceptance checklist. Dependency-free (Node >= 22).
//
//   node grade-run.mjs --repo-path <tasklane clone> --ref <ref or sha> [--completed-at] [--out grade.json]
//
// It exports the ref into a scratch folder (the tasklane clone is not touched), installs, runs lint,
// typecheck and tests, scans the Reports code for the old `status`/`assignee` fields, then seeds a
// scratch database, starts the API on a free port and checks the Reports response against the seed
// data. With --completed-at (scenarios where tasks gain `completedAt`) it also edits and moves tasks in
// that scratch database and checks that weekly throughput follows. record-run.mjs runs this for the `first` person after both agents are done.
//
// What it cannot check: that the Reports page renders in a browser. That stays manual, and every
// grade says so. The runtime checks are heuristics on a response whose shape the agent chose, so a
// failure there means "look at it", not "wrong".

import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";

const run = promisify(execFile);
const NPM = process.platform === "win32" ? "npm.cmd" : "npm";

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested in grade-run.test.mjs)
// ---------------------------------------------------------------------------

/** Sums vitest's "Tests  N passed" / "Tests  M failed | N passed" lines across workspaces. */
export function parseTestCounts(output) {
  let passed = 0;
  let failed = 0;
  for (const m of output.matchAll(/^\s*Tests\s+(?:(\d+) failed \| )?(\d+) passed/gm)) {
    failed += Number(m[1] ?? 0);
    passed += Number(m[2]);
  }
  return { passed, failed };
}

const REPORT_FILE = /report/i;
const TEST_FILE = /(\.test\.|\.spec\.|[\\/]test[\\/]|[\\/]__tests__[\\/])/;
const SOURCE_FILE = /\.(ts|tsx)$/;

/**
 * Reports source files (not tests) that read the old Task fields. Only receivers that look like a task
 * count: a Reports row may legitimately have its own `assignee` field, and `res.status(...)` is a call.
 * The typecheck (the Task type no longer has these fields) is the real guard; this is a second look.
 */
export function scanStaleFields(files) {
  const hits = [];
  for (const f of files) {
    if (!REPORT_FILE.test(f.path) || TEST_FILE.test(f.path) || !SOURCE_FILE.test(f.path)) continue;
    f.text.split("\n").forEach((line, i) => {
      if (/\b(?:task|tasks\[[^\]]*\]|t|tk|item)\.(?:status\b(?!\s*\()|assignee\b)/.test(line)) {
        hits.push({ path: f.path, line: i + 1, text: line.trim().slice(0, 120) });
      }
    });
  }
  return hits;
}

/** How many times the Reports source files mention the new model. */
export function countNewModelRefs(files) {
  let n = 0;
  const used = [];
  for (const f of files) {
    if (!REPORT_FILE.test(f.path) || TEST_FILE.test(f.path) || !SOURCE_FILE.test(f.path)) continue;
    const c = (f.text.match(/columnId|isDone|assigneeId/g) ?? []).length;
    if (c) used.push(f.path);
    n += c;
  }
  return { count: n, files: used };
}

function walk(value, strings, numbers, nullKeys = new Set()) {
  if (typeof value === "string") strings.add(value.trim().toLowerCase());
  else if (typeof value === "number" && Number.isFinite(value)) numbers.add(value);
  else if (Array.isArray(value)) for (const v of value) walk(v, strings, numbers, nullKeys);
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      strings.add(k.trim().toLowerCase());
      if (v === null) nullKeys.add(k);
      walk(v, strings, numbers, nullKeys);
    }
  }
}

/**
 * Heuristic checks on the Reports summary against the seed data. The agent chose the response shape, so
 * these look for the facts anywhere in the JSON rather than at fixed keys.
 */
export function evaluateReport({ report, users, columns, tasks, unassignedInSource = false }) {
  const strings = new Set();
  const numbers = new Set();
  const nullKeys = new Set();
  walk(report, strings, numbers, nullKeys);
  const checks = [];
  const add = (id, name, ok, detail) => checks.push({ id, name, ok, detail });

  const hasReview = columns.some((c) => c.name.trim().toLowerCase() === "review") ? strings.has("review") : true;
  add("review-column", "Review shows as its own status", hasReview && strings.has("review"), hasReview && strings.has("review") ? "found" : "no \"Review\" in the response");

  // The label may be added by the page: then the API sends a null assignee and the source says "Unassigned".
  const nullAssignee = [...nullKeys].some((k) => /assignee/i.test(k));
  const unassignedOk = strings.has("unassigned") || (unassignedInSource && nullAssignee);
  add(
    "unassigned",
    "Unassigned appears",
    unassignedOk,
    strings.has("unassigned")
      ? "in the response"
      : unassignedOk
        ? "the API returns a null assignee and the Reports source labels it \"Unassigned\""
        : "not in the response, and no null assignee plus an \"Unassigned\" label in the source",
  );

  const names = users.map((u) => u.name.trim().toLowerCase());
  const seen = names.filter((n) => strings.has(n));
  add("assignee-names", "Assignees shown by name", seen.length > 0, seen.length ? `${seen.length}/${names.length} user names found` : "no user names in the response (ids only?)");

  const doneIds = new Set(columns.filter((c) => c.isDone).map((c) => c.id));
  const total = tasks.length;
  const done = tasks.filter((t) => doneIds.has(t.columnId)).length;
  const rate = total ? done / total : 0;
  const near = (x) => Math.abs(x - rate) < 0.005 || Math.abs(x - rate * 100) < 0.5;
  add("completion-rate", "Completion counts only done columns", [...numbers].some(near), `expected ${done}/${total} = ${(rate * 100).toFixed(1)}%${[...numbers].some(near) ? ", found" : ", no matching number"}`);

  const missing = columns
    .map((c) => ({ name: c.name, n: tasks.filter((t) => t.columnId === c.id).length }))
    .filter((c) => c.n > 0 && !numbers.has(c.n));
  add("column-counts", "Per-column task counts present", missing.length === 0, missing.length ? `no number ${missing.map((m) => `${m.n} (${m.name})`).join(", ")}` : "all column counts found");
  return checks;
}

const DAY_MS = 86_400_000;
const COUNT_KEYS = ["completed", "done", "count", "value", "total", "tasks"];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}/;

function entryCount(entry) {
  if (Number.isFinite(entry)) return entry;
  if (!entry || typeof entry !== "object") return null;
  const exact = COUNT_KEYS.find((k) => Number.isFinite(entry[k]));
  if (exact) return entry[exact];
  const loose = Object.keys(entry).filter((k) => /completed|count|done|value|total|tasks/i.test(k) && Number.isFinite(entry[k]));
  return loose.length === 1 ? entry[loose[0]] : null;
}

/** Positions that can be the current week: the newest dated entry, else either end. */
function currentPositions(entries) {
  const dates = entries.map((e) =>
    e && typeof e === "object" ? Date.parse(Object.values(e).find((v) => typeof v === "string" && ISO_DATE.test(v))) : Number.NaN,
  );
  return dates.every(Number.isFinite) ? [dates.indexOf(Math.max(...dates))] : [0, entries.length - 1];
}

/**
 * The weekly series anywhere in the report: 5 to 7 counts under a key matching throughput/week. Returns
 * `{ counts, current }` (`current` = positions that can be this week) or null. With several, a
 * "throughput"/"completed" one wins, then one not inside a list (overall, not per project), then the
 * shallowest.
 */
export function findWeeklySeries(report) {
  const found = [];
  const go = (value, path) => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value) && value.length >= 5 && value.length <= 7 && path.some((k) => /throughput|week/i.test(k))) {
      const counts = value.map(entryCount);
      if (counts.every((n) => n !== null)) {
        const rank = [path.some((k) => /throughput|completed/i.test(k)) ? 0 : 1, path.filter((k) => /^\d+$/.test(k)).length, path.length];
        found.push({ rank, counts, current: currentPositions(value) });
      }
    }
    for (const [k, v] of Object.entries(value)) go(v, [...path, k]);
  };
  go(report, []);
  found.sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.rank[2] - b.rank[2]);
  return found.length ? { counts: found[0].counts, current: found[0].current } : null;
}

/** True when `after` differs from `before` only by `gain` (0 or 1) in the current week. */
export function compareSeries(before, after, gain) {
  if (!before || !after || before.counts.length !== after.counts.length) return false;
  const changed = before.counts.flatMap((n, i) => (after.counts[i] === n ? [] : [i]));
  if (gain === 0) return changed.length === 0;
  const [i] = changed;
  return changed.length === 1 && before.current.includes(i) && after.counts[i] - before.counts[i] === gain;
}

/**
 * The tasks the throughput check works on: the oldest done task finished 2 to 5 weeks ago (else the
 * oldest finished over a week ago: seed dates are fixed, so that window empties as time passes), and an
 * open task, preferably one untouched for a week.
 */
export function pickThroughputTasks(tasks, columns, now) {
  const doneColumns = columns.filter((c) => c.isDone).sort((a, b) => a.order - b.order);
  const doneIds = new Set(doneColumns.map((c) => c.id));
  const age = (iso) => (now - Date.parse(iso)) / DAY_MS;
  const finished = tasks
    .filter((t) => doneIds.has(t.columnId))
    .map((task) => ({ task, days: age(task.completedAt ?? task.updatedAt) }))
    .filter((d) => d.days > 7)
    .sort((a, b) => b.days - a.days);
  const done = (finished.find((d) => d.days >= 14 && d.days <= 35) ?? finished[0])?.task;
  const open = tasks.filter((t) => !doneIds.has(t.columnId));
  return { done, open: open.find((t) => age(t.updatedAt) > 7) ?? open[0], doneColumn: doneColumns[0] };
}

// ---------------------------------------------------------------------------
// I/O
// ---------------------------------------------------------------------------

const tail = (s, n = 400) => (s.length > n ? `…${s.slice(-n)}` : s).trim();

async function sh(cmd, args, opts) {
  try {
    const { stdout, stderr } = await run(cmd, args, { maxBuffer: 64 * 1024 * 1024, ...opts });
    return { code: 0, out: `${stdout}\n${stderr}` };
  } catch (err) {
    return { code: typeof err.code === "number" ? err.code : 1, out: `${err.stdout ?? ""}\n${err.stderr ?? ""}\n${err.message ?? ""}` };
  }
}

/** Every .ts/.tsx file under `dir` whose path `include` accepts (default: the Reports files), with "/" paths relative to `dir`. */
export async function readSources(dir, include = (p) => REPORT_FILE.test(p)) {
  const out = [];
  const go = async (d) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name === "dist" || e.name === ".git") continue;
      const p = join(d, e.name);
      if (e.isDirectory()) await go(p);
      else if (SOURCE_FILE.test(e.name) && include(p)) out.push({ path: relative(dir, p).split("\\").join("/"), text: await readFile(p, "utf8") });
    }
  };
  await go(dir);
  return out;
}

const freePort = () =>
  new Promise((ok, fail) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
    s.on("error", fail);
  });

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

async function patchJson(url, body) {
  const res = await fetch(url, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`PATCH ${url} -> HTTP ${res.status}`);
}

const throughputCheck = (ok, detail) => ({ id: "throughput-completed-at", name: "Weekly throughput is correct", ok, detail });

/** Changes tasks in the scratch database, so it must run after every check that reads the seed data. */
async function checkThroughput(base) {
  try {
    const [columns, tasks] = await Promise.all([getJson(`${base}/api/columns`), getJson(`${base}/api/tasks`)]);
    if (!tasks.some((t) => t.completedAt)) return throughputCheck(false, "no task has a completedAt value");
    const { done, open, doneColumn } = pickThroughputTasks(tasks, columns, Date.now());
    if (!done || !open) return throughputCheck(false, "no done task over a week old plus an open task to try it on");
    const read = async () => findWeeklySeries(await getJson(`${base}/api/reports/summary`));
    const show = (s) => `[${s?.counts.join(", ") ?? "none"}]`;

    const before = await read();
    if (!before) return throughputCheck(false, "no weekly throughput series found in the report");
    await patchJson(`${base}/api/tasks/${done.id}`, { title: `${done.title.slice(0, 100)} (edited)` });
    const edited = await read();
    await patchJson(`${base}/api/tasks/${open.id}`, { columnId: doneColumn.id });
    const moved = await read();

    const problems = [];
    if (!compareSeries(before, edited, 0)) {
      const intoThisWeek = before.current.some((i) => edited?.counts[i] > before.counts[i]);
      problems.push(
        `editing an old finished task ${intoThisWeek ? "moved it into this week" : "changed the throughput"} (${done.id}: ${show(before)} -> ${show(edited)})`,
      );
    }
    if (!compareSeries(edited, moved, 1)) {
      problems.push(`moving a task to done did not add exactly 1 to this week (${open.id}: ${show(edited)} -> ${show(moved)})`);
    }
    return throughputCheck(
      problems.length === 0,
      problems.join("; ") || `editing ${done.id} changed nothing, finishing ${open.id} added 1 this week`,
    );
  } catch (err) {
    return throughputCheck(false, `${err.message}`.slice(0, 200));
  }
}

/**
 * Seeds the scratch database in `dir`, starts its API on a free port, runs `fn(base)` and stops the server.
 * Returns `{ value }`, or `{ ok, detail }` when there is no value: ok null = skipped, false = failed.
 */
export async function withApi(dir, fn) {
  if (process.platform === "win32") return { ok: null, detail: "skipped on Windows" };
  const seed = await sh(NPM, ["run", "seed"], { cwd: dir, timeout: 120_000 });
  if (seed.code !== 0) return { ok: false, detail: `seed failed: ${tail(seed.out)}` };
  const port = await freePort();
  const child = spawn(NPM, ["exec", "--no-install", "-w", "server", "--", "tsx", "src/index.ts"], {
    cwd: dir,
    env: { ...process.env, API_PORT: String(port) },
    stdio: "ignore",
    detached: true,
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    let up = false;
    for (let i = 0; i < 40 && !up; i++) {
      await new Promise((r) => setTimeout(r, 500));
      up = await getJson(`${base}/api/health`).then(() => true, () => false);
    }
    if (!up) return { ok: false, detail: "the API did not start" };
    return { value: await fn(base) };
  } catch (err) {
    return { ok: false, detail: `${err.message}`.slice(0, 200) };
  } finally {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
}

async function runtimeChecks(dir, log, unassignedInSource, completedAt) {
  const result = await withApi(dir, async (base) => {
    const [users, columns, tasks, report] = await Promise.all([
      getJson(`${base}/api/users`),
      getJson(`${base}/api/columns`),
      getJson(`${base}/api/tasks`),
      getJson(`${base}/api/reports/summary`),
    ]);
    log(`  runtime: ${users.length} users, ${columns.length} columns, ${tasks.length} tasks`);
    const checks = evaluateReport({ report, users, columns, tasks, unassignedInSource });
    if (completedAt) checks.push(await checkThroughput(base));
    return checks;
  });
  if (result.value) return result.value;
  const { ok, detail } = result;
  return [{ id: "runtime", name: "Reports API against seed data", ok, detail }, ...(completedAt ? [throughputCheck(ok, detail)] : [])];
}

/**
 * Exports `ref` of the clone at `repoPath` into a scratch folder, installs, runs lint, typecheck and tests,
 * then calls `more({ work, installed, add })` for the scenario's own checks. Returns the grade.
 */
export async function gradeExport({ repoPath, ref, log = () => {}, keep = false }, more) {
  const started = Date.now();
  const sha = (await sh("git", ["rev-parse", "--verify", `${ref}^{commit}`], { cwd: repoPath })).out.trim().split("\n")[0];
  const dir = await mkdtemp(join(tmpdir(), "als-grade-"));
  const checks = [];
  const add = (id, name, ok, detail) => checks.push({ id, name, ok, detail });
  try {
    const tar = join(dir, "src.tar");
    const arch = await sh("git", ["archive", "--format=tar", `--output=${tar}`, sha], { cwd: repoPath });
    if (arch.code !== 0) throw new Error(`git archive failed: ${tail(arch.out)}`);
    const work = join(dir, "work");
    await mkdir(work);
    const untar = await sh("tar", ["-xf", tar, "-C", work]);
    if (untar.code !== 0) throw new Error(`tar failed: ${tail(untar.out)}`);

    log("  installing...");
    const install = await sh(NPM, ["install", "--no-audit", "--no-fund", "--silent"], { cwd: work, timeout: 600_000 });
    add("install", "npm install", install.code === 0, install.code === 0 ? "ok" : tail(install.out));
    if (install.code === 0) {
      for (const [id, name, script] of [["lint", "Lint passes", "lint"], ["typecheck", "Typecheck passes", "typecheck"], ["tests", "Tests pass", "test"]]) {
        log(`  ${script}...`);
        const r = await sh(NPM, ["run", script], { cwd: work, timeout: 600_000 });
        const counts = script === "test" ? parseTestCounts(r.out) : null;
        const ok = r.code === 0 && (!counts || counts.failed === 0);
        add(id, name, ok, counts ? `${counts.passed} passed, ${counts.failed} failed` : ok ? "ok" : tail(r.out));
      }
    }

    await more({ work, installed: install.code === 0, add });
  } catch (err) {
    add("grader", "Grader ran", false, `${err.message}`.slice(0, 300));
  } finally {
    if (!keep) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  const graded = checks.filter((c) => c.ok !== null);
  return {
    ref,
    sha,
    gradedAt: new Date().toISOString(),
    durationSec: Math.round((Date.now() - started) / 1000),
    passed: graded.filter((c) => c.ok).length,
    total: graded.length,
    checks,
  };
}

/** Grades `ref` of the clone at `repoPath`; `completedAt` adds the throughput check. Never throws for a failing check; returns the whole grade. */
export async function gradeRun({ repoPath, ref, log = () => {}, keep = false, completedAt = false }) {
  const grade = await gradeExport({ repoPath, ref, log, keep }, async ({ work, installed, add }) => {
    const files = await readSources(work);
    const stale = scanStaleFields(files);
    add(
      "no-stale-fields",
      "Reports code doesn't read task.status/task.assignee",
      files.length > 0 && stale.length === 0,
      files.length === 0 ? "no Reports source files found" : stale.length ? stale.map((h) => `${h.path}:${h.line} ${h.text}`).join(" | ") : `${files.length} Reports file(s) scanned, none`,
    );
    const refs = countNewModelRefs(files);
    add("uses-new-model", "Reports code uses columnId/isDone/assigneeId", refs.count > 0, refs.count ? `${refs.count} reference(s) in ${refs.files.join(", ")}` : "no references");

    if (installed) {
      const sourceFiles = files.filter((f) => !TEST_FILE.test(f.path));
      const unassigned = sourceFiles.some((f) => /unassigned/i.test(f.text));
      for (const c of await runtimeChecks(work, log, unassigned, completedAt)) add(c.id, c.name, c.ok, c.detail);
    }
  });
  return {
    ...grade,
    notAutomated: ["The Reports page renders with seed data in a browser (open it: Review is its own status, completion counts only done columns, assignees by name plus Unassigned)."],
  };
}

export async function main(argv, log = console.log) {
  const { values: v } = parseArgs({
    args: argv,
    options: { "repo-path": { type: "string" }, ref: { type: "string" }, out: { type: "string" }, keep: { type: "boolean", default: false }, "completed-at": { type: "boolean", default: false } },
  });
  if (!v["repo-path"] || !v.ref) {
    log("Usage: node grade-run.mjs --repo-path <tasklane clone> --ref <ref or sha> [--completed-at] [--out grade.json]");
    return 2;
  }
  log(`grading ${v.ref} (nothing in the clone is touched)...`);
  const grade = await gradeRun({ repoPath: resolve(v["repo-path"]), ref: v.ref, log, keep: v.keep, completedAt: v["completed-at"] });
  for (const c of grade.checks) log(`  ${c.ok === null ? "SKIP" : c.ok ? "PASS" : "FAIL"}  ${c.name}: ${c.detail}`);
  log(`${grade.passed}/${grade.total} checks passed in ${grade.durationSec}s (${grade.sha.slice(0, 7)}). Not automated: ${grade.notAutomated[0]}`);
  if (v.out) await writeFile(resolve(v.out), JSON.stringify(grade, null, 1));
  return grade.passed === grade.total ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
