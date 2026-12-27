# Eval-auto task log

Who did each task, and at which model and effort (the routing table in the Phase 1 brief). The orchestrator checks
every worker result itself (`pnpm lint && pnpm typecheck && pnpm test` plus a read of the diff) before accepting
it.

## Phase 1

| #   | Task                                                                                          | Done by                                                        | Model                                                                            | Effort | Result                                                                                                                                                                                          |
| --- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Read the spec, runbook and eval scripts; design Phase 1; questions to the human               | orchestrator                                                   | claude-opus-5-5                                                                  | high   | done                                                                                                                                                                                            |
| 2   | Smoke-test the `claude -p` flags with three tiny sessions (about $0.02)                       | orchestrator (the smoke sessions ran claude-haiku-5-5, medium) | claude-opus-5-5                                                                  | high   | done after the human ran `claude auth login`. Found the inherited desktop-env bug and the plan usage in `rate_limit_event`.                                                                     |
| 3   | Create the private throwaway repo `gokulsankar2/tasklane-auto` at v0-baseline                 | orchestrator                                                   | claude-opus-5-5                                                                  | high   | done                                                                                                                                                                                            |
| 4   | Wire `docs/eval/auto` into lint, typecheck and test as a workspace package                    | orchestrator (small)                                           | claude-opus-5-5                                                                  | high   | done                                                                                                                                                                                            |
| 5   | Pure modules and tests: config, guard, stream, limits, orchestrate, result                    | worker                                                         | claude-sonnet-5-5                                                                | medium | accepted on the first try (98 tests). Orchestrator ran the checks and read guard, orchestrate, limits and stream.                                                                               |
| 6   | I/O layer and CLI: session, daemon, reset, probes, finalize, run-scenario; plan-usage ceiling | same worker, continued                                         | claude-sonnet-5-5                                                                | medium | accepted on the first try (130 eval-auto tests). Orchestrator read session, run-scenario, reset, probes and finalize, ran the dry run and the guard refusals, and added Ctrl-C handling itself. |
| 7   | README, this log                                                                              | orchestrator                                                   | claude-opus-5-5                                                                  | high   | done                                                                                                                                                                                            |
| 8   | One live scenario-1 run on tasklane-auto, with plan usage measured                            | orchestrator                                                   | claude-opus-5-5 (runner); simulated developers claude-sonnet-5-5, medium (fixed) | high   | see the final report                                                                                                                                                                            |

| 9 | Investigate the Bash-only edits: tool lists, the human-run tool counts, the cards | orchestrator | claude-opus-5-5 | high | done. Bash editing matches the human runs; the real gap was no todo tool in headless `claude -p` (0 tasks on cards). |
| 10 | Stub task-list MCP server (`ccd_turn`) + tests + wiring; Sonnet smoke session (about $0.09) | orchestrator (small, high-judgment wording) | claude-opus-5-5 (smoke session claude-sonnet-5-5, medium) | high | done; `als distill` shows tasks on the card |

