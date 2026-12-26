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

### Run 2: PR #17 to #21 (`auto-20261225-232636`, graded 11 of 11)

| Question                                      | Answer                                                                            |
| --------------------------------------------- | --------------------------------------------------------------------------------- |
| Do cards list files?                          | Yes, but only 3 names on each finished card, plus a count of the rest (25 and 14) |
| Any file credited to the wrong developer?     | No. Every listed file is in that developer's commits                              |
| Does the finished card name the right commit? | Yes, both                                                                         |
| Finished work listed as next?                 | No                                                                                |
| "A fetch gets it" said only when true?        | Yes                                                                               |
| Notices                                       | Start, push and finish: once each                                                 |
| Anything broken?                              | **Yes: a working agent's files were hidden.** Fixed, see below                    |

The second agent heard about the push at 183 s, fetched 2 s later, rebased and adapted its code, and only then pushed for the first
time.

**The fault:** before merging, the first agent asked `get_team_status` about its teammate and concluded it had "no commits or files
yet". The teammate's card listed 3 files and "+7 more". For a working agent the tool showed only files edited in the last minutes. It
now shows earlier ones too, and counts the rest (`a9a3418`, in PR #20).

**Why only 3 names:** the card is full. Both agents had a 6-step plan on it. The run 1 card with 14 names had no plan.

| Finished card                               | 1,024 bytes (today) | 1,280 | 1,536 (the hard cap) |
| ------------------------------------------- | ------------------- | ----- | -------------------- |
| Run 1, first developer (29 files, no plan)  | 13 names            | 14    | 14, full intent      |
| Run 1, second developer (17 files, 4 steps) | 4 names             | 12    | 14, full intent      |
| Run 2, first developer (28 files, 6 steps)  | 3 names             | 11    | 14, full intent      |
| Run 2, second developer (17 files, 6 steps) | 3 names             | 9     | 14, full intent      |

_Computed from the recorded cards and commits. 14 names and a count is the most a card can hold._

Files that aren't named can't trigger a conflict warning. I recommend letting cards grow to 1,536 bytes, which is the hard cap
already in the spec. **That changes the spec's 1,024-byte target, so it needs Gokul's yes.**

### Run 3: the same build with the `a9a3418` fix (`auto-20261225-233703`, graded 11 of 11)

| Question                                      | Answer                                                                                |
| --------------------------------------------- | ------------------------------------------------------------------------------------- |
| Do cards list files?                          | Yes, but again only 3 names each, plus a count (25 and 16)                            |
| Does the finished card name the right commit? | Yes, both                                                                             |
| Finished work listed as next?                 | No                                                                                    |
| Notices                                       | Start, push and finish: once each                                                     |
| Is the run 2 fault gone?                      | Yes. `get_team_status` showed the first agent 3 of its teammate's files and "15 more" |
| Anything broken?                              | **Yes: a push to `staging` was missing from the card.** Fixed, see below              |

The second agent isolated `status` and `assignee` behind small helpers after the early notice (49 s), and fetched the teammate's push
1 s after hearing about it (196 s). It merged that change before its own first push.

**The fault:** the second agent pushed `staging` and then `feature/reports`, one second apart. Its card kept only the feature branch.
PR #21 exists to prevent exactly this, but a full card dropped the earlier push to make room. Nobody missed anything here, because the
first agent had already finished. Earlier pushes now outlast the plan items (`234cc86`, in PR #21).

**Not yet seen in a real run:** that last fix. A test with the shape of this run's card fails on the old code and passes on the new.

Both faults, in run 2 and run 3, passed every unit test beforehand, and the missing push has the same cause as the missing file
names: full cards. That is one more reason for the 1,536-byte limit proposed above.

### Run 4: cards of up to 1,536 bytes, PR #17 to #22 (`auto-20261226-022218`, graded 11 of 11)

Gokul approved the bigger cards on 2026-12-25.

| Question                                       | Answer                                                                                             |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Do finished cards list more files?             | Yes: 14 names each, plus a count (13 and 6). Runs 2 and 3 had 3 names                              |
| Is the full intent on finished cards?          | Yes, on both                                                                                       |
| Do cards stay within the limit?                | Yes. The largest was 1,532 bytes                                                                   |
| Any file credited to the wrong developer?      | No. Every listed file is in that developer's commits                                               |
| Does the finished card name the right commit?  | Yes, both                                                                                          |
| Was a shared file named?                       | Yes: the finish notice named `client/src/styles.css`. Six more files changed by both weren't named |
| Is the full intent on cards of working agents? | **No**, see below                                                                                  |

**Files are listed twice on a working card.** Every file being edited is written under both `modified` and `inProgress`. That took 92 to
288 bytes per card, and the intent was cut to its first sentence to make room on 6 of the 7 working cards that listed files. Computed
from the recorded cards, writing each name once would have kept the full intent on all of them. Not built: it changes what the two
lists mean, so it needs Gokul's yes.

**ALS was too late for the push.** The second agent checked `get_team_status` 9 s before the first agent's push, then pushed about one
second after it. Git rejected that push, and the agent fetched and merged the change itself. It had heard the early notice at 51 s
but chose to check the branch before merging instead of preparing its code, so it did the rework after its feature was finished.

**Not tested by this run:** a push to two branches (the `234cc86` fix, still not seen in a real run), and shortened notices, which need
about six teammates.
