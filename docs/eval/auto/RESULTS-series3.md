# Series 3 pilot: does ALS make the second developer's repair cheaper?

Run on 2026-12-25 (local time). Nine runs, three per arm, all valid, none repeated. claude-sonnet-5-5 at medium. The rules were
fixed before any run in [DESIGN-series3.md](DESIGN-series3.md); the test is draft
[PR #24](https://github.com/gokulsankar2/AgentLiveShare/pull/24) on top of PRs #17 to #23.

## The answer

**No sign that it does. The rule fixed beforehand says stop.** ALS needed a median repair cost at least 25% below "nothing shared",
and below a plain `git fetch` hook. It was 6% above both.

| Arm            | Repair tokens, each run | Median | Landed first time | Passed in the end |
| -------------- | ----------------------- | ------ | ----------------- | ----------------- |
| Nothing shared | 11,658 / 10,597 / 9,628 | 10,597 | 0 of 3            | 3 of 3            |
| `git fetch`    | 12,183 / 0 / 10,545     | 10,545 | 1 of 3            | 3 of 3            |
| ALS            | 13,372 / 9,591 / 11,228 | 11,228 | 0 of 3            | 3 of 3            |

Three runs per arm can't prove there is no effect. They do make a saving as large as 25% look unlikely in this scenario.

## The main measure had a hole

It counts only what happens after the first landing attempt. In the `git fetch` run with a repair cost of 0, the second agent merged
the teammate's work before it finished, so the cost moved rather than went away. The second agent's whole cost, chosen after seeing
the data, is fairer:

| Arm            | Second agent's output tokens, task and repair | Median |
| -------------- | --------------------------------------------- | ------ |
| Nothing shared | 34,491 / 35,607 / 34,940                      | 34,940 |
| `git fetch`    | 37,196 / 38,289 / 40,216                      | 38,289 |
| ALS            | 39,833 / 35,451 / 37,387                      | 37,387 |

Neither tool saved anything here. Both medians are higher than with nothing shared: ALS by 7%, `git fetch` by 10%.

## Why ALS didn't help

- **There was nothing to adapt to yet.** Both agents finished within about a minute of each other in every run but one. By the time
  the first agent's code existed, the second had written its own.
- **The card says who and where, not what will change.** It gave the goal and the files. None of the 15 cards the first agent
  published said anything about `completedAt` or throughput, the clash the compiler can't see.
- **Git gave the rest away.** In 8 of 9 runs both branches touched the same lines of `App.tsx`. Resolving that conflict made the
  second agent read the other change, and it then adapted correctly.

## What ALS did do

- **It told people.** In all three runs the second agent's final summary warned its user about the overlap, before anything had
  landed. With nothing shared, no run did. With `git fetch`, 1 of 3 did before landing, and only because the first branch was
  already pushed.
- **It changed the code once.** One agent kept status and assignee behind small helpers "because a teammate is reworking them". Its
  repair cost 9,591 tokens, the lowest of the ALS runs but about the same as the cheapest run with nothing shared.
- **It prompted checks.** Two of the three second agents fetched within 10 s of the early notice and found nothing to fetch.

## The cards themselves worked

All 42 cards in the three runs stayed within 1,536 bytes (largest 1,534) and none named a file twice, which confirms
[PR #23](https://github.com/gokulsankar2/AgentLiveShare/pull/23). The intent stayed whole on cards until a push was added, then was
often cut to its first sentence. No daemon stopped or restarted.

## Faults in the test

1. The main measure misses repairs made before the first landing. Use the second agent's whole cost instead.
2. The hidden clash was never tested on its own, because a merge conflict came first every time but one. It passed in all nine final
   landings.
3. The tasks take 3 to 6 minutes. Work that overlaps for hours might give early information more room to matter. This pilot can't
   say.

## Recommendation

- **Don't run the full 36.** It would spend about half a week's allowance to confirm a result that points the wrong way.
- **Stop building features meant to prevent conflicts.** Seven draft PRs of improvements are waiting (#17 to
  #23). Series 2, before them, and this pilot, with them, both show no saving.
- **Test the use that still looks plausible: handoffs and team visibility.** Scenario 2 exists for that. It wasn't run, because
  only scenario 1 is in scope for now.

Every run's full record is in `~/.als-eval-series3/runs` on Gokul's Mac. `node docs/eval/auto/src/compare-landing.ts
~/.als-eval-series3` prints the comparison again.