| 11 | Second live run (`auto-20261213-052750`) and its review: daemons killed by an agent's `pkill -f tasklane`; `update_plan` called without its schema | orchestrator | claude-opus-5-5 (devs claude-sonnet-5-5, medium) | high | done: pass and 11/11, but ALS was down from 05:30:56 and the cards had 0 tasks |
| 12 | Daemon watchdog: restart, `restarts`/`downtime`/`gaveUp` in result.json, `invalid` on give-up | worker | claude-sonnet-5-5 | medium | accepted after review and a real-process kill test (restart in about 1.2 s) |
| 13 | `daemon-host.ts` (no repo name in the daemon's command line); `update_plan` returns a shape-teaching error on empty calls | orchestrator | claude-opus-5-5 | high | done; checked with pgrep and a real MCP client in tests |

| 14 | Third live run (`auto-20261213-053936`) and its review: pass 11/11, daemons up, 7 and 5 tasks on cards; the previous run's sessions leaked in as idle cards; plans never advanced | orchestrator | claude-opus-5-5 (devs claude-sonnet-5-5, medium) | high | done; run counted as contaminated |
| 15 | Per-run session scoping (`--session` with IDs created up front) and the `strayCards` → `invalid` backstop | orchestrator (small) | claude-opus-5-5 | high | done; checked with a real dry-run daemon on a transcript created late, and the detector run on run 3's data |

| 16 | Research: als-lab import pipeline and the recorder's eval-data layout | Explore worker | claude-haiku-5-5 | low | spot-checked (store.ts defaults, resolvePerson): accurate |
| 17 | Control arm (`--arm control`) and publishing each run through record-run.mjs to tasklane-auto's eval-data, plus `auto.json` | worker | claude-sonnet-5-5 | medium | accepted after review of the reset/guard changes and a live control run |
| 18 | als-lab: separate "simulated runs" source (source=sim, Human/Simulated toggle, sim counting rules) | worker | claude-sonnet-5-5 | medium | accepted; checked against the real published run on a copy of the DB |
| 19 | Recorder fix: one fetch for staging and agent-sync failed whenever agent-sync was missing (every control run), so staging was judged stale. `rejudge.ts` | orchestrator | claude-opus-5-5 | high | done; regression test fails on the old code |
| 20 | als-lab: simulated card history and detection latency per source | worker | claude-sonnet-5-5 | medium | accepted |
| 21 | Grade at the consumer's merge (`gradeAtConsumerMerge`), before the follow-up | orchestrator | claude-opus-5-5 | high | done |
| 22 | Recorder replay didn't know when the consumer began working (agents write through Bash), and the second role's own verdict ignored it. `--work-started-at`, the second role's verdict fix, and repairs of two published verdicts | orchestrator | claude-opus-5-5 | high | done; affects human runs too |

| 23 | Start-together rule for simulated runs (`--start-rule`, default together; decided with Gokul) | orchestrator | claude-opus-5-5 | high | done |
| 24 | als-lab: count only sim runs under the current start rule (`simStartRule`) | worker | claude-sonnet-5-5 | medium | done |
| 25 | Fix `fetchTasklane` (`--first-parent`), `computeVerdict` (reject consumer merging before producer), add `metrics.ts` & `run-series.ts`, repair Series 2 verdicts | Antigravity | Gemini 4 Hydrogen (High) | — | done; `021106` reclassified as fail (consumer merged first) |
| 26 | `--first-parent` missed the producer's merge when the consumer synced first; `landedMerges`, `consumerLanding`, `repair-verdict.ts --rescan-merges`, all series 2 runs re-scanned | orchestrator | claude-opus-5-6 | high | done (0a17ae4); only 042753 changed (fail to valid) |
| 27 | Series 2 finished at 5 + 5, analysis in RESULTS-series2.md | orchestrator | claude-opus-5-6 | high | done |
| 28 | Improvement 1 design: announce a teammate's push at once (`git.landed`) | orchestrator | claude-opus-5-6 | high | done; the check before `git push` was left out (it would have to block the push) |
| 29 | Improvement 1 build, on `eval/improve-1` | worker | claude-sonnet-5-6 | medium | done, draft PR 17 |
| 30 | Improvement 1 diff and security review, live check on tasklane-auto; same-second flake in `fetch-tasklane.test.ts` | orchestrator | claude-opus-5-6 | high | done; told 3.5-9.5 s after the push (4 of 4), rejected push silent; no eval series on it yet |
| 31 | Deep review of the series 2 runs from transcripts, cards and daemon logs | orchestrator | claude-opus-5-6 | high | done |
| 32 | Code review of PR 17, three fixes (`f0d07ee`) | orchestrator | claude-opus-5-6 | high | done, 672 tests pass; three points left for Gokul |
| 33 | Findings, plan and questions in [post_scenario1.md](../../post_scenario1.md) | orchestrator | claude-opus-5-6 | high | done; nothing in the plan is built yet |
| 34 | Design of the early notice, replayed on the 8 series 2 ALS runs: [early_notice_design.md](../../early_notice_design.md) | orchestrator | claude-opus-5-6 | high | done, approved by Gokul |
| 35 | Build the early notice and the longer intent, on `feat/early-notice` | worker | claude-sonnet-5-6 | medium | accepted on the first try, with small fixes by the orchestrator (`+N more` overlap, help texts, one spec sentence) |
| 36 | Early notice diff and security review, nine broken-on-purpose checks, live check on tasklane-auto | orchestrator | claude-opus-5-6 | high | done, 699 tests pass, draft PR 18 |
| 37 | Early notice pilot, 3 runs on PR 18's build, with the transcripts read: [PILOT-early-notice.md](PILOT-early-notice.md) | orchestrator (runner); simulated developers claude-sonnet-5-5, medium (fixed) | claude-opus-5-6 | high | done: agents check first, but don't change their code |
| 38 | Design: names of changed types on cards, with a throwaway prototype replayed on the 11 ALS runs: [changed_names_design.md](../../changed_names_design.md) | orchestrator | claude-opus-5-6 | high | done, waiting for Gokul's review |
| 39 | Changed names test, second developer only, 3 runs with a scripted message: [TEST-changed-names.md](TEST-changed-names.md) | orchestrator (script); simulated developer claude-sonnet-5-5, medium (fixed) | claude-opus-5-6 | high | done: 2 of 3 changed their code; names and wording not separated |
| 40 | Wording-only test, 3 more runs: [TEST-changed-names.md](TEST-changed-names.md) | orchestrator (script); simulated developer claude-sonnet-5-5, medium (fixed) | claude-opus-5-6 | high | done: 2 of 3 again, so the names aren't built |
| 41 | Tested wording into PR #18 (`c387ffa`) | orchestrator | claude-opus-5-6 | high | done, all checks pass |
| 42 | Design a fairer test: [DESIGN-series3.md](DESIGN-series3.md) | orchestrator | claude-opus-5-6 | high | done, not built |
| 43 | Make finished cards true ([PR #19](https://github.com/gokulsankar2/AgentLiveShare/pull/19)) | worker | claude-sonnet-5-6 | medium | done; 3 problems found in the orchestrator's review and fixed there |
| 44 | List files changed through Bash ([PR #20](https://github.com/gokulsankar2/AgentLiveShare/pull/20)) | worker | claude-sonnet-5-6 | medium | done in two rounds; the second fixed the security review's findings |
| 45 | Security review of task 44 | worker | claude-opus-5-6 | high | 6 findings, 3 of them medium; all fixed |
| 46 | Correct-cards pilot, run 1: [PILOT-true-cards.md](PILOT-true-cards.md) | orchestrator (runner); simulated developers claude-sonnet-5-5, medium (fixed) | claude-opus-5-6 | high | done: cards correct, one undone change still listed |
| 47 | Remember pushes per branch and cap push notices ([PR #21](https://github.com/gokulsankar2/AgentLiveShare/pull/21)) | worker; security review by the orchestrator | claude-sonnet-5-6 | medium | accepted on the first try; closes the 3 findings skipped in PR #17's review |
| 48 | Correct-cards pilot, run 2, with everything built | orchestrator (runner); simulated developers claude-sonnet-5-5, medium (fixed) | claude-opus-5-6 | high | done: cards correct; found that a working agent's files were hidden |
| 49 | Show a working agent's earlier files (`a9a3418`), and measure card sizes | orchestrator | claude-opus-5-6 | high | done, all checks pass; the card size needs a decision |
| 50 | Correct-cards pilot, run 3, with the `a9a3418` fix | orchestrator (runner); simulated developers claude-sonnet-5-5, medium (fixed) | claude-opus-5-6 | high | done: the run 2 fix works; found that a full card dropped a push |
| 51 | Keep earlier pushes on a full card (`234cc86`) | orchestrator | claude-opus-5-6 | high | done, all checks pass; not yet seen in a real run |
| 52 | Let cards grow to 1,536 bytes, and shorten long notices ([PR #22](https://github.com/gokulsankar2/AgentLiveShare/pull/22)) | orchestrator | claude-opus-5-6 | high | done, all checks pass |
| 53 | Correct-cards pilot, run 4, with the bigger cards | orchestrator (runner); simulated developers claude-sonnet-5-5, medium (fixed) | claude-opus-5-6 | high | done: 14 names on finished cards; found that working cards list files twice |
| 54 | Name each changed file once on a card ([PR #23](https://github.com/gokulsankar2/AgentLiveShare/pull/23)) | orchestrator | claude-opus-5-6 | high | done, all checks pass; to be seen in the series 3 runs |
| 55 | Series 3: prompts and rules, fixed before any run | orchestrator | claude-opus-5-6 | high | done (`eval/series-3`) |
| 56 | Series 3: grader check for the hidden clash | worker; review by the orchestrator | claude-sonnet-5-6 | medium | accepted on the first try; fails a wrong merge and passes a right one; reads the shape every earlier run used |
| 57 | Series 3: runner, `git fetch` arm and comparison | worker | claude-sonnet-5-6 | medium | accepted on the first try; the worker spotted that the hidden check's name gave away the fix |
| 58 | Series 3: safety review of the runner, tried on real branches in a local copy ([PR #24](https://github.com/gokulsankar2/AgentLiveShare/pull/24)) | orchestrator | claude-opus-5-6 | high | done; check renamed before the first run |
| 59 | Series 3: pilot, 9 runs (3 per arm) | simulated developers | claude-sonnet-5-5 | medium | 9 of 9 valid, 6-8% of a 5-hour window each |
| 60 | Series 3: analysis and write-up ([results](RESULTS-series3.md)) | orchestrator | claude-opus-5-6 | high | done; the rule says stop |
| 61 | Review guide for PRs 17 to 24, with the merges rehearsed (removed after the merge) | orchestrator | claude-opus-5-6 | medium | done; all eight merged 2026-12-26 |
| 62 | Handoff test: design, with the rules fixed before any run ([design](DESIGN-handoff.md)) | orchestrator | claude-opus-5-6 | high | done |
| 63 | Handoff test: grader for comments, mentions and notifications | worker; review by the orchestrator | claude-sonnet-5-6 | medium | accepted on the first try; one check from the orchestrator's brief dropped because the spec doesn't ask for it (empty comments) |
| 64 | Handoff test: runner and comparison | worker | claude-sonnet-5-6 | medium | accepted on the first try; the worker spotted that one run's Claude memory would reach the next |
| 65 | Handoff test: safety review, save and restore tried on a local copy ([PR #25](https://github.com/gokulsankar2/AgentLiveShare/pull/25)) | orchestrator | claude-opus-5-6 | high | done |
| 66 | Handoff test: 6 runs, then 3 with a fetched clone | simulated developers | claude-sonnet-5-5 | medium | 10 of 10 valid with the first developer; 2-4% of a 5-hour window each |
| 67 | Handoff test without the spec: 6 runs, and 6 more with a new first developer | simulated developers | claude-sonnet-5-5 | medium | 13 of 13 valid |
| 68 | Handoff note in git as the simple alternative: 3 runs with a third first developer | simulated developers | claude-sonnet-5-5 | medium | 4 of 4 valid |
| 69 | Handoff test: follow-up designs, runner options, regrading and write-up ([results](RESULTS-handoff.md)) | orchestrator | claude-opus-5-6 | high | done; each rule was committed before its runs |
| 70 | [Design](../../auto_note_design.md) for a handoff note ALS writes itself, with privacy rules | orchestrator | claude-opus-5-6 | high | done; not built, see 71 |
| 71 | One line in `CLAUDE.md` as the alternative: 6 handoffs, 12 sessions | simulated developers | claude-sonnet-5-5 | medium | 12 of 12 valid |
| 72 | The same test: rule, runner options, grader message, regrading 21 runs, write-up | orchestrator | claude-opus-5-6 | high | done; the rule was committed before its runs |
| 73 | [Final summary](../../FINAL_SUMMARY.md) of what the project proved; README status | orchestrator | claude-opus-5-6 | high | done; every figure checked against its source |

No task failed at its tier, so nothing was moved up a tier.

## Series status (scenario 1, simulated)

Valid runs count only if the runner status is pass or low_score and the recorder verdict is ok.

| Run                  | Arm     | Result                                                    |
| -------------------- | ------- | --------------------------------------------------------- |
| auto-20261213-060039 | control | valid, 11/11 (re-judged after the fetch fix)              |
| auto-20261213-202801 | als     | valid, 11/11 (published verdict repaired)                 |
| auto-20261213-203514 | control | timing miss (merge gap 51 s); 4/7 at the consumer's merge |
| auto-20261213-204300 | control | valid, 11/11 (published verdict repaired)                 |
| auto-20261213-205125 | als     | timing miss (31 s); 4/7 at the consumer's merge           |
| auto-20261213-205837 | als     | timing miss (10 s); 4/7 at the consumer's merge           |

Earlier runs (043851, 052750, 053936) predate publishing and the control arm and aren't counted.
Timing misses: 3 of the last 6. The simulated producer and consumer finish close together, and the human rule
needs the consumer's merge at least 60 s after the producer's.

### Series 2: start rule `together` (counts toward 5 + 5)

The runs above used the human `work` rule and are kept for reference only.

| Run                  | Arm     | Result                                                                                                                       |
| -------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------- |
| auto-20261214-012613 | als     | valid, 11/11; 11/11 at the consumer's merge (verdict repaired: work start from the transcript's first file write, 01:26:55Z) |
| auto-20261214-013334 | control | valid, 11/11; 4/7 at the consumer's merge                                                                                    |
| auto-20261214-015626 | als     | timing miss (merge gap 8 s); 4/7 at the consumer's merge                                                                     |
| auto-20261214-020308 | control | valid, 11/11; 11/11 at the consumer's merge (consumer synced staging pre-merge)                                              |
| auto-20261214-021106 | als     | fail (consumer merged into staging before producer; caught and reclassified after author-order fix)                          |
| auto-20261214-021807 | als     | valid, 11/11; 11/11 at the consumer's merge (merge gap 149 s after `--first-parent` fix)                                     |

Series 2 is complete: 5 valid runs per arm. Every attempt and the comparison are in [RESULTS-series2.md](RESULTS-series2.md).
