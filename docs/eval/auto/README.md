# Headless scenario-1 runner (Phase 1 of the eval loop)

`run-scenario.ts` runs one scenario-1 cycle with no human at the keyboard. Two simulated developers (headless
`claude -p` sessions) work at the same time in separate clones of a throwaway repo, while the ALS sync daemon
shares their context. It then records and grades the run with the existing recorder and grader.

It mirrors [../scenario1-runbook.md](../scenario1-runbook.md): the same three prompts, read from the runbook at
run time, and the same "second-first" start rule. It reuses the existing logic unchanged:
`computeVerdict`, `summarizeUsage`, `preflight`, `fetchTasklane` and `sanitizeLog` from `record-run.mjs`,
`gradeRun` from `grade-run.mjs`, the transcript exporter in `export-usage.mjs`, and `extractPrompts` from
`start-run.mjs`.

## Run it

Once per machine:

```bash
claude auth login
```

```bash
gh auth status
```

```bash
pnpm install && pnpm typecheck
```

`pnpm typecheck` builds `packages/*/dist`, and the runner starts the ALS daemon and MCP server from there. Rebuild
after changing `packages/`.

Each run, from the AgentLiveShare root. Start with a dry run, which changes nothing and prints the plan, the exact
claude and daemon commands, and a preflight of existing clones:

```bash
node docs/eval/auto/src/run-scenario.ts --dry-run
```

Then the real run:

```bash
node docs/eval/auto/src/run-scenario.ts --yes
```

`--arm als|control` picks the arm (default `als`). The control arm changes three things and nothing else: no ALS
daemons, a session settings file with no ALS hooks (`{}`), and an MCP config with only the `ccd_turn` task-list
stub. The task-list tool stays in both arms: it is not ALS, and it keeps the arms comparable. In a control run
`agent-sync` must stay empty, so any card there makes the run `invalid`.

```bash
node docs/eval/auto/src/run-scenario.ts --arm control --yes
```

Without `--yes` it lists the destructive steps and asks you to type `yes`. Exit code 0 means `pass`; 1 means
anything else; 2 means a usage error or a refusal.

## What one run does

1. **Guards.** The test repo must be on the allowlist in `src/guard.ts` (only `gokulsankar2/tasklane-auto`), and
   `gokulsankar2/tasklane` and `gokulsankar2/AgentLiveShare` are refused outright. Every clone's `origin` must
   match, and every clone and state path must sit under the work dir. The guard runs again right before each
   destructive git call.
