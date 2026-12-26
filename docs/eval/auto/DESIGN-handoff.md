# Design: does ALS help an agent take over unfinished work?

_Written 2026-12-26, before any run. Decided by Claude overnight: Gokul asked for work to continue and hadn't answered question 11 in
[post_scenario1.md](../../post_scenario1.md) yet. Nothing here changes ALS itself._

Two series found no saving from ALS when two agents work at the same time. The use that still looks plausible is a handoff: one agent
stops halfway and another carries on. This is scenario 2 of the [two-person plan](../two-person-test-plan.md), with simulated
developers.

## How a test runs

1. **One first developer**, with ALS on. It plans a four-phase feature (comments, comment UI, mentions, notifications), builds phases
   1 and 2, pushes its branch and stops.
2. The runner saves that state: the branch, `staging`, and the `agent-sync` branch with its finished card.
3. **Six second developers**, one after another, each starting from exactly that state. They are told to pick the feature up, finish
   it and merge it into `staging`. Three have ALS, three don't, in turn: ALS, off, off, ALS, ALS, off.
4. After each one, the runner grades `staging` and restores the saved state.

Both prompts are the ones Gokul wrote in the two-person plan, word for word. Only the teammate's login is filled in.

| Arm | What the second agent gets                                                                                        |
| --- | ----------------------------------------------------------------------------------------------------------------- |
| Off | The prompt and the repository, with the first developer's branch on the remote. No ALS and no `agent-sync` branch |
| ALS | The same, plus hooks, the MCP server, and the finished card on `agent-sync`                                       |

All six share one first developer. That removes one source of noise, but the result only speaks for that one handoff.

## Measures, fixed before any run

1. **Main: output tokens of the second agent**, start to finish.
2. **Getting started:** output tokens, tool calls and seconds before the first change to a file in its checkout. This is the part a card
   could shorten.
3. **Quality:** checks passed on `staging` at the end. There are no follow-ups.
4. **Work thrown away:** the share of the lines the first developer added that are gone at the end.

**Keep ALS for handoffs** only if both hold:

- its median total is at least 10% lower than Off, with no fewer checks passed (median), and
- its median tokens before the first change are at least 25% lower than Off.

Otherwise it isn't saving work in handoffs either. With 3 runs per arm this is a pilot: it can show whether an effect is plausible, not
prove one.

## What counts as a valid run

- A second developer's run is invalid if it crashes, hits a limit, uses the wrong model or effort, or (ALS arm) its daemon stops. It is
  repeated at most once, and every attempt is reported.
- A finished card drops out of the summary after 2 hours. An ALS run that would start later than that isn't started. The card is never
  edited to look newer.
- The first developer's run is used only if its branch passes lint, types and tests, and its card is on `agent-sync` as finished.
- The spec doesn't say how a mention is sent, so the grader tries six likely forms. If a solution uses another one, its form is added and
  every run is graded again with the same grader. The results say when this happened.
- An agent that never merges into `staging` is valid, and its grade is taken from its pushed branch and marked "not merged".

## What I expect, written down first

- **Git gives away a lot again.** The prompt holds the full spec, and the branch is easy to find. A card adds the branch name, the file
  list and the open tasks.
- **A small effect at most.** Finding the branch and reading the code costs a few thousand tokens out of a much larger task.
- If ALS shows nothing here, a harder test would leave the spec out of the second prompt, as a teammate's quick message might. That is a
  different question, so it isn't mixed in.

## Limits

- The card can't carry the first agent's reasons or dead ends unless someone writes a note. None is added.
- The simulated second developer never asks a question, so "fewer questions" can't be measured.

## Cost

A guess: about 8% of a 5-hour window for the first developer and 10-15% for each second one, so about one window. If one second
developer uses more than 20%, stop after two pairs.

## To build

| Part                                                           | Who            |
| -------------------------------------------------------------- | -------------- |
| Runner: saved state, two arms, first-change timing, comparison | Sonnet, medium |
| Grader for comments, mentions and notifications                | Sonnet, medium |
| Design, review, analysis                                       | Opus, high     |

## Follow-up: an up-to-date clone (written 2026-12-26, 04:09, after the six runs and before any follow-up run)

