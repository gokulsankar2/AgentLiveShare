import { parseArgs } from "node:util";

/** Fixed for comparability with the human runs. Never configurable. */
export const DEV_MODEL = "claude-sonnet-5-5";
export const DEV_EFFORT = "medium";
export const DEFAULT_TEST_REPO = "gokulsankar2/tasklane-auto";

export interface Limits {
  maxTurnsPerSession: number;
  sessionTimeoutMs: number;
  sessionBudgetUsd: number;
  totalBudgetUsd: number;
  runTimeoutMs: number;
  /** Plan-usage ceilings as fractions (0..1) of the Pro five-hour and weekly windows. */
  maxFiveHour: number;
  maxWeekly: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxTurnsPerSession: 200,
  sessionTimeoutMs: 30 * 60_000,
  sessionBudgetUsd: 15,
  totalBudgetUsd: 40,
  runTimeoutMs: 100 * 60_000,
  maxFiveHour: 0.95,
  maxWeekly: 0.9,
};

export interface RunConfig {
  testRepo: string;
  workDir: string;
  runId: string;
  limits: Limits;
  logins: { first: string; second: string };
  goFallbackMs: number;
  /** See OrchestratorConfig.startRule. */
  startRule: "together" | "work";
  pollMs: number;
  dryRun: boolean;
  grade: boolean;
  yes: boolean;
  arm: Arm;
  /** Push the finished run to the eval-data branch through record-run.mjs (publish.ts). */
  publish: boolean;
}

/** "fetch" (fetch-hook.ts) is for run-landing.ts only; parseRunArgs takes als and control. */
export type Arm = "als" | "control" | "fetch";

export const USAGE = `Usage: run-scenario [options]
  --test-repo <owner/name>        throwaway repo (default ${DEFAULT_TEST_REPO})
  --work-dir <dir>                clones and logs (default ~/.als-eval-auto)
  --run-id <id>                   default auto-YYYYMMDD-HHMMSS (UTC)
  --max-turns <n>                 per session (default ${DEFAULT_LIMITS.maxTurnsPerSession})
  --session-timeout-min <n>       default ${DEFAULT_LIMITS.sessionTimeoutMs / 60_000}
  --session-budget-usd <n>        default ${DEFAULT_LIMITS.sessionBudgetUsd}
  --total-budget-usd <n>          default ${DEFAULT_LIMITS.totalBudgetUsd}
  --run-timeout-min <n>           default ${DEFAULT_LIMITS.runTimeoutMs / 60_000}
  --go-fallback-sec <n>           default 120
  --max-five-hour-pct <n>         stop if plan five-hour usage passes this (default 95)
  --max-weekly-pct <n>            same for the weekly window (default 90)
  --arm als|control               control = no ALS daemons, hooks or MCP server (default als)
  --no-publish                    keep the result local; skip the push to eval-data
  --dry-run  --no-grade  --yes  --help
Model and effort are fixed at ${DEV_MODEL}/${DEV_EFFORT}.`;

const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/;
const pad = (n: number) => String(n).padStart(2, "0");

