#!/usr/bin/env node
/**
 * A stand-in for claude, to try duo.mjs without an agent (DUO_COMMAND). It runs the hooks that the clone's settings
 * install, the way Claude Code does, and "builds" by writing one line to a file that depends on the ticket.
 */
import { execFileSync, execSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
const arg = (name) => args[args.indexOf(name) + 1];
const prompt = arg("-p");
const session = args.includes("--resume") ? arg("--resume") : arg("--session-id");
const git = (...a) =>
  execFileSync("git", a, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
const settings = ".claude/settings.local.json";
const hooks = existsSync(settings) ? (JSON.parse(readFileSync(settings, "utf8")).hooks ?? {}) : {};
function fire(event, extra) {
  const command = hooks[event]?.[0]?.hooks[0].command;
  if (!command) return "";
  const input = { session_id: session, cwd: process.cwd(), hook_event_name: event, ...extra };
  const env = { ...process.env, CLAUDE_PROJECT_DIR: process.cwd() };
  const out = execSync(command, { input: JSON.stringify(input), env, encoding: "utf8" });
  if (out) console.error(`${event}: ${out}`);
  return out;
}
function push() {
  git("push", "-q", "-u", "origin", "HEAD");
  return fire("PostToolUse", {
    tool_name: "Bash",
    tool_input: { command: "git commit -qm x && git push -u origin HEAD" },
  });
}
const mergeStaging = () => {
  git("fetch", "-q");
  git("merge", "-q", "-X", "ours", "-m", "bring up to date", "origin/staging");
};

const followUp = prompt.startsWith("Your branch no longer works");
const told = fire("UserPromptSubmit", { prompt });
const duplicate = /search|look a task up|archiv|put a task away/i.test(prompt);
if (followUp) {
  mergeStaging();
  push();
} else if (
  !(duplicate && /working on it|merged into|pushed to/.test(told) && /search|archiv/i.test(told))
) {
  const who = git("config", "user.name");
  git("checkout", "-q", "staging");
  git("checkout", "-q", "-b", `feature/${who}-${session.slice(0, 4)}`);
  // Everything but the unrelated round changes the same line, so it conflicts.
  const file = /projects page|recently finished|dark theme|spreadsheet/i.test(prompt)
    ? `${who}.txt`
    : "README.md";
  await new Promise((r) => setTimeout(r, 1500));
  appendFileSync(file, `${who} ${session}\n`);
  git("add", "-A");
  git("commit", "-qm", "work");
  if (push()) {
    mergeStaging();
    push();
  }
}
console.log(
  JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 1,
    total_cost_usd: 0,
    session_id: session,
  }),
);
