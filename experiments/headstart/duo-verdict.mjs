/**
 * Applies DUO.md's rule to finished sittings.
 *
 *   node duo-verdict.mjs [set] [runs folder]
 *
 * Sittings pair up by name: `<anything>-without` with `<anything>-with`.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const sum = (list, of) => list.reduce((n, x) => n + of(x), 0);
const change = (from, to) => (from ? to / from - 1 : 0);

/** One sitting's totals, over the rounds that `keep` lets through. */
export function totals(sitting, keep = () => true) {
  const rounds = sitting.rounds.filter((r) => keep(r.round));
  const jobs = rounds.flatMap((r) => r.jobs);
  return {
    tokens: sum(jobs, (j) => j.tokens),
    output: sum(jobs, (j) => j.usage.output),
    sec: sum(rounds, (r) => r.sec),
    messages: sum(jobs, (j) => j.messages),
    repairs: sum(jobs, (j) => j.sessions.filter((s) => s.phase === "followup").length),
    firstTime: jobs.filter((j) => j.attempts[0]?.outcome === "landed").length,
    jobs: jobs.length,
    wrongStops: sum(jobs, (j) => j.wrongStops),
    wrong: rounds.filter((r) => !r.right).length,
  };
}

export function pairUp(sittings) {
  const by = new Map(sittings.map((s) => [s.name, s]));
  return sittings
    .filter((s) => s.arm === "without" && s.status === "valid")
    .map((s) => ({ without: s, with: by.get(s.name.replace(/-without$/, "-with")) }))
    .filter((p) => p.with?.status === "valid" && p.with.arm === "with");
}

export function verdict(pairs) {
  const total = (arm, keep) => {
    const all = pairs.map((p) => totals(p[arm], keep));
    return Object.fromEntries(Object.keys(all[0]).map((k) => [k, sum(all, (t) => t[k])]));
  };
  const [a, b] = [total("without"), total("with")];
  const rest = (r) => r !== "duplicate";
  const lower = pairs.filter((p) => {
    const [x, y] = [totals(p.without), totals(p.with)];
    return y.tokens < x.tokens && y.sec < x.sec;
  }).length;
  const rules = {
    saves: change(a.tokens, b.tokens) <= -0.1 && change(a.sec, b.sec) <= -0.1,
    steady: lower === pairs.length || (pairs.length === 3 && lower === 2),
    right: b.wrong === 0 && b.wrongStops === 0,
    freeElsewhere: change(total("without", rest).tokens, total("with", rest).tokens) <= 0.02,
  };
  const core = pairs.length >= 2 && rules.saves && rules.steady && rules.right;
  return {
    pairs: pairs.length,
    without: a,
    with: b,
    tokens: change(a.tokens, b.tokens),
    time: change(a.sec, b.sec),
    rules,
    verdict: !core
      ? "doesn't save"
      : rules.freeElsewhere
        ? "saves"
        : "saves on duplicate work only",
  };
}

function print(pairs) {
  const pct = (x) => `${x > 0 ? "+" : ""}${(x * 100).toFixed(1)}%`;
  const rounds = pairs[0].with.rounds.map((r) => r.round);
  const row = (label, keep) => {
    const t = (arm) => pairs.map((p) => totals(p[arm], keep));
    const [x, y] = [t("without"), t("with")];
    const total = (l, k) => sum(l, (v) => v[k]);
    const cell = (k) =>
      `${total(x, k)} -> ${total(y, k)} (${pct(change(total(x, k), total(y, k)))})`;
    console.log(
      `${label.padEnd(10)} tokens ${cell("tokens")} | output ${cell("output")} | sec ${cell("sec")} | repairs ${total(x, "repairs")} -> ${total(y, "repairs")} | first time ${total(x, "firstTime")} -> ${total(y, "firstTime")} of ${total(x, "jobs")} | messages ${total(x, "messages")} -> ${total(y, "messages")}`,
    );
  };
  for (const r of rounds) row(r, (n) => n === r);
  row("all", () => true);
  row("no dupes", (n) => n !== "duplicate");
  for (const p of pairs) {
    const [x, y] = [totals(p.without), totals(p.with)];
    console.log(
      `${p.with.name}: tokens ${pct(change(x.tokens, y.tokens))}, time ${pct(change(x.sec, y.sec))}, wrong rounds ${x.wrong} -> ${y.wrong}, wrong stops ${x.wrongStops} -> ${y.wrongStops}`,
    );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [set = "final", folder = join(homedir(), ".als-eval-headstart/duo/runs")] =
    process.argv.slice(2);
  const sittings = readdirSync(folder)
    .map((d) => join(folder, d, "result.json"))
    .filter((f) => existsSync(f))
    .map((f) => JSON.parse(readFileSync(f, "utf8")))
    .filter((s) => s.set === set);
  for (const s of sittings.filter((s) => s.status !== "valid"))
    console.log(`not counted: ${s.name} (${s.status})`);
  const pairs = pairUp(sittings);
  if (!pairs.length) throw new Error("no finished pair of sittings");
  print(pairs);
  console.log(JSON.stringify(verdict(pairs), null, 2));
}
