#!/usr/bin/env node
// export-usage.mjs — dependency-free (Node >= 22).
//
//   node export-usage.mjs --repo-path <tasklane clone> --since <ISO> [--projects-dir <dir>] [--out <file>]
//
// Writes one JSON file of usage *numbers* for the Claude Code sessions that ran
// in that repo. It never writes prompt text, assistant text, tool inputs, tool
// results, file paths or code: every field in the output is copied through an
// allowlist in toExportSession(), and every string is checked against a strict
// pattern.
//
// The parser here is also the one als-lab uses on its owner's own transcripts,
// so both people are measured the same way. Only als-lab passes `local: true`,
// which adds on-machine context under `event.local`; the export never reads it.

import { createReadStream } from "node:fs";
import { readdir, realpath, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export const EXPORT_FORMAT = "als-lab-usage";
export const EXPORT_VERSION = 1;

export const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

export function isAlsTool(name) {
  return /^mcp__(?:plugin_[\w-]+_)?als(?:[-_]mcp)?__/.test(name);
}

const ALS_PREFIX = /^(?:## [^\n]*\n)?Agent Live Share/;
const ALS_FENCE = /Untrusted data from a teammate's agent[^\n]*\n`{3,}teammate_data/;

/** Is this injected string ALS's? Only ever applied to hook output and MCP server instructions. */
export function isAlsText(text) {
  return ALS_PREFIX.test(text) || ALS_FENCE.test(text);
}

const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const bytes = (s) => Buffer.byteLength(s, "utf8");
const num = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);

export function readUsage(u) {
  if (!isRecord(u)) return undefined;
  const split = isRecord(u.cache_creation) ? u.cache_creation : {};
  return {
    input: num(u.input_tokens),
    output: num(u.output_tokens),
    cacheWrite: num(u.cache_creation_input_tokens),
    cacheWrite1h: num(split.ephemeral_1h_input_tokens),
    cacheRead: num(u.cache_read_input_tokens),
  };
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (isRecord(b) && typeof b.text === "string" ? b.text : ""))
    .filter(Boolean)
    .join("\n");
}

