# Pilot: scenario 1 with correct cards

_Checks written 2026-12-25, before any run. Results are added below afterwards._

Scenario 1 again, one run at a time, with everything built so far: PR #17, #18, #19 and the file listing. The simulated developers
are unchanged (Sonnet 5.5, medium). It checks that the cards are **correct with real agents**. It can't show savings: scenario 1 is
too easy for that ([why](DESIGN-series3.md)).

## What is checked, per run

| Question                                                 | Pass                                                                                                |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Do cards list files?                                     | Each developer's finished card lists files, and each listed file is in that developer's own commits |
| Any file credited to the wrong developer?                | None                                                                                                |
| Does the finished card name the right commit?            | It equals the last commit in that developer's clone when the turn ended                             |
| Does a finished, pushed card list finished work as next? | No                                                                                                  |
| Is "pushed, so a fetch gets it" said only when true?     | Yes                                                                                                 |
| Early notice and push news still arrive?                 | Each at most once, as in the last pilot                                                             |
| Anything broken?                                         | No daemon errors, no stray cards, the run is graded as usual                                        |

**Runs:** up to 3, as the 5-hour limit allows. Any "no" is a fault to fix, not a matter of averages.

**Also reported, without a pass mark:** whether the second agent ran into the new file warnings, and what it did.

## Results

### Run 1: PR #17 to #20 (`auto-20261225-230611`, graded 11 of 11)

| Question                                         | Answer                                                                                                        |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| Do cards list files?                             | **Yes.** Every card after the first write. The finished cards listed 14 and 5 files, plus a count of the rest |
| Any file credited to the wrong developer?        | No                                                                                                            |
| Is each listed file in that developer's commits? | **All but one:** `.gitignore`, which a browser tool changed and the agent then restored                       |
| Does the finished card name the right commit?    | Yes, both                                                                                                     |
| Finished work listed as next?                    | No. The second agent ticked off 1 of 4 tasks; the rest would show as "open in its plan"                       |
| "A fetch gets it" said only when true?           | Yes, once, and it was true                                                                                    |
| Notices                                          | Start, push and finish: once each                                                                             |
| Anything broken?                                 | No                                                                                                            |

`.gitignore` is a real change that was undone, not another developer's file. It is now a documented limit
(`docs/ARCHITECTURE.md` §2.2, in PR #20).

**What the second agent did with it:**

- **48 s:** heard that the first had started, and put status and assignee behind helpers "to keep a later switch to a single edit".
- **178 s:** heard about the push 3 s after the card was written. It said "I'll commit my work, merge it in, and adapt", and did that
  before its own first push.
- **197 s:** was told that both had edited `client/src/App.tsx`. None of the 54 earlier transcripts ever showed a shared file.

One run says nothing about savings.

**Worth a decision later:** with more files on a card, the intent is cut back to its first sentence (182 to 84 characters here),
because the extra sentences go first when a card is full. The early notice goes out before that happens, but a teammate who joins
later sees only the short version.
