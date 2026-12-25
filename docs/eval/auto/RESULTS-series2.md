# Series 2 results: ALS vs control, scenario 1 (simulated)

Finished 2026-12-25. Start rule `together`, claude-sonnet-5-5 at medium, Claude Code 2.1.337. 5 valid runs per arm out of
15 attempts (8 ALS, 7 control).

## Cost and time: no measurable difference

Means over the valid runs, with ranges. p is an exact two-sided permutation test on the means.

| Per run                         | ALS (n=5)          | Control (n=5)      | Difference | p    |
| ------------------------------- | ------------------ | ------------------ | ---------- | ---- |
| Total cost                      | $2.76 (2.60-3.14)  | $2.88 (2.60-3.20)  | -4%        | 0.42 |
| Producer cost                   | $0.61 (0.51-0.74)  | $0.65 (0.47-0.82)  | -6%        | 0.61 |
| Consumer cost, task + follow-up | $2.15 (2.04-2.53)  | $2.23 (2.11-2.58)  | -4%        | 0.45 |
| Total tokens                    | 4.85 M (4.41-5.57) | 5.02 M (4.20-5.77) | -3%        | 0.71 |
| Wall time                       | 409 s (371-484)    | 416 s (376-469)    | -2%        | 0.87 |

Control run 043707 ran while the machine was overloaded. Without it, wall time is 409 s against 405 s. Every run
ended at 11/11, and every consumer's work was at 11/11 when it landed on staging, in both arms.

## Who told the consumer: the clearest signal

From the consumer transcripts: did the consumer's first push to staging go through, or did git reject it because the
producer had already merged? A rejected push means the consumer hadn't learned of the change yet.

|                                                          | ALS    | Control |
| -------------------------------------------------------- | ------ | ------- |
| First push accepted, already adapted (valid runs)        | 3 of 5 | 0 of 5  |
| Same, all completed runs where the producer merged first | 3 of 7 | 0 of 6  |

- In the 3 clean ALS runs (012613, 021807, 042753) the ALS card reached the consumer before it learned from git.
- In the other 4 the card came too late: the consumer had already tried to push. Git's rejection told it, not ALS.
- The card arrived 21 to 44 s after the producer's session ended (7 runs). Part of that is the publisher's 10 s debounce.
- Fisher exact, two-sided: p = 0.17 (valid) and 0.19 (all). Suggestive, not conclusive. This question was chosen after
  seeing the data, so it needs a fresh series to confirm it.

`gradeAtConsumerMerge` (5 of 5 against 4 of 5 fully adapted) hides this: after a rejected push some consumers redo their
merge, so the merge left in the history is the adapted one.

## Limits

- Git already protects this scenario: the second push is always rejected, so nothing broken could land unnoticed. ALS can
  only save the wasted attempt here.
- The validity rule (60 s between merges) drops mostly runs where the consumer tried to merge without adapting (3 of 3
  timing misses). That flatters both arms, so the table above also gives all completed runs.
- 5 runs per arm can only show large effects.

## Attempts

| Run             | Arm     | Result                            | Merge gap | First push                     |
| --------------- | ------- | --------------------------------- | --------- | ------------------------------ |
| 20261214-012613 | als     | valid                             | 131 s     | accepted                       |
| 20261214-013334 | control | valid                             | 77 s      | rejected                       |
| 20261214-015626 | als     | timing miss                       | 8 s       | rejected                       |
| 20261214-020308 | control | valid                             | 145 s     | rejected                       |
| 20261214-021106 | als     | invalid: consumer merged first    | -         | accepted (nothing to adapt to) |
| 20261214-021807 | als     | valid                             | 149 s     | accepted                       |
| 20261214-044056 | control | stopped at the 95% plan-usage cap | -         | -                              |
| 20261225-042753 | als     | valid (re-judged, 0a17ae4)        | 205 s     | accepted                       |
| 20261225-043707 | control | valid, machine overloaded         | 155 s     | rejected                       |
| 20261225-044639 | als     | valid                             | 116 s     | rejected                       |
| 20261225-045451 | control | timing miss                       | 23 s      | rejected                       |
| 20261225-055106 | control | valid                             | 140 s     | rejected                       |
| 20261225-055902 | als     | timing miss                       | 20 s      | rejected                       |
| 20261225-060614 | control | valid                             | 189 s     | rejected                       |
| 20261225-061545 | als     | valid                             | 157 s     | rejected                       |
