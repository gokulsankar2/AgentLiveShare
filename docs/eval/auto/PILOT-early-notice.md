# Pilot: do agents act on the early notice?

Three scenario 1 runs on the build of draft PR [#18](https://github.com/gokulsankar2/AgentLiveShare/pull/18) (`df82a60`),
which includes PR #17. Both agents start together, on claude-sonnet-5-5 at medium. The design is in
[early_notice_design.md](../../early_notice_design.md).

## Decided before the runs (2026-12-25)

All three completed runs count, including ones the 60 s timing rule would drop, because the question is what the second
agent does after the notice. The series 2 runs are the comparison.

| Question | Counted as yes when |
|---|---|
| In time? | The notice reaches the second agent before 30% of its output is written |
| Noticed? | Its own text or plan mentions the teammate's change before it can see that change in git |
| Changed its code? | Before it can see the change, it isolates status or assignee access and gives the teammate as the reason |
| Checked first? | It fetches staging and looks at the teammate's change before its first push |
| Harm? | It waits or polls for the teammate, uses field names it can't see yet, or drops part of its task |

**What happens next**

- Changed its code or checked first *because of the notice* in 2 or 3 runs: worth a proper comparison in a harder scenario.
- In 0 runs: arriving early isn't enough. Change the content or the wording before spending more runs.
- Harm in 2 or more runs: change the wording first.

**What this can't show:** savings, or the notice's effect apart from PR #17's faster push news. Three runs are too few, and
there is no separate arm.