2. **Reset** (the runbook's §1, automated). Any branch of the test repo that differs from `v0-baseline` is
   archived under `refs/archive/before-<runId>/`, and the archive is verified before anything is force-pushed.
   Then `staging` and `main` are force-pushed to the baseline, and every other branch is deleted, `agent-sync`
   included. Both clones get `git reset --hard`, stray local branches deleted, `git clean -fd`, `npm run seed`,
   and both ALS state dirs are wiped. The recorder's own preflight must pass for both clones.
3. **ALS, headless.** It starts one `als daemon` per developer (`packages/cli`), each with its own login
   (`als-sim-first` / `als-sim-second`) and state dir. Each session also gets the ALS hooks (the same events and
   matchers `als hooks install` writes, pointed at that developer's state dir), the `als` MCP server and the stub
   task-list server (`ccd_turn`, see below), passed with `--settings` and `--mcp-config --strict-mcp-config`.
   Nothing is written into the clones. Tier-2 is off, as it was in every recorded human run.

   Each daemon starts through `src/daemon-host.ts`, with its arguments passed encoded, so its command line names
   neither the repo nor a path. In run `auto-20261213-052750` an agent stopped its dev servers with
   `pkill -f "tasklane"`, which matched both daemons' `--repo …/tasklane-auto`. ALS was down for the second half
   of that run. In the human runs the daemon lived in VS Code's extension host, which no such pattern matches. A
   watchdog also restarts a daemon that exits on its own (up to 5 times, 1 s apart, same state dir). Restarts and
   downtime go into `result.json`, and a daemon that could not be restarted makes the run `invalid`.

   Each daemon tracks only its own developer's session (`als daemon --session <transcript>`). The session IDs are
   created before the daemons start; the transcript doesn't exist yet at that point, and the daemon picks it up
   once it appears. Without this, the daemon publishes every transcript in the clone's folder touched in the last
   30 minutes. In `auto-20261213-053936`, which started five minutes after the run before it, both agents saw the
   previous run's sessions as idle teammates. As a backstop, any card on `agent-sync` during the run from an agent
   that isn't one of the run's two sessions makes the run `invalid`, and its agentId is listed under `strayCards`.
4. **Sessions.** The second developer starts first. The first developer starts on GO: once the second agent has
   visibly begun working (a file edit in its transcript or changed files in its clone), or after 2 minutes. Once
   the second session has ended and the first developer's commit is on `staging`, the follow-up prompt is sent by
   resuming the second session (same session id, as the runbook says: "in the same session").
5. **Record and grade.** It exports usage numbers from both transcripts, reads `staging` and the `agent-sync`
   history, computes the recorder's verdict, and runs the acceptance grader on the final `staging`.

6. **Publish.** Unless `--no-publish` is given, the run is pushed to the `eval-data` branch in the format the
   human recorder writes (see "Publishing"). A publish failure is logged and does not change the status.

The model and effort are fixed: `claude-sonnet-5-5` at `medium`, the same as the human runs. They are constants
in `src/config.ts`, and passing `--model` or `--effort` is an error.

## Publishing

After `result.json` is written, `src/publish.ts` replays the finished run through `record-run.mjs` (its exported
`main`, with `--since <run start> --once --skip-preflight`), so the files are exactly the recorder's:
`runs/s1-<arm>-<runId>/<role>/{who,summary,usage,git,verdict,run-log-row,als-output}` plus `grade.json` for
first. The order is second, first, second, so each verdict sees both summaries. The grade comes from
`<runDir>/grade.json` (`--grade-file`), the one finalize already computed. The ALS arm passes each daemon log as
`--als-log`. The whole `result.json` is then written as `runs/s1-<arm>-<runId>/auto.json`, and committed and
pushed as `als-recorder`.

- **Where:** the `eval-data` branch of the test repo (`gokulsankar2/tasklane-auto`), cloned at
  `~/.als-eval-auto/eval-data`. The clone pushes through `gh` (`credential.helper '!gh auth git-credential'`,
  repo-local), like the test clones. No token is written anywhere.
- **The reset leaves `eval-data` alone**, and the runner's preflight ignores it. Without that, the next run's
  reset would delete the branch.
- **Failure:** result.json gets `published: false` and `publishError`. On success, `published: true` and
  `recorderRunId`.
- **`--no-publish`** keeps the run local.

## Limits (fail closed)

| Limit                  | Flag                    | Default | Enforced by                                                                                |
| ---------------------- | ----------------------- | ------- | ------------------------------------------------------------------------------------------ |
| Turns per session      | `--max-turns`           | 200     | the runner counts distinct assistant messages in the stream and kills the session          |
| Wall clock per session | `--session-timeout-min` | 30      | runner (5 s timer)                                                                         |
| Cost per session       | `--session-budget-usd`  | 15      | `claude --max-budget-usd`, then re-checked from the result                                 |
| Cost per run           | `--total-budget-usd`    | 40      | before every launch the runner reserves the session budget: spent + running + new must fit |
| Wall clock per run     | `--run-timeout-min`     | 100     | runner                                                                                     |
| Pro 5-hour window      | `--max-five-hour-pct`   | 95      | from the `rate_limit_event` lines in each session's stream                                 |
| Pro weekly window      | `--max-weekly-pct`      | 90      | same                                                                                       |

On a Pro subscription the dollar figures are the API-equivalent cost that `claude -p` reports, not money charged.
Any limit hit, API error, rejected rate limit, nonzero exit, or a first session that ends without its commit on
`staging` stops every session, skips the follow-up, and marks the run as `fail`. Ctrl-C stops every session
(they run in their own process groups); a second Ctrl-C exits at once.

## Output (never inside the repo)

Everything goes under `~/.als-eval-auto/` (`--work-dir` to change it):

- `runs/<runId>/result.json`:
  - status: `pass`, `fail`, `low_score` (grade below 80%) or `invalid` (a model or effort other than the fixed
    ones showed up in the transcripts, an ALS daemon stopped and could not be restarted, or a card from outside the run was on `agent-sync`), with
    the reasons
  - `daemons`: each daemon's restarts, downtime in seconds, and whether the watchdog gave up
  - each session's role, phase, session id, model, effort, turns, cost and duration, and any breach
  - the recorder's verdict and the grader's checks
  - usage summaries: numbers only, the same allowlisted export the recorder pushes
  - the Pro 5-hour and weekly usage before and after the run, in percent
- `runs/<runId>/{first,second}-usage.json`: the numbers-only exporter output.
- `runs/<runId>/{first,second}-daemon.log`: the ALS daemon log, home folder replaced by `~`.
- `runs/<runId>/*-settings.json`, `*-mcp.json`: the exact ALS hook and MCP config each session ran with.
- `runs/<runId>/*.stderr.txt`: the last 20 KB of each claude process's stderr. Stdout is parsed for counters and
  never stored.
- `clones/{first,second}` and `state/{first,second}`: reused, and reset at the start of every run.
- `run.lock`: stops two runs from overlapping.
- `eval-data/`: the data clone (see "Publishing").

Nothing is committed to any code branch. The full transcripts stay where Claude Code
always writes them (`~/.claude/projects/`): treat them as private, and anonymize before you commit any of it.

## Safety notes

- The GitHub token comes from `gh auth token` at run time. It goes only into the daemons' environment, never into
  argv, a file, a log or a Claude session.
- The sessions' env drops every `CLAUDE*`, `ANTHROPIC_*`, `MCP_*`, `ENABLE_*` and `ALS_*` variable, plus
  `GITHUB_TOKEN`/`GH_TOKEN`. Without this, a runner started from inside the Claude desktop app passes on the app's
  session env. The transcripts then record `entrypoint=claude-desktop`, which `export-usage.mjs` reads as app
  housekeeping (0 human prompts, so the verdict never completes). `CLAUDE_EFFORT` could also override the fixed
  effort, and `CLAUDE_CODE_SESSION_ID` would confuse ALS's MCP self-detection. Dropping `ANTHROPIC_API_KEY`
  also keeps the sessions on your subscription login.
- The simulated developers push with your `gh` credentials, like the humans did. They run with
  `--permission-mode auto`, `--strict-mcp-config` (your other MCP servers, such as mail and drive, are not
  loaded), and without `AskUserQuestion`.
- Teammate card content is untrusted data. The runner never puts card text into a prompt or a log: the result
  counts card versions only.

## Differences from the human runs (read before comparing)

- **Both developers start together.** Since 2026-12-13 the runner launches the first developer right after the
  second (`--start-rule together`, the default); the second's message still goes first. The human protocol
  (`--start-rule work`) waits until the second agent has begun working. With that rule the simulated pair finished
  so close together that 3 of 6 runs were timing misses (the consumer merged 10 to 51 s after the producer). The
  producer still merges well after the consumer has begun (170 s or later, against 35 to 80 s). Runs record their
  rule as `startRule` in result.json and auto.json; only runs under the same rule are comparable, and the current
  series counts `together` runs only.

- **ALS runs as the CLI daemon, not the VS Code extension.** Both wrap the same `Daemon` class from
  `packages/core` at a 1 s tick. [ARCHITECTURE.md](../../ARCHITECTURE.md) §1.1 says "The extension is the only
  process that syncs". The CLI daemon (Week 2) predates this runner, and the spec doesn't describe it as a
  supported sync process. Flagged, not changed.
- **A stub task-list tool stands in for the desktop app's.** ALS fills a card's `tasks` from a todo tool
  (ARCHITECTURE.md §2.2). The human runs got them from the desktop app's `mcp__ccd_turn__update_plan` (26
  calls across r2 to r5, 5 to 8 tasks per card). Headless `claude -p` 2.1.337 has no todo tool at all (no
  `TodoWrite`, no `TaskCreate`), so in the first live run (`auto-20261213-043851`) every card had 0 tasks.
  `src/plan-tool-server.ts` is now registered as the `ccd_turn` MCP server with `update_plan` and `wrap_up`. It
  only acknowledges calls, but the transcript records them under the names ALS maps. Its tool descriptions and
  server instructions are our own wording, asking for the same behaviour as the desktop app (plan first, advance
  per step, recap at the end). A Sonnet 5.5 smoke session used all three, and `als distill` turned the transcript
  into a card with its tasks. In the first full run with the stub (`auto-20261213-052750`), both agents called
  `update_plan` once without loading its schema (`{}`, and a stringified `plan` with `step` keys), got a polite
  "nothing to update", and never tried again, so the cards still had 0 tasks. A call that carries nothing ALS can
  read now returns a tool error showing the exact shape. Whether that is enough is not measured yet.
- **Files are missing from the cards in both kinds of run.** The agents write almost everything through Bash
  (heredocs, `python3` scripts, `sed -i`): 12 to 56 Bash calls per human session against 0 to 8 Edit/Write
  calls, and 0 Edit/Write in the simulated run. ALS takes `files.modified` only from Edit, Write, MultiEdit
  and NotebookEdit (§2.2), and the PreToolUse `check` hook only matches those tools. So cards list few or no
  files (human cards 0 to 7, simulated 0), and the conflict check rarely fires. This is the same in both runs, so
  comparisons aren't skewed by it, but it is an ALS gap.
- **No scripted answers.** `AskUserQuestion` is disabled, so where a human would have typed "Use your best
  judgment", the agent decides alone. Joe's two specific scripted answers (status grouping, assignee display)
  can't be given.
- **Headless `claude -p` instead of the desktop app.** The CLI is the same version (2.1.337 when this was
  written), but the entrypoint is `sdk-cli` and the permission mode is `auto` with no human to approve anything.
- **Logins** are `als-sim-first` / `als-sim-second`, not `gokulsankar2` / `vsankarv`, and both run on one
  machine, so there is no clock skew between machines.
- Published runs go to the same `eval-data` layout as the human runs, but into the test repo's branch, not the
  human data branch. Their `who.json` people are `als-sim-first` / `als-sim-second`, and `auto.json` marks them.

## Still manual

- **Opening the Reports page in a browser.** The grader can't render it, the same as in the runbook's §6.
- **Reading the transcripts** for the gist of what the agents did.
- **Deciding what to do about a `fail` or `low_score` run.** That is Phase 2.
- **Rebuilding `packages/*/dist`** (`pnpm typecheck`) after an ALS change, before the next run.

## Landing runs (series 3)

`run-landing.ts` runs one series 3 cycle. Both developers push a feature branch and stop. The runner merges the
branches into `staging`, like two approved pull requests. The rules are in `DESIGN-series3.md`, the prompts in
[series3-prompts.md](series3-prompts.md).

```bash
pnpm typecheck
node docs/eval/auto/src/run-landing.ts --arm als --work-dir ~/.als-eval-series3 --dry-run
node docs/eval/auto/src/run-landing.ts --arm als --work-dir ~/.als-eval-series3 --yes
node docs/eval/auto/src/compare-landing.ts ~/.als-eval-series3
```

`--max-five-hour-pct`, `--max-weekly-pct` and the other limit flags work as for `run-scenario.ts`. The checks,
locks, resets, daemons and limits are the same. Nothing is published to `eval-data`. A dry run does not check the
`claude` or `gh` sign-in. A real run refuses to start if `grade-run.mjs` has no `throughput-completed-at` check.

The lock is per work dir, and both runners reset the same test repo. Don't run them at the same time.

### Arms

- `als`: ALS daemons, hooks and MCP server.
- `control`: none of them.
- `fetch`: none of them. One hook (`fetch-hook.ts`) runs after each tool call and with each prompt. It fetches at
  most every 20 s and names each new commit on the remote once. It skips `agent-sync`, `eval-data` and the
  developer's own commits. It says nothing inside a subagent.

The task-list stub stays in all three.

### One run

1. The second developer starts, then the first right after.
2. When the first ends, the runner lands their branch after install, lint, typecheck and tests. If it can't, the
   run is invalid (`first_not_landable`).
3. When the second has ended and the first has landed, the runner lands the second after the whole grade.
4. On a conflict or a failed check, the second's session is resumed with the file names or check names. At most
   two follow-ups.

A role's branch is the newest remote branch whose tip commit that developer authored. The runner merges in
`clones/landing` and pushes only when everything passes. An agent's own push to `staging` makes the run invalid.

### Result (`<workDir>/runs/<runId>/result.json`, `als-eval-landing/1`)

- `status`: `valid` or `invalid`, with `reason`. An unsolved run is still valid. Exit code 0 means valid.
- `sessions`: as for scenario runs, plus `outputTokens`. A follow-up's `costUsd` includes the task's cost,
  because `claude` reports the session total. `outputTokens` covers only that process, and no subagents.
- `attempts`: each landing, with time, outcome, branch, merge commit, conflicting files, failed checks and grade.
- `followUps`, `endedFirst`.
- `firstTimeRight`: the second's first landing attempt landed.
- `hiddenClashFirst`: did `throughput-completed-at` pass on that attempt? `null` if it wasn't reached.
- `solved`: the second landed in the end.
- `repairOutputTokens`, `repairSec`: output tokens and session time, summed over the follow-ups.
- `totalOutputTokens`: all sessions.
- `planUsage`, `daemons`, `strayCards`, `cardVersions`: as for scenario runs.

## Code map

All decision logic is pure and unit-tested; the I/O modules are thin.

- `config.ts`: flags, defaults, and the fixed model and effort.
- `guard.ts`: the test-repo allowlist, the clone guard, and the remote reset plan.
- `stream.ts`: parses `--output-format stream-json`: turns, cost, errors, plan usage.
- `limits.ts`: every fail-closed rule.
- `orchestrate.ts`: the second-first protocol state machine, with an injected clock, sleep, launcher and probes.
- `result.ts`: `result.json` and pass/fail/low_score/invalid.
- `als-config.ts`: the hooks, MCP, claude and daemon command builders (arm-aware).
- `publish.ts`: replays a finished run through `record-run.mjs` and pushes it to `eval-data`.
- `daemon-host.ts`: starts `als daemon` from encoded arguments (see "ALS, headless").
- `plan-tool-server.ts`: the stub `ccd_turn` task-list MCP server.
- `session.ts`, `daemon.ts`, `reset.ts`, `probes.ts`, `finalize.ts`, `lock.ts`: the I/O.
- `run-scenario.ts`: the CLI.
- `run-landing.ts`, `compare-landing.ts`: the landing CLI and its table.
- `landing.ts`, `landing-result.ts`: the landing protocol and its result (pure).
- `land-branch.ts`: merges, checks and pushes one branch.
- `fetch-hook.ts`: the fetch arm's hook.
- `session-pool.ts`, `runner-common.ts`: shared by both runners.

## Handoff test

One first developer stops halfway; second developers carry on from exactly that state, with or without ALS. Rules:
[DESIGN-handoff.md](DESIGN-handoff.md). Prompts: [handoff-prompts.md](handoff-prompts.md). Needs
`docs/eval/grade-handoff.mjs` and `pnpm typecheck` first; `--dry-run` changes nothing.

```sh
node docs/eval/auto/src/run-handoff.ts --step first --work-dir ~/.als-eval-handoff --yes
node docs/eval/auto/src/run-handoff.ts --step second --arm als --work-dir ~/.als-eval-handoff --yes   # or control
node docs/eval/auto/src/compare-handoff.ts ~/.als-eval-handoff
```

- `--step first` runs one developer with ALS, saves their branch and `agent-sync` on the test repo under
  `refs/handoff/<runId>/`, and writes `<workDir>/handoff.json`. It is usable only if every "half" check passes and the
  card is finished at the branch's head.
- `--step second` resets the test repo, puts the saved branch back (and `agent-sync` in the ALS arm), re-clones and runs
  one session. An ALS run is refused once the card is over 110 minutes old. The second developer's Claude memory folder
  from an earlier run is moved into the run folder.
- Each run writes `<workDir>/runs/<runId>/result.json` and exits 0 only if it is valid. Nothing is published.
- Limits: 45 min per session, 60 min per run, 300 turns; the dollar limits are run-scenario's.
- Tokens and tool calls before the first change are counted from the session's transcript; the first change is the first
  time `git status`, polled every second, prints anything.
- `compare-handoff.ts` adds subagent output tokens to the main loop's.
