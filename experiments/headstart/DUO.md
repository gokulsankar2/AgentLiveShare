# Two simulated people, side by side

_Written 2026-12-28, before any of its runs. Gokul asked for this in place of a test with two real people, and gave full autonomy. This replaces step 3 for
now._

## Question

When two people work on one repository through their own agents, does Head Start save time and tokens over the whole sitting, compared with git alone?

Step 1 tested one live agent against a recorded teammate. Here **both agents are live**, work carries over from round to round, and the tool under test is the
real `als headstart`, with its redactor, not the prototype.

## What changed in the tool since step 1

Step 1's runs show where time and tokens still went ([its results](STEP1-RESULTS.md)):

| Loss                                                                                                                               | Change                                                                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| No branch in Clash or Late landed first time, in any arm. Each needed a second session: 20-60 s and 1,300-3,700 output tokens      | **Push check:** right after a push, compare the branch with the newest work on origin, and tell the agent only if they clash |
| A request stays listed as current for a day, also when its work has landed                                                         | **Status:** working, pushed (with the branch) or merged. Merged ones are shortened                                           |
| An agent branches from a local `staging` that misses the teammate's landed work (expected in a longer sitting, not seen in step 1) | **Stale branch:** say so at the first request                                                                                |

## The simulation

- **Two people,** `gokul` and `joe`, each with their own clone, their own agent (claude-sonnet-5-5, medium effort) and their own tickets, written in their own words.
- **A sitting is four rounds.** Each round both start a new session with their next ticket, the second person a little later. A round ends when both jobs are done; then the
  next starts. Nobody updates their clone by hand, so it goes stale the way real ones do.

| Round     | How the two tickets relate                                                             | Second person starts after |
| --------- | -------------------------------------------------------------------------------------- | -------------------------- |
| Unrelated | Different parts of the app. Nothing to gain, so this is where the tool could only cost | 20 s                       |
| Dependent | The second needs a field that the first is adding, under a name only the first knows   | 45 s                       |
| Clash     | The first replaces a field that the second builds on                                   | 30 s                       |
| Duplicate | The same feature, asked for in other words                                             | 30 s                       |

- **Landing:** a pushed branch is merged into `staging`, checked (lint, types, tests, and what the tickets promise) and lands if all is well. Branches land one at a time, in
  the order the sessions end. If it fails, the person tells their agent once more what is wrong, at most twice.
- **If an agent stops without building:** the person accepts that in the duplicate round. In any other round they answer "That's a different job. Please go ahead and
  build it.", which costs tokens and counts as a wrong stop.
- **The network:** the remote is a local repository behind a 0.7 s delay per connection, so fetches and pushes cost about what they do on GitHub. Nothing leaves this Mac but the
  model calls.
- **Two arms:** `without` (git alone) and `with` (`als headstart on` in both clones). A pair of sittings, one per arm, runs at the same time, so both feel the same load.

## Two sets of tickets

- **Tuning set:** step 1's pairs plus an unrelated one. I may look at these runs, change the tool and run them again. They prove nothing.
- **Final set:** new tickets on a later version of the app, written before the first run of either set. **The tool is frozen before the first final run.**

## Measure

Over both people, from the first keystroke to the last landing:

- **Tokens:** output tokens, plus input, cache writes and cache reads at their usual price relative to output (1/5, 1/4 and 1/50).
- **Time:** the sum of the rounds' lengths, each from the first person's start until both jobs are done.
- Also reported: output tokens alone, repairs, branches that landed first time, and messages a person had to send.

## The rule, for the final set

Three pairs of sittings, 48 jobs; at least two pairs if the allowance runs short. **Head Start saves time and tokens if all of these hold:**

1. Over all sittings, `with` uses at least 10% fewer tokens **and** at least 10% less time.
2. Both are lower in every pair of sittings, or in two of three.
3. Every job ends right in `with`, with no wrong stops.
4. Without the duplicate rounds, `with` doesn't use more than 2% more tokens. The one big win must not hide a cost everywhere else.

If 1 to 3 hold but not 4, the claim is limited to duplicate work. Otherwise it doesn't save, and that is what gets reported.

The runs stop when the week's allowance reaches 88%. A sitting is repeated only if something crashes, a limit stops it or the Mac sleeps. Every attempt is reported.

## What it can't show

- **How often real teams overlap.** Three of these four rounds overlap on purpose. The rounds are reported one by one, so you can weigh them by your own mix of work.
- What people do: these ones write clear requests, never change their mind, and always start a new session per ticket.
- The jobs take an agent one to three minutes, and the head starts are scaled to that. Real jobs and gaps are longer.
- One small app, one model. The same AI wrote the tool, the tickets and the checks.
- Whether two free lines in `CLAUDE.md` would do as well. Step 1 found that they get most of the gain on a single request; they aren't an arm here.

## Changes after the runs began

**After the first tuning pair (`t1`), before any final run.** Head Start used 15% fewer tokens and every branch landed first time, but it took 4% longer: the push check speaks up when the agent has
already tested and pushed, so it did all of that twice, after spending three or four steps on finding out what had changed.

- **Watch:** the same comparison now also runs in the background while the agent works, and includes work that isn't committed yet.
- **Removed names:** the message says which names the teammate removed that the new code uses, and the exact command to run. "Both changed this file" is no longer reported, since
  it explained none of the 21 stored failures by itself.
- **The user's own branches** no longer count as a teammate's.
- The check on two rounds with these changes (`t2`): both agents heard about the clash 50 s into their job, before pushing, and merged at once. The dependent job took 119 s instead of 143 s, the
  clash one 111 s both times.
- `duo-usage.mjs` also lists messages that came in from the background. No measure, ticket, check or rule has changed.

**After the final runs.** Results: [DUO-RESULTS.md](DUO-RESULTS.md). One fix, not part of the numbers: the watch and the push check no longer both report the same clash at the same moment.

## Rerun of the clash round

_Written 2026-12-31, before any of its runs._

In the final runs the clash round saved 9% of the tokens and took 11% longer. In both pairs the agent knew of the clash within seconds and then lost its time in two ways:

- **A stylesheet conflict where both sides had only added rules.** It took 30 to 40 s to sort out by hand, and both times a closing brace got lost, because git moves a closing line that both sides have out of the
  conflict. In pair 1 that cost another round.
- **Half the message.** The agent that had removed `assigneeId` was told of the stylesheet, not that the teammate's new page used that name. It found out from a failed typecheck.

Two changes: the merge command the agent gets keeps both sides' blocks where that settles every conflict, and names that the agent's own work removed and a teammate's new code uses are now reported too. A name
counts as removed when at most half of it is left, where it was a quarter.

**Runs.** Only the clash round of the final set: three pairs, both arms side by side, in a folder of their own. The round starts from the base, without the two rounds before it, in both arms.

**Rule.** The one above, unchanged, over these pairs: at least 10% fewer tokens and 10% less time in total, lower in both in at least two of three pairs, and nothing wrong. Two pairs count if the
third can't be run; then both have to be lower. Every attempt gets listed.

**Limits.** The changes come from this round's own tickets and were checked against the branches of earlier runs of them, so this shows whether the cause was found, not how much other clashes gain.