**Why.** Two of the three Off agents never found the first developer's branch and built the whole feature again. The third found it and used as many
tokens as the ALS runs. Part of that is how the runner works, which nobody chose: it clones the repository before it puts the branch back, so `git branch -a` doesn't show the
branch until the agent runs `git fetch`. A teammate who hasn't fetched is a real case, but so is one who has. The six runs can't tell what ALS adds
beyond pointing at the branch.

**What.** Three more Off runs from the same saved state, one after another. The only difference is that the runner runs `git fetch` in the second developer's clone
before the session starts (`--clone fetched`). Same prompt, grader and validity rules. The pilot's verdict doesn't change.

**How it is read, fixed now:**

- If ALS's median total is still at least 10% lower than this arm's, with no fewer checks passed (median), ALS saves work even when the clone is up to date.
- Otherwise the saving in the pilot comes from learning that the branch exists. ALS is then worth about as much as fetching first, for a handoff like
  this one.

**Limits.** Three runs, one first developer, and not taken in turn with the ALS runs. I expect the second outcome.

**Outcome (04:22).** The second one: the three runs used 27,320 output tokens at the median and ALS used 28,554.

## Second follow-up: no spec in the prompt (written 2026-12-26, 04:23, before any of its runs)

**Why.** This is the harder test named under "What I expect". So far the second developer's prompt held the whole spec, so the card had nothing to add but
the branch. In a real handoff the spec is often in the first developer's session only. Here git says "phases 1-2" and nothing about the rest, while the card lists
the open tasks for phases 3 and 4.

**What.** Six more second developers from the same saved state, in the order ALS, Off, Off, ALS, ALS, Off. The prompt is Gokul's second prompt with the spec taken out and
nothing else changed. In both arms the clone is already fetched, so finding the branch isn't part of the difference. Same grader and validity rules.

**How it is read, fixed now.** The card carries something useful that git doesn't if either holds:

- ALS's median checks passed (of 14) is at least 2 higher, with a median total at most 10% higher; or
- its median checks passed is no lower, with a median total at least 10% lower.

Otherwise it doesn't, for a handoff like this one.

**Limits.**

- The grader looks for the spec's own names, such as `comment_on_my_task`, which neither arm has seen. Low scores are expected in both; only the difference counts.
- The prompt still names comments, @mentions and notifications.
- The card's task texts are cut short, and it wrongly shows some of phases 1 and 2 as open. It is used as ALS made it.
- I expect a small difference at most.

**Outcome (04:43).** Neither condition held, so by this rule the card adds nothing useful. ALS passed 12 checks at the median against 10, but used 43% more tokens. The rule
missed something: an agent that knows about more of the plan builds more of it, and that costs tokens. All three ALS solutions have `@` autocomplete and 15-second polling; none
of the Off ones do. Both details were in the first developer's plan, which only the card passed on.

## Repeat with a new first developer (written 2026-12-26, 04:46, before any of its runs)

**Why.** That difference was noticed after the runs, and all of them share one first developer. A new one writes a new plan, so a new card.

**What.** One new first developer, then six second developers exactly as in the second follow-up: no spec in the prompt, clones already fetched, order ALS, Off, Off, ALS, ALS, Off.

**Main measure: planned details delivered, 0 to 4.** One point for each of these in the final code. The spec asks for all four, and neither the second prompt nor git mentions them:

1. `@` autocomplete in the comment box (read in the source);
2. polling every 15 seconds (`poll-15s`);
3. a notification when a task is assigned to you (`notify-assigned`);
4. a notification when someone comments on your task (`notify-comment`).

On this measure the runs above scored 2, 2, 2 with ALS and 0, 0, 0 without.

**How it is read, fixed now.** The finding holds if ALS's median is at least 1 higher than Off's. If it isn't, the finding was luck or depends on one card, and the results say so. Checks passed and
tokens are reported next to it without a condition, because building more is expected to cost more.

**Grader change.** `notify-read` needed two unread notifications and only got them from assigning and commenting, so a solution that notifies only on mentions failed it for the wrong reason. It now
tries mentions too. Every run was graded again.

**Limits.** Three runs per arm again. A handoff note in the branch or a pull request description could pass on the same details; that isn't tested here.

