# Test: does it help to get a teammate's work before it's pushed?

_Written 2026-12-26, before any run. Branch `next_steps`._

## Why this, and why now

[FINAL_SUMMARY.md](../../docs/FINAL_SUMMARY.md) gives two reasons ALS didn't help: git already tells you, and early wasn't early enough.
Before building anything faster, this asks whether **any** faster system could pay off.

Measured from the nine series 3 runs:

| What happens                                     | When, median |
| ------------------------------------------------ | ------------ |
| Both prompts are sent                            | 0 s          |
| Second developer writes its first code           | 30 s         |
| ALS card reaches the second developer            | 50-63 s      |
| First developer has written the new shared types | 33 s         |
| First developer first pushes                     | 200 s        |

Two things follow:

- **The new types exist about 165 s before git shows them.** ALS never sent them, because cards carry no code.
- **Even an instant copy of the types comes too late on its own.** The second developer starts writing at 30 s. Only the prompt exists
  earlier. So the prompt has to say what is coming, and the live files have to follow.

The most it can save is the repair: about 10,600 of the second developer's 35,000 output tokens, or 30%.

## What is tested

1. **At the first prompt,** a hook shows the second agent the teammate's whole request and says its files are shared live.
2. **While the teammate works,** every change to its files is a commit on `origin/live/gokul`, made without touching its own branch.
3. **Once, when exported types change,** a hook shows the second agent that part of the diff and says to rebase onto it.
4. **When the teammate has pushed,** a hook says so, once.

The second agent uses plain `git fetch` and `git rebase`. There is no new tool to learn.

**Sharing code is a change from ALS,** whose cards never carry any. The teammate can already read every pushed branch in the same
repository, so this shares the same code with the same people, only sooner. Secrets are the real risk: a product would have to scan each
snapshot with the ALS redactor and hold back any that fails. The test uses made-up code, so it doesn't.

## Setup

- **Only the second developer is a live agent:** same prompt, model (Sonnet 5.5, medium), limits and starting commit as series 3.
- **The first developer is replayed** from the three series 3 runs with nothing shared, one per run. `prepare-replay.mjs` rebuilds its
  files after every change, at the recorded times. Two of the three end identical to the pushed commit; the third misses two small edits, so
  the real pushed commit is always the last step.
- **Landing is as in series 3:** the first branch lands when its developer finishes. The second is merged into `staging`, graded by the same
  checks, and gets at most two follow-ups. One addition: if the second branch sits on a live commit, the runner first moves it onto
  `staging` with `git rebase --onto`, as the tool would on push.
- **The comparison is the same three runs' own second developers.** Each new run faces the same first developer as its control did.

| Control run          | Whole cost of the second developer | Of that, repair | Landed first time |
| -------------------- | ---------------------------------- | --------------- | ----------------- |
| auto-20261226-025703 | 34,491                             | 11,658          | no                |
| auto-20261226-031900 | 35,607                             | 10,597          | no                |
| auto-20261226-033853 | 34,940                             | 9,628           | no                |

## The rule

The main measure is the second developer's output tokens, task and repair together. Series 3 showed that repair alone can hide cost.

| Result over the three runs                                                                | Next                                                          |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Median at least 15% lower, at least 2 of 3 land first time, and all three pass in the end | Worth building. Next test: against plain git habits, live     |
| Median less than 5% lower, or at most 1 lands first time                                  | Stop. Being faster than git doesn't pay for this kind of work |
| Anything else                                                                             | Unclear. Read the transcripts, build nothing yet              |

Also reported, without a rule: seconds from start to landed, and whether the agent waited, copied the teammate's work or changed its files.

A run is repeated only if something crashes or a limit stops it. Every attempt is reported.

## What it can't show

- Three runs with an old control show a large effect, not a small one.
- The replayed teammate can't react to anything, so this says nothing about two agents agreeing on something.
- Delivery here is a local folder. How long it takes through GitHub is measured separately.
- One small app, one pair of tasks, chosen because they clash.

## Second test: the prompt alone

_Written 2026-12-26, after the first test and before these runs._

The first test ended at "stop" by its rule: median cost fell only 1.8%. But all three branches landed first time, against none of the
controls, and in all three the very first code (at 21, 36 and 35 s) already used the teammate's new model, before its files were shared. That
came from the prompt. If the prompt alone does it, the live files aren't needed, and what is left to build is much smaller.

Same setup and same three teammates, with two changes: nothing is shared while the teammate works, and there are no later notices. The
second agent sees the teammate's request at its first prompt and is told to fetch before it pushes. The teammate's branch appears when it
was really pushed.

**The measure is now "lands first time",** chosen after seeing the first test. So this can only pick between two designs. Whether either one
helps needs a new test on new tasks.

| Lands first time | Next                                                                |
| ---------------- | ------------------------------------------------------------------- |
| 3 of 3           | The live files add nothing here. Build and test prompt sharing only |
| 0 or 1 of 3      | The live files matter. Test the two together                        |
| 2 of 3           | Unclear. Read the transcript of the miss                            |
