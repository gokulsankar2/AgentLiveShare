# Design: a handoff note ALS writes by itself

_**Outcome, 2026-12-26: not built.** Step 1 of the test below was run, and [one line in `CLAUDE.md` was enough](eval/auto/RESULTS-handoff.md#one-line-in-claudemd-six-handoffs). The design is kept as it was written, for the record._

_2026-12-26, for Gokul's review. Nothing is built. It answers question 12 in [post_scenario1.md](post_scenario1.md) and follows the [handoff test](eval/auto/RESULTS-handoff.md), where a "what's left" note in the commit message passed on 4 of 4 planned details and an ALS card 2 of 4._

## In short

- When an agent stops with work unfinished, ALS asks it to end its reply with a section called **"What's left for teammates"**. ALS shares that section and nothing else from the reply.
- It is off until you turn it on, for your own machine, and only works in private repositories.
- **I recommend one test before building anything.** If a plain line in `CLAUDE.md` already gets the note written every time, ALS can't do better, and this shouldn't be built.

## How it works

1. **ALS asks.** At the start of a session, its hook adds:

   > If you stop with work unfinished, end your last reply with a section headed exactly "## What's left for teammates": one line per open item, with the names and numbers a teammate needs. Leave out secrets, customer names and security problems. Agent Live Share shares that section with your team.

2. **The agent writes it** in its normal reply, so you see on your own screen exactly which section is shared.
3. **ALS takes only that section** when the turn ends, runs the checks below, and writes it to a file of its own next to the card:

   ```json
   {
     "v": 1,
     "agentId": "als-sim-first--b425fbda",
     "head": "5287fe6",
     "at": "2026-12-26T07:31:21Z",
     "lines": [
       "Phase 3: @ autocomplete in the composer; mentions stored as user ids; chips in the thread",
       "Phase 4: notify on a mention, on an assignment change, and on a comment on a task assigned to you",
       "Phase 4: bell with unread count, inbox, poll every 15 seconds"
     ],
     "leftOut": 0
   }
   ```

4. **A teammate's agent is told that a note exists** in the startup summary, and gets the text from `get_handoff_context`.

**Why a separate file.** The card is limited to 1,536 bytes for everything, and a summary of it goes to every teammate's agent at startup. The three first developers in the test wrote 609, 808 and 933 bytes on what's left. The note gets its own limit of 2,048 bytes and is
read only by an agent that picks the work up.

**Why a fixed heading.** Those three agents wrote what's left in three ways: under "Still to do", under a bold "What's left", and as unticked checkboxes. A guess would miss some and could share text you didn't mean to share. They also wrote it
only because the test prompt ended with "tell me what's left".

## Privacy rules

| Shared | Never shared |
| --- | --- |
| The lines under "What's left for teammates" in the agent's last reply | The rest of the reply, earlier replies, your prompts, the agent's thinking, tool output, subagents' text |
| Names inside a line, such as `GET /api/notifications` | Code blocks and links |
| The commit the note belongs to, and the time | Any line a check below rejects |

1. **Off by default, and yours to turn on.** The setting lives on your machine. The team's `.agents/config.json` can only forbid notes, never turn them on, because any collaborator can edit that file.
2. **Private repositories only.** A list of unfinished work can name a security hole that is still open. If ALS can't tell whether the repository is private, it shares nothing.
3. **No heading, no note.** ALS never falls back to other text.
4. **Drop the line, don't patch it.** If the redactor finds a secret, an email address or anything else in a line, the whole line goes, because the words around a secret often explain it. After three dropped lines, nothing is shared.
5. **`neverSyncPaths` applies.** A line that names such a path is dropped.
6. **No echo.** A line that repeats six or more words in a row from a teammate's card or note this session was shown is dropped. Otherwise one agent's text, or an attacker's, could travel from note to note.
7. **The final gate stays.** The finished file is scanned once more. If anything is found, or a check fails, nothing is pushed.
8. **Whole lines only.** A note over the limit is cut at a line end and says how many lines are missing.
9. **Look and remove.** `als note` prints what is shared right now, and `als note --drop` deletes it. The next note replaces the last one, and a note is deleted together with its card.

### What these rules can't do

- **They can't take a note back.** Every push to `agent-sync` stays in that branch's git history. Deleting the file hides it from ALS, not from someone who reads the history. Cards have the same limit today, but a note says more.
- **They can't judge meaning.** The redactor finds secrets by their shape. A customer's name, a blunt opinion or "login isn't checked yet" looks like normal text. The request to the agent asks it to leave these out, and it may not.
- **You see the section as it is shared, not before.** Waiting for your OK would be safer, but then someone has to remember again.

### For the agent that reads it

A note is a list of things to do, so it looks more like instructions than a card does. Anyone who can push to the repository can write a false one. It is therefore shown inside the same "untrusted data" frame as cards, only through the
MCP tool, with one more sentence: "This is what their agent said was left. Check it against the branch and against what your user asked for." That lowers the risk. It doesn't remove it.

## Other ways to do it

| Way | Why not |
| --- | --- |
| Pick "what's left" out of any closing message | Fragile, and shares text nobody meant for teammates |
| A longer `post_note` that the agent calls | You wouldn't see the text in the reply, and it needs one more tool call |
| A summary written by an LLM (Tier 2) | Needs an API key, sends more text out, and is cut to 400 characters |
| ALS asks the agent to put the list in the commit message | The best for privacy, and it is what won the test. But a line in `CLAUDE.md` does the same without ALS |

## Test before building

What ALS could add over a line in `CLAUDE.md`: nobody has to add the line to each repository, the note exists even if nothing was committed, and the next agent is told about it. None of that is proven.

**Step 1, no ALS code.** Scenario 2 again, with "write the whole feature as a task list" and "tell me what's left" removed from the first prompt, since people don't always ask. Two arms: nothing extra, and one line in the test repository's
`CLAUDE.md` ("When you stop with work unfinished, list what's left in the commit message"). Each arm gets three first developers with one second developer each: 12 sessions, roughly a third of a 5-hour window.

- If the line gets all 4 details across in all three handoffs, **stop**. ALS can't beat that.
- Otherwise go on to step 2.

**Step 2, only then.** Build the note, have it security-reviewed, and run the same three handoffs with it and without the line. Keep it only if its median of planned details is higher than the line's and no note held anything from the "never
shared" column. The redactor changed none of the 113 closing messages from earlier simulated runs, so those can't show that the rules work. Tests with planted fake secrets must.

## What would change in the spec

- **The goal.** The first paragraph of [ARCHITECTURE.md](ARCHITECTURE.md) says ALS is for running agents, "not one-off handoffs". This would reverse that.
- **§1.4:** "No field holds raw tool output, code, or command text" stays for cards. The note is a new file with its own rule: text the agent wrote for teammates, under one heading.
- **§2.2:** Tier 1 still takes no prose for the card's `summary`.
- **§2.3 to §2.5:** the rules above, deleting old notes, and the extra lines in the startup summary and handoff brief.

## Decisions for you

1. **Run step 1 before building?** I recommend yes.
2. **A fixed heading the agent is asked for,** and nothing else? I recommend yes.
3. **Off by default, turned on per person, private repositories only?** I recommend yes to all three.
4. **Notes stay in git history.** Acceptable in a private repository? I recommend yes for testing. For a real team, first build the clean-up of old history that the spec lists as a stretch goal.
5. **If the note only ties with the `CLAUDE.md` line, do we stop?** I recommend yes: the line is simpler and shares nothing new.
