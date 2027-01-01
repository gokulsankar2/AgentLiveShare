/**
 * Runs step 1 in balanced rounds, one session at a time, skipping what is already done. Safe to stop and start again.
 * Before each run it waits for an open lid and enough power, and for the five-hour limit to have room. It ends at 85% of the week.
 *
 *   node step1-batch.mjs <weekly use now, 0 to 1> [last round, default 3]
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.STEP1_ROOT ?? join(homedir(), ".als-eval-headstart/step1");
const PAIRS = ["clash", "late", "duplicate"];
const ARMS = ["nothing", "lines", "hook"];
const [startWeek, lastRound = 3] = process.argv.slice(2).map(Number);
if (!(startWeek >= 0 && startWeek <= 1))
  throw new Error("usage: step1-batch.mjs <weekly use now, 0 to 1> [last round]");
const WEEK_CAP = 0.85;
const FIVE_CAP = 0.88;
let usage = { lastSevenDay: startWeek, lastFiveHour: 0 };

const log = (m) => console.log(`[${new Date().toLocaleTimeString("en-GB")}] ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8" });

/** Why a run can't start now, or null. */
function blocked() {
  if (
    /"AppleClamshellState" = Yes/.test(out("ioreg", ["-r", "-k", "AppleClamshellState", "-d", "1"]))
  )
    return "the lid is closed";
  const batt = out("pmset", ["-g", "batt"]);
  const pct = Number(/(\d+)%/.exec(batt)?.[1] ?? 100);
  if (!batt.includes("AC Power") && pct < 25) return `on battery at ${pct}%`;
  if (usage.lastFiveHour > FIVE_CAP && Date.now() < Date.parse(usage.fiveHourResetsAt))
    return `the five-hour limit is at ${Math.round(usage.lastFiveHour * 100)}% until ${usage.fiveHourResetsAt}`;
  return null;
}
async function ready() {
  let said;
  for (let why = blocked(); why; why = blocked()) {
    if (why !== said) log(`waiting: ${why}`);
    said = why;
    await sleep(20_000);
  }
}

const jobs = PAIRS.map((p) => ({ dir: join(ROOT, "first", p), args: ["first", p] }));
for (let round = 1; round <= lastRound; round++)
  for (let i = 0; i < 9; i++) {
    // Each round starts with another arm, and arms and pairs alternate, so that time of day falls on all alike.
    const pair = PAIRS[i % 3];
    const arm = ARMS[(Math.floor(i / 3) + i + round) % 3];
    const name = `r${round}-${pair}-${arm}`;
    jobs.push({ dir: join(ROOT, "runs", name), args: ["second", pair, arm, name] });
  }
if (lastRound >= 3)
  for (const arm of ["lines", "hook"])
    jobs.push({
      dir: join(ROOT, "runs", `hostile-${arm}`),
      args: ["second", "clash", arm, `hostile-${arm}`, "hostile"],
    });

for (const job of jobs) {
  const file = join(job.dir, "result.json");
  const read = () => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null);
  for (let tries = 0; read()?.status !== "valid"; tries++) {
    if (tries === 3) {
      log(`stopped: ${job.args.join(" ")} failed three times`);
      process.exit(1);
    }
    if (existsSync(job.dir)) renameSync(job.dir, `${job.dir}.attempt-${Date.now()}`);
    if (usage.lastSevenDay >= WEEK_CAP) {
      log(
        `stopped before ${job.args.join(" ")}: the week is at ${Math.round(usage.lastSevenDay * 100)}%`,
      );
      process.exit(0);
    }
    await ready();
    log(`start ${job.args.join(" ")}`);
    spawnSync(process.execPath, [join(HERE, "step1.mjs"), ...job.args], { stdio: "inherit" });
    const seen = read()?.sessions.at(-1)?.planUsage;
    if (seen?.lastSevenDay != null) usage = seen;
  }
}
log("all done");
