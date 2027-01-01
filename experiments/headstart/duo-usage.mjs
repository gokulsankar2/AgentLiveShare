/** What one simulated session cost and what its agent was told, from its transcript. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Price of each kind of token relative to an output token. */
export const WEIGHTS = { output: 1, input: 1 / 5, cacheWrite: 1 / 4, cacheRead: 1 / 50 };
export const KINDS = Object.keys(WEIGHTS);
export const weigh = (usage) => KINDS.reduce((sum, k) => sum + usage[k] * WEIGHTS[k], 0);

/** Adds up a transcript's lines. A message is logged once per block, so each id counts once. */
export function summarize(lines) {
  const messages = new Map();
  const told = [];
  let said = "";
  for (const line of lines) {
    if (!line.trim()) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      continue; // a half-written last line
    }
    if (r.type === "assistant" && r.message?.usage) {
      const u = r.message.usage;
      const seen = messages.get(r.message.id) ?? {
        output: 0,
        input: 0,
        cacheWrite: 0,
        cacheRead: 0,
      };
      messages.set(r.message.id, {
        output: Math.max(seen.output, u.output_tokens ?? 0),
        input: Math.max(seen.input, u.input_tokens ?? 0),
        cacheWrite: Math.max(seen.cacheWrite, u.cache_creation_input_tokens ?? 0),
        cacheRead: Math.max(seen.cacheRead, u.cache_read_input_tokens ?? 0),
      });
      const text = (r.message.content ?? []).filter((c) => c.type === "text").at(-1)?.text;
      if (text && !r.isSidechain) said = text;
    }
    const a = r.type === "attachment" ? r.attachment : undefined;
    // What the agent waited for, and what came in from the background.
    const text =
      a?.type === "hook_additional_context"
        ? [a.content].flat().join("\n")
        : a?.type === "async_hook_response"
          ? a.response?.hookSpecificOutput?.additionalContext
          : undefined;
    if (text && /teammate_data|Your local `/.test(text)) {
      const event = a.type === "async_hook_response" ? "background" : a.hookEvent;
      told.push({ at: r.timestamp, event, text });
    }
  }
  const usage = { output: 0, input: 0, cacheWrite: 0, cacheRead: 0 };
  for (const m of messages.values()) for (const k of KINDS) usage[k] += m[k];
  return { usage, told, said };
}

/** The session's own transcript and those of its subagents. */
export function readSession(sessionId, projects = join(homedir(), ".claude/projects")) {
  const folder = readdirSync(projects)
    .map((d) => join(projects, d))
    .find((d) => existsSync(join(d, `${sessionId}.jsonl`)));
  const main = summarize(
    folder ? readFileSync(join(folder, `${sessionId}.jsonl`), "utf8").split("\n") : [],
  );
  const subs = folder ? join(folder, sessionId, "subagents") : "";
  if (subs && existsSync(subs))
    for (const f of readdirSync(subs).filter((f) => f.endsWith(".jsonl"))) {
      const { usage } = summarize(readFileSync(join(subs, f), "utf8").split("\n"));
      for (const k of KINDS) main.usage[k] += usage[k];
    }
  return { ...main, tokens: Math.round(weigh(main.usage)) };
}
