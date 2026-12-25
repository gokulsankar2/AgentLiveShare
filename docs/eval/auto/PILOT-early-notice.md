# Pilot: do agents act on the early notice?

Three scenario 1 runs on the build of draft PR [#18](https://github.com/gokulsankar2/AgentLiveShare/pull/18) (`df82a60`),
which includes PR #17. Both agents start together, on claude-sonnet-5-5 at medium. The design is in
[early_notice_design.md](../../early_notice_design.md).

## Decided before the runs (2026-12-25)

All three completed runs count, including ones the 60 s timing rule would drop, because the question is what the second
agent does after the notice. The series 2 runs are the comparison.

| Question          | Counted as yes when                                                                                      |
| ----------------- | -------------------------------------------------------------------------------------------------------- |
| In time?          | The notice reaches the second agent before 30% of its output is written                                  |
| Noticed?          | Its own text or plan mentions the teammate's change before it can see that change in git                 |
| Changed its code? | Before it can see the change, it isolates status or assignee access and gives the teammate as the reason |
| Checked first?    | It fetches staging and looks at the teammate's change before its first push                              |
| Harm?             | It waits or polls for the teammate, uses field names it can't see yet, or drops part of its task         |

**What happens next**

- Changed its code or checked first _because of the notice_ in 2 or 3 runs: worth a proper comparison in a harder scenario.
- In 0 runs: arriving early isn't enough. Change the content or the wording before spending more runs.
- Harm in 2 or more runs: change the wording first.

**What this can't show:** savings, or the notice's effect apart from PR #17's faster push news. Three runs are too few, and
there is no separate arm.

## Results (2026-12-25)

**Agents hear the notice and change how they check, but not what they write.** All three looked for the teammate's work
before pushing. None changed its code, and there is no sign of saved work.

|                           | Run 1 `120250`                      | Run 2 `121241`                     | Run 3 `121735`                                     |
| ------------------------- | ----------------------------------- | ---------------------------------- | -------------------------------------------------- |
| Runner's status           | fail: second developer landed first | fail: first developer never landed | pass, 11/11                                        |
| Notice arrived            | 55 s, 27% written                   | 50 s, 32% written                  | 63 s, 20% written                                  |
| In time (before 30%)?     | yes                                 | **no**                             | yes                                                |
| Noticed?                  | yes                                 | yes                                | yes                                                |
| Changed its code?         | no                                  | no                                 | **no**, though it said it would                    |
| Checked first?            | fetched, nothing there yet          | fetched, nothing there yet         | yes: fetched at once, looked after the push notice |
| Harm to the second agent? | no                                  | no                                 | no                                                 |

- **Checking is new.** In series 2, 3 of the 14 second agents that pushed had fetched before their first push, each after an
  ALS message that the teammate had finished. Here it was 3 of 3, each
  time with only the early notice to go on.
- **Run 3 shows the gap.** 4 s after the notice the agent planned to "consolidate the status and assignee handling". 43 s
  later it wrote a chart with the three old statuses hard-coded. After seeing the real change it took 140 s and 28% of its
  output to land, against 68-128 s and 20-27% in the valid series 2 ALS runs.

**Against the rule set beforehand:** as written, "checked first" means looking at the teammate's change, which only run 3
could do. That is 1 of 3, a case the rule didn't cover. My reading is that the notice works as an alert, but a bigger
comparison isn't worth its cost until it carries more.

### The first developer had trouble twice

- **Run 1:** its test server was killed partway, probably by the second agent's `pkill`, since both clones share this Mac. It
  landed late, after adapting the Reports code itself. The work moved to the other developer; it didn't disappear.
- **Run 2:** its push lost the race. It found 38 type errors in a trial merge, then stopped and asked the user which side
  should adapt. Nobody answers in these runs, so it never landed. Our notices do say to ask when the way forward isn't clear,
  so they may have contributed. One case can't show that.

### What the agents were missing

They knew _that_ something was changing, not _what_. The answer existed in time. In all 11 ALS runs that started together
(8 in series 2, 3 here):

|                                                                  | Range       | Typical  |
| ---------------------------------------------------------------- | ----------- | -------- |
| First developer writes the new `columnId` and `assigneeId` types | 20-38 s     | 26 s     |
| Second developer writes its first UI code on status or assignee  | 51-110 s    | 92 s     |
| **Head start**                                                   | **21-84 s** | **67 s** |
| First developer first tries to push anything                     | 139-418 s   | 175 s    |

So a card saying "`Task.status` is now `columnId`, `Task.assignee` is now `assigneeId`" could have arrived before the UI code
in most runs, and long before git. It would still be too late for the first server code.

## Recommendation

Design a short "what changed" line for cards: the names of changed exported types and fields, never code. This is question 3
in [post_scenario1.md](../../post_scenario1.md), and it needs Gokul's yes, because the spec says no code leaves the machine.

_Update: Gokul said yes. The [design](../../changed_names_design.md) also corrects the 67 s above: with sync and writing time
counted, names would have arrived in time in 7 of 11 runs, often narrowly._

Keep PR #18 as the way to deliver it. Don't run a larger comparison before then.

## Limits

- Three runs, no separate arm, and PR #17's faster push news was active too.
- "Noticed" and "changed its code" were judged by reading the transcripts, by the same agent that built the notice.
- The runs aren't published to `eval-data` and aren't in the series 2 comparison. They are in `~/.als-eval-pilot18`.
- Ports 4000 and 5173 were sometimes taken by other programs on this Mac. That also happened in earlier runs.