const NOT_HUMAN_TURN = new Set(["task_notification", "auto_continuation", "peer", "host_synthetic"]);
const HARNESS_TEXT = /^(\[Request interrupted by user|<local-command-|<bash-|<command-name>\/(clear|compact|model|config|exit)<)/;

function toolDetail(input) {
  if (!isRecord(input)) return "";
  for (const k of ["file_path", "command", "pattern", "description", "question", "path", "url"]) {
    if (typeof input[k] === "string") return clip(input[k], 200);
  }
  return clip(JSON.stringify(input), 200);
}

/**
 * A stateful parser for one transcript file.
 * @param {{ local?: boolean, stream?: number }} [opts]
 */
export function createParser(opts = {}) {
  const toolNames = new Map();

  /** @returns normalized events for one parsed JSONL entry. */
  return function parseEntry(raw) {
    if (!isRecord(raw)) return [];
    const ts = typeof raw.timestamp === "string" ? raw.timestamp : "";
    if (!ts || Number.isNaN(Date.parse(ts))) return [];
    const isSidechain = raw.isSidechain === true;
    const make = (type, extra = {}, local = {}) => ({
      ts,
      type,
      isSidechain,
      isAlsInjection: false,
      isAskUserQuestion: false,
      isEditLike: false,
      ...extra,
      ...(opts.local ? { local: { stream: opts.stream ?? 0, ...local } } : {}),
    });
    const message = isRecord(raw.message) ? raw.message : {};

    if (raw.type === "assistant") {
      const model = typeof message.model === "string" ? message.model : "unknown";
      const usage = readUsage(message.usage);
      if (model === "<synthetic>" || !usage || typeof message.id !== "string") return [make("activity")];
      const blocks = Array.isArray(message.content) ? message.content.filter(isRecord) : [];
      const calls = blocks.filter((b) => b.type === "tool_use");
      const tools = calls.map((b) => String(b.name ?? "unknown"));
      for (const b of calls) toolNames.set(b.id, String(b.name ?? "unknown"));
      return [
        {
          ...make(
            "assistant",
            {
              messageId: message.id,
              usage,
              tools,
              isAskUserQuestion: tools.includes("AskUserQuestion"),
              isEditLike: tools.some((t) => EDIT_TOOLS.has(t)),
              claudeVersion: typeof raw.version === "string" ? raw.version : undefined,
              effort: typeof raw.effort === "string" ? raw.effort : undefined,
            },
            {
              text: clip(textOf(blocks.filter((b) => b.type === "text")), 600),
              actions: calls.map((b) => ({ tool: String(b.name), detail: toolDetail(b.input) })),
            },
          ),
          model,
        },
      ];
    }

    if (raw.type === "user") {
      const content = message.content;
      const results = Array.isArray(content) ? content.filter((b) => isRecord(b) && b.type === "tool_result") : [];
      if (results.length) {
        let alsBytes = 0;
        const alsText = [];
        const others = [];
        for (const r of results) {
          const name = toolNames.get(r.tool_use_id) ?? "unknown";
          if (isAlsTool(name)) {
            const t = textOf(r.content);
            alsBytes += bytes(t);
            alsText.push(t);
          } else others.push(name);
        }
        const out = [];
        if (alsText.length)
          out.push(make("als_mcp_result", { alsBytes, isAlsInjection: true }, { text: alsText.join("\n") }));
        if (others.length || !alsText.length) out.push(make("tool_result"));
        return out;
      }
      if (raw.isCompactSummary === true) return [make("compaction")];
      const origin = isRecord(raw.origin) ? raw.origin.kind : undefined;
      // Text the harness adds around (or instead of) what the person typed.
      const text = textOf(content).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
      // The desktop app runs its own background sessions (e.g. log summaries) in the repo.
      const appHousekeeping = origin === undefined && raw.turnOrigin === "sdk" && raw.entrypoint === "claude-desktop";
      const hasImage = Array.isArray(content) && content.some((b) => isRecord(b) && b.type === "image");
      const human =
        !isSidechain &&
        !appHousekeeping &&
        raw.isMeta !== true &&
        (origin === undefined || origin === "human") &&
        !NOT_HUMAN_TURN.has(raw.turnOrigin) &&
        !HARNESS_TEXT.test(text) &&
        (text !== "" || hasImage);
      return human ? [make("prompt", { promptBytes: bytes(text) }, { text: clip(text, 600) })] : [make("activity")];
    }

    if (raw.type === "attachment" && isRecord(raw.attachment)) {
      const a = raw.attachment;
      // Hook output is logged twice (hook_success has the raw stdout, this has
      // what reached the model). Only this one is counted.
      if (a.type === "hook_additional_context" || a.type === "mcp_instructions_delta") {
        const list = a.type === "hook_additional_context" ? a.content : a.addedBlocks;
        const parts = (Array.isArray(list) ? list : [list]).filter((s) => typeof s === "string" && isAlsText(s));
        if (!parts.length) return [];
        const type = a.type === "hook_additional_context" ? "als_hook" : "als_instructions";
        return [
          make(
            type,
            { alsBytes: parts.reduce((n, s) => n + bytes(s), 0), isAlsInjection: true },
            { text: parts.join("\n"), hook: typeof a.hookEvent === "string" ? a.hookEvent : undefined },
          ),
        ];
      }
      // A message the human typed while the agent was working.
      if (a.type === "queued_command" && a.commandMode === "prompt" && a.isMeta !== true && !isSidechain) {
        const origin = isRecord(a.origin) ? a.origin.kind : a.origin;
        if (origin === "human" || a.humanTurn === true) {
          const text = textOf(a.prompt).trim();
          return [make("prompt", { promptBytes: bytes(text) }, { text: clip(text, 600) })];
        }
      }
      return [];
    }

    if (raw.type === "system" && raw.subtype === "compact_boundary") return [make("compaction")];
    return [];
  };
}

async function readJsonl(file, onEntry) {
  let malformed = 0;
  const lines = createInterface({ input: createReadStream(file, "utf8"), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    try {
      onEntry(JSON.parse(line));
    } catch {
      malformed++; // a half-written last line, usually
    }
  }
  return malformed;
}

async function listDir(dir) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function jsonlUnder(dir) {
  const out = [];
  for (const e of await listDir(dir)) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await jsonlUnder(p)));
    else if (e.name.endsWith(".jsonl")) out.push(p);
  }
  return out;
}

const within = (cwd, repo) => cwd === repo || cwd.startsWith(`${repo}/`);