export function defaultRunId(now: number): string {
  const d = new Date(now);
  return `auto-${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

function num(name: string, raw: string | undefined, dflt: number): number | string {
  if (raw === undefined) return dflt;
  if (raw.trim() === "") return `${name} must be a number`;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return `${name} must be a positive finite number (got ${raw})`;
  return n;
}

export function parseRunArgs(
  argv: string[],
  opts: { home: string; now: number },
): { ok: true; config: RunConfig } | { ok: false; error: string; usage: string } {
  const fail = (error: string) => ({ ok: false as const, error, usage: USAGE });
  if (argv.some((a) => /^--(model|effort)(=|$)/.test(a))) {
    return fail(
      `model and effort are fixed at ${DEV_MODEL}/${DEV_EFFORT} for comparability with the human runs`,
    );
  }
  let values: Record<string, string | boolean | undefined>;
  try {
    values = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        "test-repo": { type: "string" },
        "work-dir": { type: "string" },
        "run-id": { type: "string" },
        "max-turns": { type: "string" },
        "session-timeout-min": { type: "string" },
        "session-budget-usd": { type: "string" },
        "total-budget-usd": { type: "string" },
        "run-timeout-min": { type: "string" },
        "go-fallback-sec": { type: "string" },
        "start-rule": { type: "string" },
        "max-five-hour-pct": { type: "string" },
        "max-weekly-pct": { type: "string" },
        "dry-run": { type: "boolean" },
        "no-grade": { type: "boolean" },
        "no-publish": { type: "boolean" },
        arm: { type: "string" },
        yes: { type: "boolean" },
        help: { type: "boolean" },
      },
    }).values;
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
  if (values.help) return fail("help requested");

  const str = (k: string) => values[k] as string | undefined;
  const d = DEFAULT_LIMITS;
  const turns = num("--max-turns", str("max-turns"), d.maxTurnsPerSession);
  const sTimeout = num(
    "--session-timeout-min",
    str("session-timeout-min"),
    d.sessionTimeoutMs / 60_000,
  );
  const sBudget = num("--session-budget-usd", str("session-budget-usd"), d.sessionBudgetUsd);
  const tBudget = num("--total-budget-usd", str("total-budget-usd"), d.totalBudgetUsd);
  const rTimeout = num("--run-timeout-min", str("run-timeout-min"), d.runTimeoutMs / 60_000);
  const goSec = num("--go-fallback-sec", str("go-fallback-sec"), 120);
  const fivePct = num("--max-five-hour-pct", str("max-five-hour-pct"), d.maxFiveHour * 100);
  const weekPct = num("--max-weekly-pct", str("max-weekly-pct"), d.maxWeekly * 100);
  for (const v of [turns, sTimeout, sBudget, tBudget, rTimeout, goSec, fivePct, weekPct]) {
    if (typeof v === "string") return fail(v);
  }
  const [t, st, sb, tb, rt, gs] = [
    turns,
    sTimeout,
    sBudget,
    tBudget,
    rTimeout,
    goSec,
  ] as number[] as [number, number, number, number, number, number];
  if ((fivePct as number) > 100 || (weekPct as number) > 100)
    return fail("plan-usage percentages must be <= 100");
  if (!Number.isInteger(t) || t < 1 || t > 2000)
    return fail("--max-turns must be an integer 1..2000");
  if (st < 1 || st > 600) return fail("--session-timeout-min must be 1..600");
  if (rt < 1 || rt > 600) return fail("--run-timeout-min must be 1..600");
  if (tb > 200) return fail("--total-budget-usd must be <= 200");
  if (sb > tb) return fail("--session-budget-usd must not exceed --total-budget-usd");

  const arm = str("arm") ?? "als";
  if (arm !== "als" && arm !== "control") return fail(`--arm must be als or control (got ${arm})`);
  const startRule = str("start-rule") ?? "together";
  if (startRule !== "together" && startRule !== "work")
    return fail(`--start-rule must be together or work (got ${startRule})`);

  const runId = str("run-id") ?? defaultRunId(opts.now);
  if (!RUN_ID_RE.test(runId)) return fail(`--run-id must match ${RUN_ID_RE}`);

  return {
    ok: true,
    config: {
      testRepo: str("test-repo") ?? DEFAULT_TEST_REPO,
      workDir: str("work-dir") ?? `${opts.home}/.als-eval-auto`,
      runId,
      limits: {
        maxTurnsPerSession: t,
        sessionTimeoutMs: st * 60_000,
        sessionBudgetUsd: sb,
        totalBudgetUsd: tb,
        runTimeoutMs: rt * 60_000,
        maxFiveHour: (fivePct as number) / 100,
        maxWeekly: (weekPct as number) / 100,
      },
      logins: { first: "als-sim-first", second: "als-sim-second" },
      goFallbackMs: gs * 1000,
      startRule: startRule as "together" | "work",
      pollMs: 5000,
      dryRun: values["dry-run"] === true,
      grade: values["no-grade"] !== true,
      yes: values.yes === true,
      arm,
      publish: values["no-publish"] !== true,
    },
  };
}
