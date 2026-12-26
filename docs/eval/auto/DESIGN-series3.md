# Design: a test ALS can win or lose

_Built and piloted on 2026-12-25: [results](RESULTS-series3.md)._

_2026-12-25. Built that evening (branch `eval/series-3`). Changes made before the first run are marked **(changed)**. This is step 4 of the plan in [post_scenario1.md](../../post_scenario1.md)._

## Why scenario 1 can't answer the question

- **Git does ALS's job.** The second developer merges to a shared branch, git rejects the push, and the agent finds the change by
  itself. Both arms end up in the same place.
- **The compiler does the rest.** Renamed fields fail the type check, so nothing stays hidden.
- **The tasks are short.** The second agent has written a third of its code within a minute.

## What changes

### 1. Land the way teams do

Each agent pushes its feature branch and stops. It doesn't merge. The runner then merges both branches into `staging`, like two
approved pull requests. Nobody's push is rejected, so nobody gets a free warning.

**(changed)** The first developer's branch lands as soon as that agent is done. The second always lands second: if it's done
earlier, it waits, like a pull request in a queue. It was "first come, first served", which would have thrown away every run where
the second agent was faster.

**(changed)** The runner tries the second merge in its own clone first. If there is a text conflict, or any check fails on the
merged code (lint, types, tests, the Reports checks, the hidden clash below), nothing lands and the second agent gets a follow-up
that names what failed, as a CI job would. It gets at most two. That repair is the cost we want to measure. The prompts were
committed before the runner was built: `docs/eval/auto/series3-prompts.md` on that branch.

### 2. Add a clash the compiler can't see

The second developer's prompt already says to count weekly throughput "using updatedAt as the completion time". The first
developer's task gets one more part, in ordinary words:

> Editing a finished task shouldn't make it look newly finished. Set `completedAt` when a task enters a done column and clear it
> when it leaves. From now on `updatedAt` changes only when someone edits the task's text, assignee or priority, not when it moves.

Each branch is right by itself. Together they compile, their tests pass, and **the throughput chart is wrong**.

The new grader check: move one task to done, edit an old finished one, then read the API. Only the moved task may count this week.

### 3. Three arms

| Arm   | What the agents get                                              |
| ----- | ---------------------------------------------------------------- |
| Off   | Nothing                                                          |
| Fetch | A hook that runs `git fetch` and names new commits on any branch |
| ALS   | Cards and notices, as shipped                                    |

If Fetch does as well as ALS, ALS isn't earning its setup.

## Measures, fixed before any run

1. **Main: repair cost.** Output tokens the second agent spends after both branches have landed, until every check passes. At most
   two follow-ups; a run that still fails gets the highest cost seen in any arm, and is counted separately.
2. **Right the first time?** Checks passed straight after both landed, before any follow-up. The hidden clash is shown on its own.
3. **Total cost:** both agents' tokens and time.

**Go on with ALS** if its median repair cost is at least 25% lower than Off, and lower than Fetch. With 3 runs per arm this is a
pilot: it finds faults in the test and shows whether an effect is plausible. It can't prove one.

## Keeping it fair

- The first developer's prompt is written and committed before anyone looks at what its card would say.
- The hidden clash may not fit on the card: the intent holds 200 characters. That is a real limit of ALS, so it isn't worked
  around in the prompt.
- Same model and effort as before (Sonnet 5.5, medium), one run at a time, arms interleaved.
- A run is only repeated if it's invalid: an agent pushed to `staging` itself, the first branch failed its own checks, or something
  crashed. At most three attempts per arm, and every attempt is reported.

## Cost

At today's size a run uses 7-13% of a 5-hour window, so nine take about one full window. The extra part of the first task and the
follow-ups will add to that. If one run uses more than 15%, stop after the first three and shrink the tasks.

## To build

| Part                                                                    | Who            |
| ----------------------------------------------------------------------- | -------------- |
| Runner: push-only prompts, merging in order, follow-up on failure       | Sonnet, medium |
| Fetch hook, and an `--arm fetch` option                                 | Sonnet, medium |
| Grader check for the hidden clash, tested on a right and a wrong branch | Sonnet, medium |
| Dry run with recorded branches before spending on agents                | Orchestrator   |
