import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  anthropicSummarizer,
  Daemon,
  defaultStateDir,
  GitHubTransport,
  type SyncTransport,
  type Tier2Summarizer,
} from "@als/core";
import { defaultIo, type Io, LOGIN_RE, resolveLogin, SAFE_GIT, SHA_RE } from "./distill.js";

// `als daemon` — the Week-2 sync daemon (ARCHITECTURE.md §1.1, §3). Tails
// this repo's Claude Code transcripts, publishes one card per session to the
// `agent-sync` branch, polls teammates' cards into view.json, and logs calls/hr.
//
// Week 2 safety: the target repo must be named explicitly with --repo. It is
// never inferred from `origin`, so running this inside a real project can't
// push to that project's sync branch by accident (CLAUDE.md: development
// only touches a throwaway repo). The token comes from the environment.

export const DAEMON_USAGE = `Usage: als daemon --repo <owner/name> [options]

Publishes this repo's Claude Code sessions to <owner/name>'s agent-sync branch
and keeps teammates' cards in view.json. Token: $ALS_GITHUB_TOKEN or $GITHUB_TOKEN
(e.g. export ALS_GITHUB_TOKEN=$(gh auth token)).

Options:
  --repo <owner/name>     GitHub repo holding the agent-sync branch (required)
  --login <login>         GitHub login for agentIds (default: $ALS_LOGIN, git config github.user, gh)
  --repo-root <dir>       Local repo root (default: git rev-parse --show-toplevel)
  --state-dir <dir>       Local state (default: ~/.agent-live-share/github.com/<owner>/<name>)
  --projects-dir <dir>    Claude Code transcripts (default: ~/.claude/projects)
  --session <file.jsonl>  Track only this transcript (repeatable)
  --dry-run               Build cards and poll, but never push
  --tier2                 Opt in to Tier-2 summaries by Claude Haiku (claude-haiku-5-5), using your own
                          ANTHROPIC_API_KEY (or an 'ant auth login' profile). Redacted excerpts of your
                          sessions are sent to the Anthropic API, at most once per 3 min per session.
  --tick <ms>             Loop interval (default 1000)
`;

export interface DaemonIo extends Io {
  /** Build the Tier-2 summarizer (tests inject a fake). Throws when no credentials are configured. */
  makeTier2?: () => Tier2Summarizer;
  makeTransport?: (opts: { owner: string; repo: string; token: string }) => SyncTransport;
  /** Stops the loop when aborted (SIGINT/SIGTERM in the real CLI). */
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  clock?: () => number;
}

const REPO_RE = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/;
const METRICS_EVERY_MS = 60_000;
const HEAD_CACHE_MS = 30_000;

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: false,
    strict: true,
    options: {
      repo: { type: "string" },
      login: { type: "string" },
      "repo-root": { type: "string" },
      "state-dir": { type: "string" },
      "projects-dir": { type: "string" },
      session: { type: "string", multiple: true },
      "dry-run": { type: "boolean" },
      tier2: { type: "boolean" },
      tick: { type: "string" },
    },
  });
}

