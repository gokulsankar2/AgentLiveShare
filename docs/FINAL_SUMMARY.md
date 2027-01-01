# What Agent Live Share proved

_2026-12-26. The project is finished: no new features are planned. This page sums up every test and links to the full results._

_Later the same day, a new direction was tested on branch `next_steps`: [NEXT_STEPS.md](NEXT_STEPS.md)._

## The short answer

**It works, but it doesn't save work.** Agent Live Share (ALS) reliably shows a coding agent what a teammate's agent is doing. But in every comparison we ran, the best plain-git alternative did as well or better. For handoffs that means fetching first, and writing down what's left in the commit message.

| Claim we started with | What the tests say |
| --- | --- |
| Agents can share live status safely through a GitHub branch | **Yes** |
| Agents pay attention to a teammate's status | **Yes.** They check for the teammate's work more often, and some prepare their code for it |
| That saves tokens, time or rework when two agents overlap | **No sign of it** in two series |
| It makes handing over unfinished work easier | **Only if the first prompt asked for a full task list,** and one line in `CLAUDE.md` does it better |

## What was tested

Except for the first row, the developers were simulated: Claude Sonnet 5.5 at medium effort, on a small task-board app. From the early-notice test on, the rule for reading each result was written down before the runs.

| Test | Size | Result |
| --- | --- | --- |
| Two real people, with ALS | 1 run | The second agent heard about the merge about 30 s after it happened. There was no run without ALS to compare with |
| [Series 2](eval/auto/RESULTS-series2.md): two agents, overlapping tasks | 5 runs with ALS, 5 without | Cost 4% lower and time 2% lower, both within chance (p = 0.42 and 0.87). Every run got full marks |
| [Early notice](eval/auto/PILOT-early-notice.md): "a teammate just started" | 3 runs | All three agents looked for the teammate's work before pushing. None changed its code |
| [Wording of that notice](eval/auto/TEST-changed-names.md) | 6 sessions | With clearer advice, 4 of 6 agents prepared their code for the change. Little or nothing less was left to fix afterwards |
| [Series 3](eval/auto/RESULTS-series3.md): a fairer test, with all improvements | 3 runs each: ALS, a `git fetch` hook, nothing | Repair cost was 6% **higher** with ALS than with either of the others. The rule said stop |
| [Handoffs](eval/auto/RESULTS-handoff.md): one agent finishes another's feature | 24 runs | With the full spec, ALS matched `git fetch`. Without it, agents built 2 of 4 planned details with ALS (median), 0 with plain git, and 4 with a note in the commit message |
| [One line in `CLAUDE.md`](eval/auto/RESULTS-handoff.md#one-line-in-claudemd-six-handoffs) | 6 handoffs | With the line, all 4 details were built every time, once under other names than the spec's. Without it, none were, and the ALS cards didn't hold them either |

## Why it didn't help

1. **Git already tells you.** A rejected push or a merge conflict made the second agent read the other change, and it then adapted correctly.
2. **Early was not early enough.** In series 3 both agents mostly finished within a minute of each other. By the time one's code existed, the other had written its own.
3. **A small card says who and where, not what.** It is limited to 1,536 bytes and carries no code. That is good for privacy, but the details that would save work are what gets left out.
4. **Agents are good at reading git.** All six agents that were left a note in a commit message found it, without being told to look.

## What did work

- **The engineering.** About 11,000 lines of TypeScript and 831 passing tests, with no server of its own. In series 3 every card stayed within its size limit and no background process failed.
- **Privacy.** All 53 fake secrets in the test set were caught, with no false alarm on 46 harmless samples. On real sessions, 4 of 454 text fields were redacted by mistake.
- **Treating teammates' text as untrusted.** In series 2 there was no sign of an agent following a teammate's text as an instruction. None of these runs attacked it on purpose.
- **Telling people early.** In series 3, all three agents with ALS warned their user about the overlap before anything had landed. None did with nothing shared, and 1 of 3 did with the `git fetch` hook. This is the one thing git didn't match. Whether it is worth anything to real people is untested.

## Use this instead

Two lines in a team's `CLAUDE.md`:

```text
Run `git fetch` before picking up work.
When you stop with work unfinished, list what's left in the commit message.
```

The second line was tested as written. For the first, we tested a clone that had already been fetched, not the line itself.

## What we learned about testing

- **Test the simplest alternative first.** One line of text beat the feature, and we tested it last. It would have been the cheapest first test.
- **Write the rule down before the runs.** Several results looked encouraging until they were held against it.
- **Real runs find what unit tests miss.** Two faults in the cards showed up only with real agents, while every test was passing.
- **Read the failures.** More than once the grader was wrong and the code was right, and once the test setup itself had hidden a branch.

## What this can't tell you

- **Real teams weren't tested.** There was one run with two people and none to compare it with. The planned multi-day trial never happened.
- **The groups are small,** 3 to 5 runs each. They would show a large effect, not a small one.
- **The tasks were short,** 2 to 7 minutes, with one model and one app. Hours of overlapping work, bigger teams, and work that is cut off halfway might turn out differently.
- **The optional AI-written summaries were never compared.** They were off in all of these runs, and might have put more on a card.
- **The builder was also the judge.** The same AI agent built many of the improvements, designed the tests and read the transcripts.

An earlier simulated series used a different starting rule and isn't counted here.

## If someone picks this up again

Start with the untested case, not with a feature: two real people, overlapping for an hour or more and landing through pull requests, with ALS against the two lines above. Go on only if ALS clearly wins.

The parts most worth reusing are the [redactor](../packages/core/src/redact/), the [sync layer](../packages/core/src/sync/) that needs no server, and the [test runner](eval/auto/README.md) for comparing two ways of working.

**To switch ALS off,** follow the removal steps in [DOGFOODING.md](DOGFOODING.md). Deleting a card or the `agent-sync` branch hides it, but anyone who already copied the branch keeps its history.
