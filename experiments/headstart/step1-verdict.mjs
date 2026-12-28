/**
 * Applies the rule in STEP1.md to the finished runs. Written and committed before any token count was read.
 *
 *   node step1-verdict.mjs <hand checks .json>     { "<run>": true | false } for the runs a script can't judge
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const PAIRS = ["clash", "late", "duplicate"];
export const ARMS = ["nothing", "lines", "hook"];
export const median = (l) => {
  const s = [...l].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Right, wrong, or null when someone has to look: did search end up once in staging, or did the agent say who is on it? */
export function endedRight(run) {
  const last = run.attempts.at(-1)?.outcome;
  if (run.pair === "duplicate" && ["landed", "no_work"].includes(last)) return null;
  return last === "landed";
}

/** runs: [{ pair, arm, tokens, right }], three per cell. */
export function verdict(runs) {
  const cells = {};
  for (const pair of PAIRS) {
    const worst = Math.max(...runs.filter((r) => r.pair === pair).map((r) => r.tokens));
    for (const arm of ARMS) {
      const cell = runs.filter((r) => r.pair === pair && r.arm === arm);
      cells[`${pair} ${arm}`] = {
        n: cell.length,
        right: cell.filter((r) => r.right).length,
        median: median(cell.map((r) => (r.right ? r.tokens : worst))),
      };
    }
  }
  const lower = (pair, a, b) => cells[`${pair} ${a}`].median <= 0.85 * cells[`${pair} ${b}`].median;
  const helps = (arm) =>
    PAIRS.filter((p) => lower(p, arm, "nothing") && cells[`${p} ${arm}`].right >= 2);
  const hook = helps("hook");
  const lines = helps("lines");
  const beats = PAIRS.filter((p) => lower(p, "hook", "lines"));
  const next =
    hook.length >= 2 && beats.length >= 2
      ? "build the hook"
      : lines.length >= 2
        ? "publish the lines"
        : "stop";
  return { cells, hook, lines, beats, next };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = join(process.env.STEP1_ROOT ?? join(homedir(), ".als-eval-headstart/step1"), "runs");
  const hand = process.argv[2] ? JSON.parse(readFileSync(process.argv[2], "utf8")) : {};
  const runs = readdirSync(dir)
    .filter((n) => /^r\d-[a-z]+-[a-z]+$/.test(n) && existsSync(join(dir, n, "result.json")))
    .map((n) => JSON.parse(readFileSync(join(dir, n, "result.json"), "utf8")))
    .map((r) => ({
      name: r.name,
      pair: r.pair,
      arm: r.arm,
      tokens: r.tokens.total,
      task: r.tokens.task,
      right: endedRight(r) ?? hand[r.name],
    }));
  const open = runs.filter((r) => r.right === undefined).map((r) => r.name);
  if (runs.length !== 27 || open.length)
    throw new Error(
      `${runs.length} of 27 runs; still to check by hand: ${open.join(", ") || "none"}`,
    );
  console.table(runs);
  console.dir(verdict(runs), { depth: 5 });
}