export async function daemonCommand(argv: string[], io: DaemonIo = defaultIo): Promise<number> {
  let values: ReturnType<typeof parse>["values"];
  try {
    values = parse(argv).values;
  } catch (err) {
    io.stderr(`als daemon: ${(err as Error).message}\n\n${DAEMON_USAGE}`);
    return 2;
  }
  const repoMatch = REPO_RE.exec(values.repo ?? "");
  if (!repoMatch) {
    io.stderr(`als daemon: --repo <owner/name> is required\n\n${DAEMON_USAGE}`);
    return 2;
  }
  const [, owner = "", repo = ""] = repoMatch;
  const repoId = `github.com/${owner}/${repo}`.toLowerCase();

  const token = io.env.ALS_GITHUB_TOKEN || io.env.GITHUB_TOKEN;
  if (!token) {
    io.stderr("als daemon: set ALS_GITHUB_TOKEN (e.g. export ALS_GITHUB_TOKEN=$(gh auth token))\n");
    return 2;
  }

  const login = resolveLogin(values.login, io);
  if (!login || !LOGIN_RE.test(login)) {
    io.stderr("als daemon: no valid GitHub login; pass --login or set ALS_LOGIN\n");
    return 2;
  }

  const repoRootRaw =
    values["repo-root"] ?? io.exec("git", [...SAFE_GIT, "rev-parse", "--show-toplevel"]);
  if (!repoRootRaw) {
    io.stderr("als daemon: not in a git repository; pass --repo-root\n");
    return 2;
  }
  const repoRoot = resolve(repoRootRaw);

  const tick = values.tick === undefined ? 1000 : Number(values.tick);
  if (!Number.isInteger(tick) || tick < 100 || tick > 60_000) {
    io.stderr("als daemon: --tick must be 100–60000 ms\n");
    return 2;
  }

  const clock = io.clock ?? Date.now;
  let headAt = Number.NEGATIVE_INFINITY;
  let head: string | undefined;
  const headNow = () => {
    if (clock() - headAt >= HEAD_CACHE_MS) {
      headAt = clock();
      const h = io.exec("git", [...SAFE_GIT, "rev-parse", "--short", "HEAD"], repoRoot);
      head = h && SHA_RE.test(h) ? h : undefined;
    }
    return head;
  };

  const transport = io.makeTransport
    ? io.makeTransport({ owner, repo, token })
    : new GitHubTransport({ owner, repo, token });
  const stateDir = values["state-dir"] ? resolve(values["state-dir"]) : defaultStateDir(repoId);
  const sessions = values.session?.map((f) => (isAbsolute(f) ? f : resolve(f)));
  let tier2: Tier2Summarizer | undefined;
  if (values.tier2) {
    try {
      tier2 = (io.makeTier2 ?? (() => anthropicSummarizer()))();
    } catch {
      io.stderr(
        "als daemon: --tier2 needs Anthropic credentials: set ANTHROPIC_API_KEY or run 'ant auth login'\n",
      );
      return 2;
    }
  }
  const stamp = () => new Date(clock()).toISOString().slice(11, 19);
  const log = (m: string) => io.stderr(`[${stamp()}] ${m}\n`);

  const daemon = new Daemon({
    repoId,
    repoRoot,
    login,
    transport,
    stateDir,
    projectsDir: values["projects-dir"]
      ? resolve(values["projects-dir"])
      : join(homedir(), ".claude", "projects"),
    ...(sessions ? { sessionFiles: sessions } : {}),
    head: headNow,
    ...(values["dry-run"] ? { dryRun: true } : {}),
    ...(tier2 ? { tier2 } : {}),
    clock,
    log,
  });

  const started = await daemon.start();
  if (!started.ok) {
    io.stderr(
      `als daemon: another daemon (pid ${started.holder?.pid}) is already running for ${repoId}\n`,
    );
    return 1;
  }
  log(
    `${values["dry-run"] ? "dry run: " : ""}syncing ${repoRoot} as ${login} → ${owner}/${repo}:agent-sync (state ${stateDir})`,
  );

  const sleep = io.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const metrics = () => {
    const h = daemon.callsPerHour();
    const rl = daemon.metered.rateLimit();
    // A poll that finds a change costs 2 requests on GitHub (ref + tree); 304s are free.
    const billable = (h.poll - h.poll304) * 2 + h.blob + h.write;
    log(
      `calls in the last hour: ${h.poll} polls (${h.poll304} free 304s), ${h.blob} blobs, ` +
        `${h.write} writes (${h.conflict} conflicts), ${h.error} errors; ` +
        `~${billable} rate-limited requests by this daemon; GitHub limit ${rl.remaining}/${rl.limit} left for the token (shared with anything else using it)`,
    );
    if (tier2) {
      const t = daemon.tier2Metrics();
      log(
        `tier-2 since start: ${t.calls} calls (${t.failures} failed), ${t.inputTokens} in / ${t.outputTokens} out tokens, ~$${t.costUsd.toFixed(4)}`,
      );
    }
  };
  let nextMetricsAt = clock() + METRICS_EVERY_MS;
  let code = 0;
  try {
    while (!io.signal?.aborted) {
      await daemon.tick();
      if (clock() >= nextMetricsAt) {
        nextMetricsAt = clock() + METRICS_EVERY_MS;
        metrics();
      }
      await sleep(tick);
    }
  } catch (err) {
    // Fail without a stack trace: messages could echo transcript content.
    log(`stopped (${err instanceof Error ? err.name : "error"})`);
    code = 1;
  } finally {
    metrics();
    await daemon.stop();
  }
  return code;
}
