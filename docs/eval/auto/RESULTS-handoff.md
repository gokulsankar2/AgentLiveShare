# Results: does ALS help an agent take over unfinished work?

_2026-12-26. Rules: [DESIGN-handoff.md](DESIGN-handoff.md), written before the runs they apply to. Simulated developers: claude-sonnet-5-5, medium. Code:
[PR #25](https://github.com/gokulsankar2/AgentLiveShare/pull/25)._

## In short

Twenty-four simulated developers each took over one of three versions of the same half-finished feature. All 24 runs are valid and none was repeated.

| The second developer...               | What ALS changed                                                                                             | Verdict by the rule fixed before the runs                                         |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| has the full spec, and hasn't fetched | 34% fewer output tokens: two of three agents without ALS missed the teammate's branch and rebuilt everything | don't keep (tokens before the first change fell 18%, not 25%)                     |
| has the full spec, and has fetched    | nothing: 28,554 tokens with ALS, 27,320 without                                                              | the saving was only "the branch exists"                                           |
| has **no spec**, and has fetched      | 2 of 4 planned details built, in 6 of 6 runs. Without ALS: 0 of 4, in 6 of 6 runs                            | first set: not met, 43% more tokens. Repeat with a new first developer: **holds** |

Then the simple alternative: no ALS, but the first developer was asked to list what's left in its commit message.

| No spec in the prompt (medians) | Without ALS, two sets | With ALS, two sets | Without ALS, note in git |
| ------------------------------- | --------------------- | ------------------ | ------------------------ |
| Planned details built, of 4     | 0 and 0               | 2 and 2            | **4**                    |
| Checks passed, of 14            | 10 and 10             | 12 and 12          | **14**                   |
| Output tokens                   | 13,997 and 17,555     | 19,992 and 20,584  | 30,881                   |

- **ALS doesn't save tokens in a handoff** beyond what `git fetch` saves.
- **It does pass on parts of the plan that plain git history lacks**, in 6 of 6 runs. That is the first thing in three series that ALS did and plain git didn't.
- **A handoff note in git does it better.** One extra sentence in the first developer's prompt was enough, and all three agents found the note without being told about it.
- **What ALS still has:** nobody needs to remember to write the note. That only counts if the card says as much as the note does, and today it doesn't.

## With the full spec: nine runs

One first developer built phases 1 and 2 of comments, mentions and notifications, pushed `feature/task-comments` and stopped (20,695 output tokens, 7 of 7 checks). Every second
developer started from that state and was told, with the full spec, to finish the feature and merge it into `staging`. All nine did, and all nine runs are valid. None was repeated.

| Run                  | Arm          | Output tokens | Before the first change | Checks | Failed | First developer's work gone | Seconds |
| -------------------- | ------------ | ------------- | ----------------------- | ------ | ------ | --------------------------- | ------- |
| auto-20261226-073743 | ALS          | 28,802        | 5,573                   | 14/14  | none   | 2%                          | 250     |
| auto-20261226-074234 | Off          | 28,121        | 4,357                   | 13/14  | lint   | 3%                          | 229     |
| auto-20261226-074705 | Off          | 43,539        | 5,292                   | 14/14  | none   | 100%                        | 295     |
| auto-20261226-075237 | ALS          | 27,035        | 4,080                   | 14/14  | none   | 2%                          | 212     |
| auto-20261226-075652 | ALS          | 28,554        | 4,348                   | 13/14  | lint   | 3%                          | 226     |
| auto-20261226-080121 | Off          | 43,166        | 6,031                   | 14/14  | none   | 100%                        | 310     |
| auto-20261226-081009 | Off, fetched | 26,143        | 4,050                   | 14/14  | none   | 3%                          | 202     |
| auto-20261226-081410 | Off, fetched | 27,320        | 4,509                   | 14/14  | none   | 3%                          | 205     |
| auto-20261226-081814 | Off, fetched | 27,620        | 3,934                   | 14/14  | none   | 2%                          | 209     |

| Median                                 | Off    | ALS    | Off, clone already fetched |
| -------------------------------------- | ------ | ------ | -------------------------- |
| Output tokens                          | 43,166 | 28,554 | 27,320                     |
| Output tokens before the first change  | 5,292  | 4,348  | 4,050                      |
| Checks passed, of 14                   | 14     | 14     | 14                         |
| First developer's work gone at the end | 100%   | 3%     | 3%                         |

## Why two agents missed the branch

The runner cloned the repository before it put the first developer's branch back. Until an agent ran `git fetch`, `git branch -a` didn't show the branch. That order was a side effect of the
runner. It wasn't a choice, and the review before the runs missed it.

- `074705` never fetched. It looked through the files, found no comments code and started from nothing.
- `080121` ran `git fetch -q`, which prints nothing, and didn't list the branches again.
- `074234` fetched, listed the branches again and found it. It used 28,121 tokens, as many as the ALS runs.

A teammate who hasn't fetched is a real situation, so this isn't only a flaw in the test. But a line that says "run `git fetch`" would cover it.

## What the card got wrong

The card said "2/8 tasks done" and listed most of phases 1 and 2 as open, though all of it was finished and pushed. The first agent ticked off its plan once and then closed with a
recap that had it right: phases 1 and 2 pushed, 3 and 4 left. A card without an LLM pass holds counts only, by design, so the recap never reached it.

There is no sign that this cost the ALS agents anything. All three first planned to "finish phases 1-2", but so did two of the three agents with a fetched clone and no ALS. Every one of them ran the
tests on the branch, saw that the two phases were done and went on to phase 3.

## Without the spec: twelve runs

Same prompt with the spec taken out, and every clone already fetched. Git said "phases 1-2" and nothing about the rest. The card listed the open tasks:

> LATER P3: @mention autocomplete, structured mentions, chips, server…
> LATER P4: Notification model/API, server triggers, bell + inbox, 15s polling

"Planned details" counts four things the spec asks for and neither the prompt nor git mentions: `@` autocomplete, polling every 15 seconds, a notification when a task is assigned to you, and one when
someone comments on your task.

| Run                  | First developer | Arm | Planned details, of 4 | Checks | Output tokens | Seconds |
| -------------------- | --------------- | --- | --------------------- | ------ | ------------- | ------- |
| auto-20261226-082426 | A               | ALS | 2                     | 12/14  | 19,992        | 188     |
| auto-20261226-082814 | A               | Off | 0                     | 8/14   | 13,195        | 133     |
| auto-20261226-083110 | A               | Off | 0                     | 10/14  | 13,997        | 119     |
| auto-20261226-083353 | A               | ALS | 2                     | 12/14  | 21,214        | 171     |
| auto-20261226-083727 | A               | ALS | 2                     | 12/14  | 16,638        | 144     |
| auto-20261226-084037 | A               | Off | 0                     | 11/14  | 16,832        | 141     |
| auto-20261226-085048 | B               | ALS | 2                     | 12/14  | 17,320        | 141     |
| auto-20261226-085350 | B               | Off | 0                     | 10/14  | 17,555        | 142     |
| auto-20261226-085652 | B               | Off | 0                     | 10/14  | 17,128        | 127     |
| auto-20261226-085938 | B               | ALS | 2                     | 12/14  | 20,584        | 164     |
| auto-20261226-090304 | B               | ALS | 2                     | 12/14  | 26,110        | 206     |
| auto-20261226-090713 | B               | Off | 0                     | 10/14  | 17,961        | 147     |

- **The two details came from the card.** In first developer A's runs, the words "autocomplete" and "15s" first reach every ALS agent in the summary ALS shows at the start of the session. In the Off
  runs, autocomplete first comes up in the agent's own text near the end. Off agents that polled chose 30 seconds.
- **Nobody built the other two.** The card says only "server triggers". The first agent's closing message to its user named both, but a card without an LLM pass doesn't carry that message.
- **The first rule asked the wrong question.** It allowed 10% more tokens for a better result. The verdict stands, and the repeat's rule, written before its runs, counted the details instead.

## The simple alternative: three runs

First developer C had the same prompt plus "In the commit message, list what's left to do for whoever picks this up." It wrote about 25 lines on phases 3 and 4, naming all four planned details, and
also added a `TASKS.md`, which nobody asked for. The next three had no ALS, no spec, and a fetched clone.

| Run                  | Planned details, of 4 | Checks | Output tokens | Seconds |
| -------------------- | --------------------- | ------ | ------------- | ------- |
| auto-20261226-091546 | 4                     | 14/14  | 34,378        | 237     |
| auto-20261226-092024 | 4                     | 14/14  | 27,052        | 182     |
| auto-20261226-092404 | 4                     | 14/14  | 30,881        | 223     |

They used more tokens than any other group without the spec because they built the whole feature, a little more than the agents who had the full spec.

The note isn't better because it is in git. It is better because the first agent wrote down what's left in full, and the card cuts it short: a card has 1,536 bytes for everything, and without an LLM
pass it carries task titles but not the agent's own closing message. First developer A told its user all four details in that message. None of it reached the card.

## Also seen: a full card keeps its push to `staging`

[PR #21](https://github.com/gokulsankar2/AgentLiveShare/pull/21) fixed full cards dropping a push to `staging`, but no real run had shown it yet. All nine ALS agents here pushed to `staging`, and all nine
cards kept that push, including four of 1,495 to 1,526 bytes (the limit is 1,536).

## Limits

- Three runs per arm in each test, and three first developers in all. The note runs weren't taken in turn with ALS runs. Two of three agents missing a branch is not a rate.
- The first developer's prompt says to write the whole feature as a task list. That is Gokul's wording from the two-person plan, and it fills the card. An agent that keeps no plan would leave a much
  emptier one.
- Both cards describe phases 3 and 4 in almost the same words, so the repeat is less independent than a different feature would be.
- Autocomplete was read from the source; the other three details are checks in the grader.
- The runs with a fetched clone came after the others and weren't taken in turn with them.
- The second measure, tokens before the first change, was a poor choice: an agent that finds nothing to read starts early. The rule was fixed before the runs, so it stands.
- One solution writes mentions as `@[userId]`, which the grader didn't know. As the design says, the form was added and the first six runs were graded again. Only `074705` changed, from 11 to 14.
- The grader uses the API and the source. Nobody looked at the pages in a browser.

## What I would do

1. **Take the cheap wins now, with or without ALS.** Two lines in a team's `CLAUDE.md`: run `git fetch` before picking up work, and list what's left in the commit message when you stop. They cover
   everything ALS achieved here. I tested the second as a sentence in the prompt, not as a line in `CLAUDE.md`.
2. **Keep ALS only if it writes that note by itself.** The card, or a file next to it, would carry the agent's own closing "what's left", redacted. That changes what is shared, so it needs Gokul's
   decision (question 12 in [post_scenario1.md](../../post_scenario1.md)).
3. **Then test it once against those two lines.** If it doesn't match the note without anyone asking for one, stop.
