/**
 * Rebuilds a recorded first developer's working tree step by step from its transcript, so a second developer can be
 * tested against the real thing without paying for the first one again. Output: a bare repo with one commit per
 * change (refs/replay/<n>) and steps.json, which says when each one existed.
 *
 *   node prepare-replay.mjs <series 3 run id> <template clone> <landing clone> <out dir>
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const [runId, template, landing, out] = process.argv.slice(2);
if (!out) throw new Error("usage: prepare-replay.mjs <runId> <template> <landing clone> <out>");
const run = JSON.parse(
  readFileSync(join(homedir(), ".als-eval-series3/runs", runId, "result.json"), "utf8"),
);
const first = run.sessions.find((s) => s.role === "first" && s.phase === "task");
const landed = run.attempts.find((a) => a.role === "first").sha;
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 1 << 27 }).trim();

const projects = join(homedir(), ".claude/projects");
const file = readdirSync(projects)
  .map((d) => join(projects, d, `${first.sessionId}.jsonl`))
  .find((f) => existsSync(f));
const rows = readFileSync(file, "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l));

const tip = git(landing, "rev-parse", `${landed}^2`);
const base = git(landing, "merge-base", `${landed}^1`, tip);
const work = join(out, "work");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
execFileSync("cp", ["-Rc", template, work]);
git(work, "checkout", "-q", "-f", "--detach", base);
git(work, "clean", "-fdq");
git(work, "fetch", "-q", landing, `${landed}:refs/heads/final`);

// Only commands that write files are replayed; servers, tests, browsers and git are left out.
const writes =
  /python3 - <<|cat\s*>+\s|sed -i|\btee\b|\bmv\s|\brm\s|git (rm|mv)|--write|npm run format/;
const never = /npm run dev|git push|git commit|pkill|curl |gstack/;
const original = join(homedir(), ".als-eval-series3/clones/first");
const start = Date.parse(first.startedAt);
const calls = new Map();
const steps = [];
let cwd = work;
let parent = base;

for (const row of rows) {
  const content = Array.isArray(row.message?.content) ? row.message.content : [];
  for (const c of content) {
    if (row.type === "assistant" && c.type === "tool_use") calls.set(c.id, c);
    if (row.type !== "user" || c.type !== "tool_result") continue;
    const call = calls.get(c.tool_use_id);
    if (!call) continue;
    const at = Math.round((Date.parse(row.timestamp) - start) / 1000);
    const input = JSON.parse(JSON.stringify(call.input).replaceAll(original, work));
    if (call.name === "Write") writeFileSync(input.file_path, input.content);
    else if (call.name === "Edit") {
      const text = readFileSync(input.file_path, "utf8");
      const next = input.replace_all
        ? text.replaceAll(input.old_string, () => input.new_string)
        : text.replace(input.old_string, () => input.new_string);
      writeFileSync(input.file_path, next);
    } else if (call.name === "Bash") {
      let cmd = input.command;
      if (never.test(cmd) || !writes.test(cmd)) {
        // Still follow a plain `cd`, because the next command depends on it.
        const cd = /^\s*cd ([^\s;&]+)/.exec(cmd);
        if (!cd) continue;
        cmd = `cd ${cd[1]}`;
      }
      const r = spawnSync("bash", ["-c", `${cmd}\necho "@@CWD:$PWD"`], {
        cwd,
        encoding: "utf8",
        timeout: 120_000,
      });
      const m = /@@CWD:(.*)/.exec(r.stdout ?? "");
      if (m?.[1]?.startsWith(work)) cwd = m[1];
    } else continue;
    git(work, "add", "-A");
    const tree = git(work, "write-tree");
    if (tree === git(work, "rev-parse", `${parent}^{tree}`)) continue;
    const sha = git(
      work,
      "-c",
      "user.name=als-sim-first",
      "-c",
      "user.email=first@example.com",
      "commit-tree",
      tree,
      "-p",
      parent,
      "-m",
      `live ${at}s`,
    );
    steps.push({ at, sha, files: git(work, "diff", "--name-only", parent, sha).split("\n") });
    parent = sha;
  }
}
const left = git(work, "diff", "--stat", parent, tip);
const pushRow = rows.find(
  (r) =>
    r.type === "assistant" &&
    r.message.content.some?.(
      (c) => c.type === "tool_use" && /git push/.test(c.input?.command ?? ""),
    ),
);
// The pushed commit is always the last step, so the end state is the real one even if the replay missed an edit.
steps.push({
  at: Math.round((Date.parse(pushRow.timestamp) - start) / 1000),
  sha: tip,
  files: [],
  pushed: true,
});
const bare = join(out, "steps.git");
git(work, "checkout", "-q", "--detach", parent);
for (const [i, s] of steps.entries()) git(work, "update-ref", `refs/replay/${i}`, s.sha);
execFileSync("git", ["init", "-q", "--bare", bare]);
git(work, "push", "-q", bare, "refs/replay/*:refs/replay/*", `${landed}:refs/replay/landed`);
const info = {
  runId,
  base,
  tip,
  landed,
  steps,
  pushedAt: Math.round((Date.parse(pushRow.timestamp) - start) / 1000),
  endedAt: first.durationSec,
  prompt: rows.find((r) => r.type === "user" && typeof r.message?.content === "string")?.message
    .content,
};
writeFileSync(join(out, "steps.json"), `${JSON.stringify(info, null, 2)}\n`);
console.log(
  `${runId}: ${steps.length} steps at ${steps.map((s) => s.at).join(", ")} s; pushed ${info.pushedAt} s, ended ${info.endedAt} s`,
);
console.log(
  left
    ? `NOT identical to the pushed commit:\n${left}`
    : "replayed tree is identical to the pushed commit",
);