/** Usage per (model, sidechain), counting each message.id once. */
export function usageByModel(events) {
  const messages = new Map();
  for (const e of events) {
    if (e.type !== "assistant") continue;
    const prev = messages.get(e.messageId);
    if (!prev) messages.set(e.messageId, { model: e.model, isSidechain: e.isSidechain, usage: { ...e.usage } });
    else for (const k of Object.keys(prev.usage)) prev.usage[k] = Math.max(prev.usage[k], e.usage[k]);
  }
  const groups = new Map();
  for (const m of messages.values()) {
    const key = `${m.model}|${m.isSidechain}`;
    const g = groups.get(key) ?? {
      model: m.model,
      isSidechain: m.isSidechain,
      messages: 0,
      usage: { input: 0, output: 0, cacheWrite: 0, cacheWrite1h: 0, cacheRead: 0 },
    };
    g.messages++;
    for (const k of Object.keys(g.usage)) g.usage[k] += m.usage[k];
    groups.set(key, g);
  }
  return [...groups.values()];
}

/**
 * Every session under the projects dirs that ran in `repoPath`, subagent files
 * included. Resumed and forked sessions copy earlier lines (same uuid) into a
 * new file, so each line is kept only in the oldest file that has it.
 * @param {{ projectsDirs: string[], repoPath: string, since?: string, local?: boolean }} opts
 */
export async function loadSessions({ projectsDirs, repoPath, since, local = false }) {
  const repos = new Set([resolve(repoPath)]);
  try {
    repos.add(await realpath(repoPath));
  } catch {
    // the clone may be gone; match on the given path
  }
  const mains = [];
  for (const dir of projectsDirs) {
    for (const project of await listDir(dir)) {
      if (!project.isDirectory()) continue;
      const projectDir = join(dir, project.name);
      for (const e of await listDir(projectDir)) {
        if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
        const file = join(projectDir, e.name);
        const info = await stat(file);
        mains.push({ file, projectDir, sessionId: e.name.slice(0, -6), born: info.birthtimeMs || info.mtimeMs });
      }
    }
  }
  mains.sort((a, b) => a.born - b.born || a.sessionId.localeCompare(b.sessionId));

  const seenLines = new Set();
  const sessions = [];
  const stats = { files: 0, malformedLines: 0, copiedLines: 0 };
  for (const main of mains) {
    const files = [main.file, ...(await jsonlUnder(join(main.projectDir, main.sessionId, "subagents")))];
    let inRepo = false;
    const events = [];
    const entries = [];
    for (let stream = 0; stream < files.length; stream++) {
      const parse = createParser({ local, stream });
      const own = [];
      stats.malformedLines += await readJsonl(files[stream], (raw) => {
        if (stream === 0 && typeof raw?.cwd === "string" && [...repos].some((r) => within(raw.cwd, r))) inRepo = true;
        own.push(raw);
      });
      entries.push({ parse, own });
      if (stream === 0 && !inRepo) break;
    }
    if (!inRepo) continue;
    stats.files += entries.length;
    for (const { parse, own } of entries) {
      for (const raw of own) {
        // Parse copied lines too, so tool_use ids resolve, but don't count them.
        const parsed = parse(raw);
        if (typeof raw?.uuid === "string") {
          if (seenLines.has(raw.uuid)) {
            stats.copiedLines++;
            continue;
          }
          seenLines.add(raw.uuid);
        }
        events.push(...parsed);
      }
    }
    if (!events.length) continue;
    events.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
    const start = events[0].ts;
    const end = events[events.length - 1].ts;
    if (since && Date.parse(end) < Date.parse(since)) continue;
    const byModel = usageByModel(events);
    sessions.push({
      sessionId: main.sessionId,
      models: [...new Set(byModel.map((g) => g.model))],
      claudeVersions: [...new Set(events.map((e) => e.claudeVersion).filter(Boolean))].sort(),
      efforts: [...new Set(events.map((e) => e.effort).filter(Boolean))].sort(),
      start,
      end,
      usageByModel: byModel,
      events,
    });
  }
  sessions.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  return { sessions, stats };
}

// --- Export: allowlist only -------------------------------------------------

const safe = (value, pattern) => (typeof value === "string" && pattern.test(value) ? value : "other");
const SESSION_ID = /^[A-Za-z0-9-]{1,64}$/;
const MODEL = /^claude-[a-z0-9.-]{1,60}$/;
const MESSAGE_ID = /^msg_[A-Za-z0-9_-]{1,80}$/;
// Claude Code writes its version on every transcript line, and the reasoning effort on assistant lines.
const CLAUDE_VERSION = /^\d{1,2}\.\d{1,3}\.\d{1,4}$/;
const EFFORT = /^(?:low|medium|high|xhigh|max)$/;
// Built-in tools are CamelCase words; MCP tools are mcp__server__tool.
const TOOL = /^(?:[A-Z][A-Za-z]{0,39}|mcp__[A-Za-z0-9_-]{1,120})$/;
const EVENT_TYPES = new Set([
  "prompt",
  "assistant",
  "tool_result",
  "als_hook",
  "als_instructions",
  "als_mcp_result",
  "compaction",
  "activity",
]);

