// Runs both roles of start-run.mjs at the same time against scratch git repos (a bare "tasklane" remote
// holding a finished run, and a bare eval-data remote), with --rehearsal so nothing real is touched.
// It proves the destructive path: archive first, then reset staging and main, delete branches and cards,
// reset both clones, and hand off through the signal files.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const SCRIPT = fileURLToPath(new URL("./start-run.mjs", import.meta.url));
const ID = ["-c", "user.name=test", "-c", "user.email=test@example.com"];
const g = async (cwd, ...args) => (await run("git", [...ID, ...args], { cwd })).stdout.trim();

let root;
let remote;
let dataRemote;
const shas = {};

before(async () => {
  root = await mkdtemp(join(tmpdir(), "als-start-run-"));
  remote = join(root, "tasklane.git");
  dataRemote = join(root, "data.git");
  await run("git", ["init", "--bare", "-q", "-b", "main", remote]);
  await run("git", ["init", "--bare", "-q", "-b", "main", dataRemote]);

  // A baseline tasklane, then a finished run on top of it, the way r4 left it.
  const seed = join(root, "seed");
  await mkdir(seed);
  await g(seed, "init", "-q", "-b", "main");
  await g(seed, "remote", "add", "origin", remote);
  await writeFile(join(seed, "package.json"), JSON.stringify({ name: "tl", scripts: { seed: "node -e 0" } }));
  await g(seed, "add", "-A");
  await g(seed, "commit", "-q", "-m", "baseline");
  shas.baseline = await g(seed, "rev-parse", "HEAD");
  await g(seed, "tag", "v0-baseline");
  await g(seed, "branch", "staging");
  await g(seed, "push", "-q", "origin", "main", "staging", "v0-baseline");
  await g(seed, "checkout", "-q", "-b", "feature/old", "staging");
  await writeFile(join(seed, "old.txt"), "old run\n");
  await g(seed, "add", "-A");
  await g(seed, "commit", "-q", "-m", "old feature");
  await g(seed, "checkout", "-q", "staging");
  await g(seed, "merge", "-q", "--no-ff", "-m", "Merge feature/old into staging", "feature/old");
  shas.staging = await g(seed, "rev-parse", "HEAD");
  shas.feature = await g(seed, "rev-parse", "feature/old");
  await g(seed, "checkout", "-q", "main");
  await g(seed, "merge", "-q", "--ff-only", "staging"); // main drifted, as in r2
  shas.main = await g(seed, "rev-parse", "HEAD");
  await g(seed, "push", "-q", "origin", "staging", "main", "feature/old");
  await g(seed, "checkout", "-q", "--orphan", "agent-sync");
  await mkdir(join(seed, ".agents", "sessions"), { recursive: true });
  await writeFile(join(seed, ".agents", "sessions", "someone--abcd1234.json"), "{}");
  await g(seed, "add", "-A");
  await g(seed, "commit", "-q", "-m", "als: old card");
  await g(seed, "push", "-q", "origin", "agent-sync");

  // The eval-data remote already knows the last run (the script names the archive after it).
  const d = join(root, "data-seed");
  await mkdir(d);
  await g(d, "init", "-q", "-b", "eval-data");
  await g(d, "remote", "add", "origin", dataRemote);
  await mkdir(join(d, "runs", "s1-als-r4", "first"), { recursive: true });
  await writeFile(join(d, "runs", "s1-als-r4", "first", "who.json"), JSON.stringify({ recorderStartedAt: "2026-12-06T03:57:26.021Z" }));
  await writeFile(join(d, "runs", "s1-als-r4", "first", "grade.json"), JSON.stringify({ passed: 11, total: 11 }));
  await g(d, "add", "-A");
  await g(d, "commit", "-q", "-m", "seed");
  await g(d, "push", "-q", "origin", "eval-data");

  // Two clones: the first is on a finished-run state; the second also has a stale local branch.
  for (const who of ["first", "second"]) {
    const dir = join(root, who, "tasklane");
    await mkdir(join(root, who), { recursive: true });
    await run("git", ["clone", "-q", remote, dir]);
    await g(dir, "checkout", "-q", "staging");
  }
  const second = join(root, "second", "tasklane");
  await g(second, "checkout", "-q", "-b", "feature/reports", "staging");
  await writeFile(join(second, "stale.txt"), "stale\n");
  await g(second, "add", "-A");
  await g(second, "commit", "-q", "-m", "stale local work");
  await g(second, "checkout", "-q", "staging");
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

function runRole(role) {
  return new Promise((resolve) => {
    const args = [SCRIPT, "--rehearsal", "--yes", "--role", role, "--arm", "als", "--repo-path", join(root, role, "tasklane"), "--data-dir", join(root, `data-${role}`), "--data-remote", dataRemote, "--wait-minutes", "2"];
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (b) => (out += b));
    child.stderr.on("data", (b) => (out += b));
    child.on("close", (code) => resolve({ code, out }));
  });
}

test("both roles reset the remote and their clones, in order, and end ready", { timeout: 150_000 }, async () => {
  const [first, second] = await Promise.all([runRole("first"), runRole("second")]);
  assert.equal(first.code, 0, first.out);
  assert.equal(second.code, 0, second.out);

  // The remote is back at the baseline; the old run is archived under the last run's name.
  const refs = Object.fromEntries((await g(root, "ls-remote", remote)).split("\n").filter(Boolean).map((l) => l.split("\t").reverse()));
  assert.equal(refs["refs/heads/staging"], shas.baseline);
  assert.equal(refs["refs/heads/main"], shas.baseline);
  assert.equal(refs["refs/archive/s1-als-r4/staging"], shas.staging);
  assert.equal(refs["refs/archive/s1-als-r4/main"], shas.main);
  assert.equal(refs["refs/archive/s1-als-r4/feature/old"], shas.feature);
  assert.equal(refs["refs/heads/feature/old"], undefined);
  assert.equal(refs["refs/heads/agent-sync"], undefined);

  // Both clones are on staging at the baseline with nothing left over.
  for (const who of ["first", "second"]) {
    const dir = join(root, who, "tasklane");
    assert.equal(await g(dir, "rev-parse", "HEAD"), shas.baseline);
    assert.equal(await g(dir, "symbolic-ref", "--short", "HEAD"), "staging");
    assert.equal(await g(dir, "rev-parse", "main"), shas.baseline);
    assert.deepEqual((await g(dir, "for-each-ref", "--format=%(refname:short)", "refs/heads")).split("\n").sort(), ["main", "staging"]);
    assert.equal(await g(dir, "status", "--porcelain"), "");
  }

  assert.match(first.out, /archived as refs\/archive\/s1-als-r4\/staging/);
  assert.match(first.out, /PREFLIGHT OK/);
  assert.match(second.out, /PREFLIGHT OK/);
  assert.match(first.out, /SETUP DONE[\s\S]*Paste your prompt/);
  assert.match(second.out, /SETUP DONE[\s\S]*DON'T send it yet[\s\S]*prints GO/);
  // No --attempt was given: both work out the same next label (the last run was r4).
  assert.match(first.out, /run: s1-als-r5/);
  assert.match(second.out, /run: s1-als-r5/);
  // The second person waited for the first (it could not have reset before the remote was clean).
  assert.ok(second.out.indexOf("Waiting for the first person's remote reset") < second.out.indexOf("Reset this clone"));
});

test("it refuses to reset over an archive that differs from the current staging", { timeout: 60_000 }, async () => {
  // Put a new, unarchived result on staging, with the old archive still in place.
  const dir = join(root, "first", "tasklane");
  await g(dir, "fetch", "-q", "origin");
  await g(dir, "checkout", "-q", "staging");
  await writeFile(join(dir, "new.txt"), "a new run\n");
  await g(dir, "add", "-A");
  await g(dir, "commit", "-q", "-m", "new result");
  await g(dir, "push", "-q", "origin", "staging");
  const before = await g(dir, "ls-remote", "origin", "refs/heads/staging");

  const r = await new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, "--rehearsal", "--yes", "--role", "first", "--arm", "als", "--attempt", "r10", "--archive-as", "s1-als-r4", "--repo-path", dir, "--data-dir", join(root, "data-first"), "--data-remote", dataRemote], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (b) => (out += b));
    child.stderr.on("data", (b) => (out += b));
    child.on("close", (code) => resolve({ code, out }));
  });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /already exists at .* but staging is/);
  assert.equal(await g(dir, "ls-remote", "origin", "refs/heads/staging"), before, "staging must be untouched");
});
