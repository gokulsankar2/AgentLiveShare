import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sanitizeLog } from "../../record-run.mjs";
import { buildClaudeArgs } from "./als-config.ts";
import type { Limits } from "./config.ts";
import { type Breach, checkSessionLive, checkSessionResult } from "./limits.ts";
import type { LaunchRequest, SessionHandle, SessionOutcome } from "./orchestrate.ts";
import { applyStreamLine, initialStreamState } from "./stream.ts";

const STRIP = /^(CLAUDE|CLAUDECODE|ANTHROPIC_|MCP_|ENABLE_|ALS_)/;

/**
 * The environment a simulated developer's claude (and the ALS daemon) runs with. The desktop app's session env
 * makes transcripts look like app housekeeping and can override effort; API keys would bill the wrong account;
 * tokens must never reach an agent.
 */
export function cleanSessionEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (STRIP.test(k) || k === "GITHUB_TOKEN" || k === "GH_TOKEN") continue;
    out[k] = v;
  }
  return out;
}

export const STDERR_CAP = 20 * 1024;
export const appendTail = (buf: string, chunk: string, cap = STDERR_CAP) =>
  (buf + chunk).slice(-cap);

export interface SessionContext {
  cwd: string;
  runDir: string;
  settingsPath: string;
  mcpPath: string;
  limits: Limits;
  clock(): number;
  env?: NodeJS.ProcessEnv;
  command?: string;
}

function killGroup(pid: number | undefined, signal: NodeJS.Signals) {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    /* already gone */
  }
}

/** Never rejects `done`. Stdout is parsed for counters only and never stored. */
export function launchClaude(req: LaunchRequest, ctx: SessionContext): SessionHandle {
  const startedAt = ctx.clock();
  const args = buildClaudeArgs(req, {
    settingsPath: ctx.settingsPath,
    mcpPath: ctx.mcpPath,
    sessionBudgetUsd: ctx.limits.sessionBudgetUsd,
  });
  let state = initialStreamState();
  let stderr = "";
  let liveBreach: Breach | null = null;
  let killTimer: NodeJS.Timeout | undefined;
  let exited = false;
  let child: ReturnType<typeof spawn> | undefined;

  const stop = (reason: Breach) => {
    liveBreach ??= reason;
    if (exited) return;
    killGroup(child?.pid, "SIGTERM");
    killTimer ??= setTimeout(() => killGroup(child?.pid, "SIGKILL"), 10_000);
  };
  const check = () => {
    if (liveBreach || exited) return;
    const b = checkSessionLive(
      {
        role: req.role,
        turns: state.assistantTurns,
        startedAt,
        rateLimited: state.rateLimited,
        apiErrors: state.apiErrors.length,
        planUsage: state.planUsage,
      },
      ctx.limits,
      ctx.clock(),
    );
    if (b) stop(b);
  };

  const done = new Promise<SessionOutcome>((resolve) => {
    const finish = async (exitCode: number | null) => {
      if (exited) return;
      exited = true;
      clearTimeout(killTimer);
      clearInterval(timer);
      try {
        await mkdir(ctx.runDir, { recursive: true });
        await writeFile(
          join(ctx.runDir, `${req.role}-${req.phase}.stderr.txt`),
          sanitizeLog(stderr),
        );
      } catch {
        /* best effort */
      }
      const result = state.result;
      resolve({
        role: req.role,
        phase: req.phase,
        sessionId: req.sessionId,
        startedAt,
        endedAt: ctx.clock(),
        turns: result?.numTurns ?? state.assistantTurns,
        costUsd: result?.costUsd ?? 0,
        exitCode,
        result,
        planUsage: state.planUsage,
        breach: liveBreach ?? checkSessionResult(result, exitCode, req.role, ctx.limits),
      });
    };
    const timer = setInterval(check, 5000);
    try {
      child = spawn(ctx.command ?? "claude", args, {
        cwd: ctx.cwd,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: cleanSessionEnv(ctx.env ?? process.env),
      });
    } catch (e) {
      stderr = String(e);
      void finish(null);
      return;
    }
    let pending = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      pending += chunk;
      let i = pending.indexOf("\n");
      while (i >= 0) {
        state = applyStreamLine(state, pending.slice(0, i));
        pending = pending.slice(i + 1);
        i = pending.indexOf("\n");
      }
      check();
    });
    child.stderr?.setEncoding("utf8").on("data", (c: string) => {
      stderr = appendTail(stderr, c);
    });
    child.on("error", (e) => {
      stderr = appendTail(stderr, `spawn error: ${e.message}\n`);
      void finish(null);
    });
    child.on("close", (code) => {
      if (pending.trim()) state = applyStreamLine(state, pending);
      void finish(code);
    });
  });

  return { done, stop };
}
