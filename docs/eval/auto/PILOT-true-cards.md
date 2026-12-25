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

_Not run yet._
