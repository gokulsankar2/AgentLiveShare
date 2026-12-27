# After scenario 1: what we learned and what to do next

_**Update, 2026-12-26:** the project is finished. The conclusions are in [FINAL_SUMMARY.md](FINAL_SUMMARY.md)._

*Written 2026-12-25 from simulated series 2 (5 valid ALS runs, 5 valid control runs, 15 attempts), the transcripts and
cards behind them, and draft PR [#17](https://github.com/gokulsankar2/AgentLiveShare/pull/17). Numbers for cost and time
come from [RESULTS-series2.md](eval/auto/RESULTS-series2.md). The rest was measured from the transcripts for this
document.*

## The short answer

| Question | Answer |
|---|---|
| Did ALS help? | **Not measurably.** Cost, tokens, time and final quality were the same with and without it. |
| Is it working? | **The plumbing works; the message doesn't.** Cards sync reliably, but they arrive late and say little. |
| Is it useful to developers today? | **Not yet.** I wouldn't ask a team to install it on this evidence. |
| Is the idea dead? | **No.** In every ALS run it had the teammate's goal within 35 s, about 2 minutes before there was a push for git to show. It kept quiet. |

**Do first:** tell a working agent when a teammate *starts* overlapping work, and make cards list the files that changed.
Then test it in a scenario where git doesn't give the answer away.

## 1. Did ALS help?

Means over the valid runs:

| | ALS (5) | Control (5) | |
|---|---|---|---|
| Total cost | $2.76 | $2.88 | p = 0.42 |
| Tokens | 4.85 M | 5.02 M | p = 0.71 |
| Wall time | 409 s | 416 s | p = 0.87 |
| Final grade | 11/11 every run | 11/11 every run | no difference possible |
| First push already adapted | 3 of 5 | 0 of 5 | p = 0.17 |

The last row is the only encouraging one. It was picked after seeing the data, and it saves one rejected push, not the
rework.

The consumer learned of the change at the same moment in both arms: 210 s in with ALS, 213 s without (4 of the 5 control
runs; the fifth couldn't be timed automatically). After that, adapting took about 115 s in both. That adapting is about
30% of the consumer's output tokens and roughly 40% of its first-task cost. **It is the prize, and ALS currently wins
none of it.**

When the message did arrive before the first push (3 of 3 valid runs), the agent looked at the teammate's change within
seconds and adapted. Agents listen to ALS. ALS just speaks too late.

## 2. Is it working correctly?

**Works:** cards published and read in all 8 ALS runs, no daemon errors, no stray cards, about 3-5 KB of added context per
consumer, and no sign that agents followed teammate text as instructions.

**Doesn't work:**

1. **It holds back the one thing git can't say.** The consumer's daemon had the producer's card 26-35 s in, with the intent
   "Make Tasklane's board workflow configurable and make assignees real user references". The consumer began writing at
   27-40 s. It was told at 180-320 s. This is by design: `teammateUpdates` in
   [hooks.ts](../packages/core/src/hooks/hooks.ts) treats "started" as "not worth interrupting a task for".
2. **Cards list no files.** 73 of 77 recorded card versions had none, because agents edit through Bash. So the
   edit-conflict warning, the "files you both edited" line and `check_conflicts` had nothing to work with.
3. **"Finished" cards contradict themselves.** They say finished while listing nearly every task as still to do (for
   example 1 of 5 done, "Merge into staging and push" pending). Agents write a plan once and rarely update it.
4. **Finished cards can name the wrong commit.** 5 of 25 still pointed at the commit from before the work, including 2 of
   the 5 valid runs. HEAD is re-read every 30 s and frozen when the turn ends.
5. **The text hedges when it could know.** It says the change "may be on another branch or not pushed yet" when it had
   already landed on staging. PR #17 improves this.
6. **The MCP tools are nearly invisible.** Claude Code lists them by name only until an agent looks them up. In series 2,
   two of the eight consumers used one. One of those was first rejected for missing arguments, then blocked by auto mode
   as "Unauthorized Access". Anything important has to come through the hooks.

## 3. Would developers want this?

**Today, no,** for three reasons:

- Git already catches this case. The second push is rejected, the agent fetches, the type checker finds the rest.
- The most useful line in the message is "go and run `git fetch`".
- The setup cost is real: a daemon or extension, hooks, a GitHub token and an extra branch in the repo.

**It could be,** for teams where several agents work for an hour or more on overlapping code, and land through pull
requests. There a clash shows up at review, not seconds later. "Someone is changing the task model right now" is worth
interrupting for, and no git command can tell you that.

The honest pitch is *"know about a clash before anyone has pushed"*. Until a run shows that, hold the README demo.

## 4. What the experiment can't tell us

- **The scenario protects itself.** Both agents push straight to one branch, so git always tells the loser. Every run
  scored 11/11, so quality couldn't differ.
- **The tasks are tiny.** A 40 s delay is a tenth of a 7-minute task. It would hardly matter in an hour-long one.
- **Only large effects could show.** With 5 runs per arm, a true 60% against 5% would be detected only 28% of the time.
  It takes about 12 per arm for roughly an 80% chance.
- **The rules drop some misses.** Runs with under 60 s between merges don't count, and those were mostly consumers that
  hadn't adapted. Always report all completed runs too.
- **One model, one codebase, simulated people.**

## 5. Gemini's evaluation, checked against the runs

No code under `packages/` on `main` has changed since [PROJECT_EVALUATION.md](PROJECT_EVALUATION.md) was written. I found
no recorded decision to leave the gaps open for comparability, but it had that effect: all of series 2 ran the same
product code.

| Gemini's point | Status | What the runs say |
|---|---|---|
| Edits made through Bash are missed | **Open** | Confirmed, and worse than described: 73 of 77 cards had no files |
| Too few A/B runs | **Partly done** | Now 5 + 5. The answer so far is "no measurable difference" |
| ~40 s delay | **In PR #17** | Pushes heard in 3.5-9.5 s in a live check. No eval on it yet |
| Extra branch, Claude Code only | **Open** | Not tested. Don't start a second tool before the value is shown |
| Add a demo GIF | **Open, hold** | It would show a benefit we haven't measured |
| Publish the A/B results | **Done for scenario 1** | Scenarios 2 and 3 are still to run |

**Where I disagree:** it calls the project strong on engineering, which is fair, but treats usefulness as nearly shown. It
missed problems 1, 3, 4 and 6 above, and problem 1 matters most.

## 6. Draft PR #17

It announces a teammate's push within seconds. That is worth having, but **it speeds up the message git already
delivers**, so I don't expect it to change cost or time in this scenario.

I reviewed it and pushed three fixes (`f0d07ee`; lint and typecheck clean, 672 tests pass):

- Hours-old pushes are no longer announced as new.
- The handoff brief points at the branch that was pushed, not only the one the agent is on.
- `redactCard` now also cleans the new branch field.

Three points are left because they change choices the PR made on purpose (questions 4 and 5):

- A second push within 5 s is announced about 10 s later than it could be.
- A feature-branch push can replace the shared-branch push before anyone hears of it.
- A hostile collaborator can trigger a notice about every 5 s.

## 7. Plan

Order matters: steps 1-3 change what agents hear, step 4 builds a fair test, step 5 decides whether to go on.

### Step 1: make cards true (small, low risk)

*Built 2026-12-25, draft [PR #19](https://github.com/gokulsankar2/AgentLiveShare/pull/19).*

| Task | Done when | Who |
|---|---|---|
| Re-read HEAD after each Bash call and at the turn end | A commit made 1 s before the turn ends is on the finished card | Sonnet, medium |
| Stop showing leftover tasks as "next" once an agent has finished and pushed | A finished, pushed card never lists "merge and push" as to do | Sonnet, medium |
| Say where the work landed when that is known | No "may not be pushed yet" on a pushed change | Sonnet, medium |

### Step 2: list the files that really changed (medium)

*Built 2026-12-25, draft [PR #20](https://github.com/gokulsankar2/AgentLiveShare/pull/20), security-reviewed. Checked in [two real runs](eval/auto/PILOT-true-cards.md).*

The daemon asks git which files differ from where the session began, and merges that with the edit-tool list.

- Never-sync paths, redaction and size limits apply exactly as today. Only paths leave the machine.
- Files that were already changed before the session, or changed by another session in the same clone, must not be credited
  to this agent. That is the hard part.
- Done when a Bash-only session shows its files, and replaying the 8 ALS runs would give cards with files in every run.
- Sonnet, medium to build; Opus, high for the security review. The spec (§2.2) changes in the same PR.

### Step 3: warn early (the important one)

*Built 2026-12-25, draft [PR #18](https://github.com/gokulsankar2/AgentLiveShare/pull/18).*

Tell a working agent, once, when a teammate starts something. *Agreed 2026-12-25: once per teammate session. The design to
review is [early_notice_design.md](early_notice_design.md); where the two differ, it wins.*

- **When:** first sight of a working teammate, once. Pushes and finishes are still told as they happen.
- **What:** who, their intent, their branch, their files so far. A few lines, not the full card.
- **Advice:** "Check whether you depend on what they're changing. If so, plan for it or ask your user." Not "stop".
- **Risk:** noise. With ten teammates it must stay quiet about unrelated work. Start with one notice per teammate session
  and a cap per hour, and measure how often agents act on it.
- **Limit:** one sentence of intent may not be enough to design against. The consumer needs to hear "`status` becomes
  `columnId`". If the first runs show agents noticing but unable to act, share a list of changed type and field names next.
- Opus, high for the design and the security review; Sonnet, medium to build.

### Step 4: a test that could prove or disprove it

*Built and piloted on 2026-12-25, 3 runs per arm: [RESULTS-series3.md](eval/auto/RESULTS-series3.md). **No saving, so the rule says
stop.***

- **Land through pull requests,** so git doesn't reject the second developer. Grade the result right after both merge,
  before any follow-up.
- **Add a clash the type checker can't see,** such as a changed unit, default or meaning.
- **Make the tasks longer,** at least 20-30 minutes.
- **Fix the measures before running:** first, how much work the consumer wrote and then threw away; second, whether it had
  adapted by its first landing; third, cost.
- **Add a cheap third arm:** a hook that only runs `git fetch` and reports new commits. If that does as well as ALS, ALS
  isn't earning its setup cost.
- Scenarios 2 and 3 already exist and test other uses. Run them after steps 1 and 2, or they will measure the known faults.

### Step 5: decide

Aim for 12 valid runs per arm, so 36 with the third arm. **This is expensive on a Pro plan:**

- Today's runs use 7-13% of a 5-hour window and about 1% of the week each, and a third of attempts didn't count.
- At today's task size, 36 valid runs is about 54 attempts: 5-6 windows and half a week's allowance.
- Tasks of 20-30 minutes could cost about four times that, or two weeks' allowance. That is a guess from task length.

So pilot first: 3 runs per arm. Drop the third arm or shorten the tasks if the pilot shows no early effect or costs too
much. The pilot is for finding faults, not for a verdict.

- **Go on** if ALS cuts thrown-away work by at least 25%, and beats the plain `git fetch` hook.
- **Narrow it** to handoffs and team visibility if early warnings don't change what agents do but scenario 2 looks good.
- **Stop adding features** if neither holds.

**After the pilot:** "go on" is out. ALS's median repair cost was 6% above both other arms. Early notices did reach the
developers' summaries in every ALS run, so "narrow it" is still open, and scenario 2 decides it (question 11).

**After the handoff test:** ALS is useful for passing on what's left to do, but a handoff note in git does that better (questions 11 and 12).

### Not now

A second coding tool, moving off the `agent-sync` branch, the demo GIF, and more speed work on sync.

## 8. Questions for you

1. ~~**Early warnings (step 3):** may ALS interrupt a working agent when a teammate starts?~~ **Yes, once per teammate
   session** (Gokul, 2026-12-25).
2. ~~**Files from git (step 2)**~~: **built** as recommended while Gokul was away, draft
   [PR #20](https://github.com/gokulsankar2/AgentLiveShare/pull/20). It shares more file paths than before, so please check you're
   happy with that.
3. ~~**Sharing changed names:** may a card carry names of changed types and fields?~~ **Allowed, names only** (Gokul,
   2026-12-25), **but not built:** clearer wording in the early notice [worked as often](eval/auto/TEST-changed-names.md).
4. ~~**Several pushes**~~ and
5. ~~**Notice limit**~~: **built** as recommended while Gokul was away, draft [PR #21](https://github.com/gokulsankar2/AgentLiveShare/pull/21). Say so if you disagree.
6. **PR #17:** merge before step 1, or only after an eval? I recommend merging after your security review, since steps 1 and 3
   build on it.
7. **Scenario 1:** keep it as a regression check and move the main test to pull requests? I recommend yes. The simulated
   developers stay on Sonnet 5.5 at medium.
8. **Budget:** ~~start with a 9-run pilot (3 per arm)~~ **Done.** Then decide on the full 36? After the pilot I recommend no. The full set could take
   half a week's allowance at today's task size, and about two weeks' with longer tasks.
9. ~~**Card size:** may cards grow from 1,024 to 1,536 bytes?~~ **Yes** (Gokul, 2026-12-25). Built, draft
   [PR #22](https://github.com/gokulsankar2/AgentLiveShare/pull/22).
10. ~~**Files listed twice:** may a working agent's card name each file once?~~ **Built** while Gokul was away ("make your own
    decisions", 2026-12-25), draft [PR #23](https://github.com/gokulsankar2/AgentLiveShare/pull/23). Say so if you disagree.
11. ~~**What next?** May I run scenario 2, a handoff, to see if ALS is worth keeping for that?~~ **Run overnight 2026-12-26** on my own judgment, because you asked for work to continue and hadn't
    answered. [Results](eval/auto/RESULTS-handoff.md): with the full spec, ALS gives what `git fetch` gives. Without it, ALS passes on 2 of 4 planned details that git history lacks, and a handoff note
    in the commit message passes on all 4.
12. **Should ALS write the handoff note itself?** **No, by the rule set before the test.** I wrote a [design](auto_note_design.md) and first tested the simplest alternative: one line in `CLAUDE.md` that asks for what's left in the
    commit message. With the line, 3 of 3 first developers wrote a complete note and the second developers built everything in it. Without it, 0 of 3
    ([results](eval/auto/RESULTS-handoff.md#one-line-in-claudemd-six-handoffs)). Nothing was built. I recommend adding no more features to ALS.

## How this was measured

- The consumer "learned" at the first of: an ALS notice, a visible push rejection, or its own fetch showing the new commit.
- "Finished cards" are the 25 recorded versions with status `waiting_on_user`, from the 11 published ALS runs of both
  series. The 77 card versions come from the same runs.
- The share of cost spent adapting is an estimate from token counts and list-price ratios, not a billed figure.
- Review, analysis and fixes: claude-opus-5-6, high. No subagents and no new eval runs were used.
