# Results: does ALS help an agent take over unfinished work?

_2026-12-26. Rules: [DESIGN-handoff.md](DESIGN-handoff.md), written before the runs they apply to. Simulated developers: claude-sonnet-5-5, medium. Code:
[PR #25](https://github.com/gokulsankar2/AgentLiveShare/pull/25)._

## In short

- **The fixed rule says: don't keep ALS for handoffs.** It needed 10% fewer tokens in total and 25% fewer before the first change. ALS had 34% and 18%.
- **The 34% is real but has a simple cause.** Two of the three agents without ALS never found the first developer's branch and built the whole feature again. ALS named
  the branch when the session started, and all three of its agents used it.
- **`git fetch` does the same.** With a clone that had already fetched, three more agents without ALS all found the branch and used 27,320 tokens at the median. ALS
  used 28,554.

So in this handoff ALS was worth about as much as fetching first. That helps a teammate who hasn't fetched, and nobody else.

## The runs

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

## Limits

- Three runs per arm and one first developer. Two of three agents missing a branch is not a rate.
- The runs with a fetched clone came after the others and weren't taken in turn with them.
- The second measure, tokens before the first change, was a poor choice: an agent that finds nothing to read starts early. The rule was fixed before the runs, so it stands.
- One solution writes mentions as `@[userId]`, which the grader didn't know. As the design says, the form was added and the first six runs were graded again. Only `074705` changed, from 11 to 14.
- The grader uses the API and the source. Nobody looked at the pages in a browser.
