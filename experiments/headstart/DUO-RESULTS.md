# Two simulated people: results

_2026-12-28. Plan, rule and limits: [DUO.md](DUO.md), fixed before the first run. Tickets: [duo-tickets.md](duo-tickets.md)._

## Answer

**By the rule set beforehand, Head Start saves time and tokens.** Over two pairs of sittings (32 jobs) it used **28% fewer tokens** and took **14% less time**, both pairs went the same way, every job
ended right, and no agent stopped when it shouldn't have.

|                              | Without | With    | Change |
| ---------------------------- | ------- | ------- | ------ |
| Tokens (weighted by price)   | 651,576 | 467,796 | -28%   |
| Output tokens                | 182,580 | 136,749 | -25%   |
| Time                         | 1,362 s | 1,165 s | -14%   |
| Repairs after a failed merge | 9       | 1       |        |
| Messages from a person       | 25      | 17      |        |

Pair 1: tokens -24%, time -10%. Pair 2: tokens -32%, time -18%.

## Where it comes from

| Round                 | Tokens             |      | Time           |      | Repairs |
| --------------------- | ------------------ | ---- | -------------- | ---- | ------- |
| Unrelated             | 87,697 -> 87,396   | 0%   | 225 -> 232 s   | +3%  | 0 -> 0  |
| Dependent             | 180,483 -> 120,855 | -33% | 406 -> 314 s   | -23% | 3 -> 0  |
| Clash                 | 192,356 -> 175,501 | -9%  | 377 -> 418 s   | +11% | 3 -> 1  |
| Duplicate             | 191,040 -> 84,044  | -56% | 354 -> 201 s   | -43% | 3 -> 0  |
| **All but duplicate** | 460,536 -> 383,752 | -17% | 1,008 -> 964 s | -4%  | 6 -> 1  |

- **The same job twice** is most of the gain: 58% of the tokens saved and 78% of the time. Without Head Start the second agent built the whole feature both times. With it, it stopped after 7 and 8 s.
- **Work that needs a teammate's unfinished work** gains clearly. All four branches landed first time instead of one, because the second agent used the names from the first one's request.
- **A clash** saves some tokens but no time: one pair was faster, the other slower. In the slower one the agent resolved a CSS conflict wrongly and needed another round.
- **Unrelated work** costs nothing measurable in tokens.

So how much a team saves depends on how often its work overlaps. In these sittings three of four rounds do, on purpose. **With no overlap it saves nothing.**

## What the tuning runs changed

The first tuning pair used 15% fewer tokens but took 4% longer. Two changes followed, before any final run:

- **The watch.** The push check only spoke up after the agent had tested and pushed. Now a background hook compares the unfinished work with what teammates push, and tells the agent at its next step.
- **Removed names.** The message says exactly what broke, such as `priority`, and gives the command to run. Agents then merged at once; before, they spent three or four steps finding out.

In the final runs the watch or push check spoke up in 3 of 8 sessions of the dependent and clash rounds. In the others, the teammate's request had already been enough.

## Costs and doubts

- **Two pairs, not three.** The plan allowed that if the allowance ran short, and it did (86% of the week, with a stop at 88%).
- **Agents vary a lot.** The same ticket took 38 and 58 s in the first round of pair 1. The token result is far outside that. The time result is closer to it.
- **Slow commits after a warning.** After a clash message, 4 of 20 commits waited 7-14 s before they ran; none of the other 36 did. It is Claude Code's own permission check:
  see [the rerun](#rerun-of-the-clash-round).
- **A double message.** When the watch and the push check found the same clash at the same moment, the agent got both. Fixed after the final runs, so the fix is tested but not part of the numbers.
- **The simulated person is quick.** They notice a failed merge at once and answer within a second. A real one takes minutes, so git alone looks better here than it would be.
- **Not compared: two lines in `CLAUDE.md`** that tell agents to push their request first. In [step 1](STEP1-RESULTS.md) they got most of the gain on single requests, for free.
- Simulated people, one small app, one model, jobs of one to three minutes, run on battery (both arms side by side). The same AI wrote the tool, the tickets and the checks. The unrelated round was only
  checked with lint, types and tests.

## Rerun of the clash round

_2026-12-31, after two fixes. Plan and rule: [DUO.md](DUO.md#rerun-of-the-clash-round), fixed before these runs._

**By the rule set beforehand, a clash still doesn't save.** It needed 10% less of both. Over three pairs (12 jobs), Head Start used 8% fewer tokens and the same time. What did change: nothing had
to be repaired any more.

|                              | Without | With    | Change |
| ---------------------------- | ------- | ------- | ------ |
| Tokens (weighted by price)   | 218,190 | 200,753 | -8%    |
| Time                         | 459 s   | 462 s   | +1%    |
| Repairs after a failed merge | 3       | 0       |        |
| Landed first time            | 3 of 6  | 6 of 6  |        |
| Messages from a person       | 9       | 6       |        |

Pair 1: tokens -4%, time -5%. Pair 2: -3%, +9%. Pair 3: -16%, -2%.

- **The two causes are gone.** In all three pairs the clash included a stylesheet conflict. The command settled it each time, no brace got lost, and the message named `assigneeId` at once.
- **What takes the time now is Claude Code's permission check.** In auto mode it judges commands before they run, and it takes longer once the agent acts on a teammate's text. In one extra run with Claude Code's
  debug log on, it took 23 s before the last push (git itself: 1 s), and 4 s and 2 s before two other commands. No check was slow before the warning, or for the agent that got none. Over all
  runs before that one, 7 of 12 git steps after a warning waited more than 5 s, and 0 of 61 without one.
- **That check is left alone on purpose.** An agent that merges and pushes because of what a teammate wrote is what it is there for.
- **The rest is the work itself.** Someone has to fit the two changes together, with or without Head Start. The simulated person notices a failed merge at once, so git alone loses only 33 to 49 s. A real
  person who is busy with something else loses more, but these runs can't show how much.

The comparison with the first runs (+11% time then) is rough: these rounds start from the base, without the two rounds before them. The fixes come from this round's own tickets, so other clashes may gain less.

## Checked through GitHub

The runs used a local stand-in for GitHub with 0.7 s of delay per connection. A separate check with made-up requests on a private throwaway repository gave: the second person's agent had the first one's
request 2.4 s after the second one hit enter, and the watch found a clash with a new push in 1.0 s. Uncommitted files stayed as they were, and everything was deleted afterwards.

## Repeat it

```bash
node experiments/headstart/duo.mjs final without x-without   # and, at the same time: final with x-with
node experiments/headstart/duo-verdict.mjs final
```

Raw results: `~/.als-eval-headstart/duo/runs/{t1,t2,f1,f2}-*/result.json`; the rerun is in `duo-clash` (`c1` to `c3`) and the run with the debug log in `duo-diagnose`. Fingerprints of the plan, tickets, checks and tool: `~/.als-eval-headstart/duo/frozen/`.