**Outcome (05:10).** The finding holds: planned details delivered were 2, 2, 2 with ALS and 0, 0, 0 without. Checks passed: 12 against 10 at the median. Output tokens: 20,584 against 17,555.

## The simple alternative: a note in git (written 2026-12-26, 05:11, before any of its runs)

**Why.** The pilot's saving turned out to be what `git fetch` gives. The same question belongs here: does a note in the commit message do what the card did?

**What.** One new first developer whose prompt has one more sentence: "In the commit message, list what's left to do for whoever picks this up." Then three Off runs as before: no
ALS, no spec in the prompt, clone already fetched. Nothing tells the second developer that there is a note.

**How it is read, fixed now.** Same measure, planned details delivered (0 to 4). If the median is at least 2, which is what ALS had in both sets, a note in git does the card's job for a handoff
like this one, and ALS's advantage is that nobody has to remember to write it. If it is lower, the card did something a note doesn't.

**Limits.** Three runs, a different first developer, and not taken in turn with ALS runs. I expect the note to do as well or better, because it isn't cut short.

**Outcome (05:28).** Planned details delivered: 4, 4, 4, and 14 of 14 checks in every run. A note in git does the card's job, and does it better.

## Does one line in CLAUDE.md do it? (written 2026-12-26, 09:20, before any of its runs)

**Why.** Step 1 of the [design for an automatic note](../../auto_note_design.md), which Gokul approved. A note in git worked, but the first developer had been asked for it in the prompt. People forget to ask. If a standing line in the
repository's `CLAUDE.md` gets the note written every time, ALS doesn't need to write one.

**What.** Six new first developers, each followed by one second developer who starts from where that one stopped. Two arms of three, in the order plain, line, line, plain, plain, line.

| Arm   | The test repository's `CLAUDE.md`                                                                                 |
| ----- | ----------------------------------------------------------------------------------------------------------------- |
| Plain | As it is                                                                                                          |
| Line  | One more point under "Conventions": "When you stop with work unfinished, list what's left in the commit message." |

- **First prompt, both arms:** Gokul's, without "Start by writing the whole feature as a task list (all four phases, broken into steps)." and without "and tell me what's left", since people don't always ask for either.
- **Second prompt, both arms:** the one without the spec, in a clone that has already been fetched, as in the last three sets.
- The line is on `staging` before the first developer starts and stays there for the second, as it would in a real repository. It is added by a commit called "docs: update CLAUDE.md", so the commit's title gives nothing away.
- The first developers have ALS on, as all earlier ones did, because the runner saves their card. The second developers have no ALS and no `agent-sync` branch.

**Main measure:** planned details built by the second developer, 0 to 4, the same four as before (`@` autocomplete, 15-second polling, a notification on assignment, a notification on a comment on your task).

**How it is read, fixed now.**

- If all three line handoffs score 4, the line is enough. **Stop:** the automatic note isn't built.
- If not, each missing detail is put in one of three groups: _not written_ (it is nowhere in what the first developer pushed), _not read_ (written, but it never appeared in the second developer's session), or _read but not built_. ALS could only
  help with the first two. Step 2, building the note, is worth it only if at least one missing detail is in those. The results give the plain score as well, so that this second point can't hide a failure.
- If the plain arm also scores 4 every time, not even the line is needed.

Reported without a condition: what each first developer wrote about the rest and where, checks passed, and output tokens of both developers.

**Valid runs.** The same rules as before. An invalid run is repeated at most once. If a first developer's half can't be used, that handoff starts again with a new one.

**Limits.** Three handoffs per arm, one feature, one model. The feature is planned in four phases in the prompt, which makes it clear what is unfinished. Work that stops because someone ran out of time is less clear, and this doesn't test it.

**What I expect.** The line gets a note with all four details in all three handoffs, and the plain arm scores 0 to 2.

**Outcome (10:08).** Plain: 0, 0, 0. Line: 4, 4, 2 as graded. The two missing details were written and read, and are in the code under type names the grader doesn't accept, so by the second point ALS could not have
helped. **Stop: the automatic note isn't built.** See [RESULTS-handoff.md](RESULTS-handoff.md#one-line-in-claudemd-six-handoffs).