const iso = (ts) => new Date(ts).toISOString();
const usageNumbers = (u) => ({
  input: num(u.input),
  output: num(u.output),
  cacheWrite: num(u.cacheWrite),
  cacheWrite1h: num(u.cacheWrite1h),
  cacheRead: num(u.cacheRead),
});

export function toExportEvent(e) {
  const out = {
    timestamp: iso(e.ts),
    type: EVENT_TYPES.has(e.type) ? e.type : "activity",
    isSidechain: e.isSidechain === true,
    isAlsInjection: e.isAlsInjection === true,
    isAskUserQuestion: e.isAskUserQuestion === true,
    isEditLike: e.isEditLike === true,
  };
  if (e.type === "assistant") {
    out.messageId = safe(e.messageId, MESSAGE_ID);
    out.usage = usageNumbers(e.usage);
    out.tools = e.tools.map((t) => safe(t, TOOL));
  }
  if (e.promptBytes !== undefined) out.promptBytes = num(e.promptBytes);
  if (e.alsBytes !== undefined) out.alsBytes = num(e.alsBytes);
  return out;
}

export function toExportSession(s) {
  return {
    sessionId: safe(s.sessionId, SESSION_ID),
    models: s.models.map((m) => safe(m, MODEL)),
    claudeVersions: (s.claudeVersions ?? []).map((v) => safe(v, CLAUDE_VERSION)),
    efforts: (s.efforts ?? []).map((v) => safe(v, EFFORT)),
    start: iso(s.start),
    end: iso(s.end),
    usageByModel: s.usageByModel.map((g) => ({
      model: safe(g.model, MODEL),
      isSidechain: g.isSidechain === true,
      messages: num(g.messages),
      usage: usageNumbers(g.usage),
    })),
    events: s.events.map(toExportEvent),
  };
}

export function buildExport(sessions, since, now = new Date()) {
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    generatedAt: now.toISOString(),
    since: iso(since),
    sessions: sessions.map(toExportSession),
  };
}

export function defaultProjectsDirs() {
  return [join(homedir(), ".claude", "projects"), join(homedir(), ".claude-als-test", "projects")];
}

const USAGE =
  "Usage: node export-usage.mjs --repo-path <tasklane clone> --since <ISO time> [--projects-dir <dir>]... [--out <file>]";

export async function main(argv, log = console.log) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "repo-path": { type: "string" },
      since: { type: "string" },
      "projects-dir": { type: "string", multiple: true },
      out: { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    log(USAGE);
    return 0;
  }
  if (!values["repo-path"] || !values.since || Number.isNaN(Date.parse(values.since))) {
    log(USAGE);
    return 2;
  }
  const projectsDirs = values["projects-dir"] ?? defaultProjectsDirs();
  const { sessions, stats } = await loadSessions({
    projectsDirs,
    repoPath: values["repo-path"],
    since: values.since,
  });
  const data = buildExport(sessions, values.since);
  const out = resolve(values.out ?? `usage-export-${data.generatedAt.slice(0, 10)}.json`);
  const json = JSON.stringify(data, null, 1);
  await writeFile(out, json);
  log(`Wrote ${out} (${bytes(json)} bytes)`);
  log(`${data.sessions.length} session(s) since ${data.since}`);
  for (const s of data.sessions) {
    const total = s.usageByModel.reduce(
      (n, g) => n + g.usage.input + g.usage.output + g.usage.cacheWrite + g.usage.cacheRead,
      0,
    );
    const als = s.events.filter((e) => e.isAlsInjection).length;
    const side = s.events.filter((e) => e.isSidechain).length;
    log(
      `  ${s.sessionId}  ${s.start} → ${s.end}  ${s.models.join(", ") || "no model"}  ` +
        `${s.events.length} events (${side} subagent), ${total} tokens, ${als} ALS injections`,
    );
  }
  if (stats.malformedLines) log(`Skipped ${stats.malformedLines} unreadable line(s).`);
  if (!data.sessions.length) log(`No sessions found for that repo in: ${projectsDirs.join(", ")}`);
  log("Contains timestamps, token counts, tool names, byte lengths and flags only. No text, paths or code.");
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
