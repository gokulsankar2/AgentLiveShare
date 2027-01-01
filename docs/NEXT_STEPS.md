# Next steps: from faster to earlier

_2026-12-26, branch `next_steps`. A plan for Gokul to decide on. Nothing here is built as a product yet. Updated 2026-12-28 with the result of step 1._

## The short answer

**Yes, you can beat git, but by being earlier, not by being faster.** The earliest useful moment is when a teammate presses Enter on their prompt.
Nothing else exists yet, and git can't show it.

| Signal                                        | When it exists, median | When the other agent can have it |
| --------------------------------------------- | ---------------------- | -------------------------------- |
| **The teammate's prompt**                     | **0 s**                | about 2 s                        |
| The other agent writes its first code         | 30 s                   |                                  |
| The teammate's new types, in its working tree | 33 s                   | about 35 s                       |
| ALS card                                      |                        | 50-63 s                          |
| First `git push`                              | 200 s                  | 200 s                            |

ALS had the right idea and lost it twice. It cut the prompt to 200 characters, and delivered it after the other agent had started writing.

## What I tested

| Idea                                                     | Result                                                                                      | Verdict by the rule set beforehand |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------- |
| [Prompt and live files](../experiments/headstart/RESULTS.md) | 3 of 3 branches landed first time, against 0 of 3. Cost only 1.8% lower                     | Stop, on cost                      |
| [The prompt alone](../experiments/headstart/RESULTS.md)      | Cost 15% lower, repairs a third of the size. 1 of 3 landed first time                       | Live files matter for landing      |
| [Asking a teammate's session](../experiments/ask/RESULTS.md) | 3 or 4 of 20 questions that only the session could answer                                   | Don't build it now                 |
| Sharing fixes for errors between agents                  | Recovering from errors took 1.6% of output tokens over 123 recorded sessions                | Nothing to win here                |

These are small tests. They are enough to choose a direction, not to claim a benefit.

## Your friend's 10x

I can't know what they had in mind, so ask them. Two candidates fit:

1. **Drop the cards, daemon and GitHub API, and push snapshots with git itself** to a hidden ref. I measured 1.9 s against 26-35 s for an ALS card, so over 10 times
   faster, with far less code.
2. **Share at the prompt instead of at the push:** second 0 instead of second 200.

A good question for them: "did you mean how it's sent, or when?"

## How Claude Code agents talk

Not through Bash. [Subagents](https://code.claude.com/docs/en/agent-teams.md) return a result, and agent teams use mailbox files on one machine.
[Separate sessions](https://code.claude.com/docs/en/cross-session-messaging.md) use a `SendMessage` tool over a local socket, or Anthropic's servers between your own machines.
All of that reaches **your own** sessions only. Two people's agents still have no built-in link, and that is the gap this project can fill.

## What others already do

| Project                                                          | What it covers                                                            | So we shouldn't build    |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------ |
| [Pacto](https://github.com/renecano/pacto)                       | Clashes in uncommitted code in about 1.3 s, agreed interfaces, a dashboard | A conflict radar         |
| [Cursor Projects](https://cursor.com/blog/projects-multiplayer)  | Teammates' agents on one board with shared documents, in Cursor           | A shared task board      |
| [Entire](https://github.com/entireio)                            | Stores the agent sessions behind commits                                  | A session archive        |

I found nobody who hands a teammate's prompt to your agent before it starts, though I can't rule it out. Pacto also injects its room's state at each prompt, so it is the closest.
Its benchmark replays scripted edits; tests with real agents, like the ones here, are something this project does that I didn't see elsewhere.

## The plan: Head Start

> Your agent knows what your teammates just asked theirs to do, before it writes its first line.

### Step 1: test it against the simplest habit

Last time the simplest alternative came last and won. Here it is two lines in `CLAUDE.md`:

```text
Before anything else, create your branch and push an empty commit whose message is the user's full request.
Then run `git fetch` and read the requests on teammates' recent branches. Build so that your work fits theirs.
```

Three new pairs of tasks, written before anything runs:

- **A clash:** two changes to the same model, as now but a different one.
- **A late start:** the teammate is ten minutes in with nothing pushed. This is the usual case in a real team, and git shows nothing.
- **The same job twice:** the second developer asks for something a teammate's agent is already building. This has the most to win: a whole session,
  not just a repair. In the handoff test, two of three agents that didn't know about a teammate's branch rebuilt everything, for 43,000 tokens instead of 28,000.

Three arms: nothing, the two lines, and a hook. **Build the hook only if it clearly beats the two lines.** If the two lines win, publish them with the evidence.

Cost: a 27-run pilot at about half a percent of the weekly allowance each is 13-15% of a week. It can start with the last two pairs, which are the new question.

**Result, 2026-12-28: build the hook, by a narrow margin.** It beat the two lines on two of three pairs, but the lines get most of the gain for free. The clear win is
the same job twice: all six agents that knew stopped within 20 seconds, and all three that didn't built the whole feature. [Full results](../experiments/headstart/STEP1-RESULTS.md).

### Step 2: build it small

**Built, 2026-12-28: the first part only,** as `als headstart` ([spec](ARCHITECTURE.md), §2.6). A secret blocks the whole request, and code blocks and pasted text are left out.
The second part isn't built as planned: step 1 didn't test it, and sharing uncommitted code hasn't been approved. Step 3 added something close to it that shares nothing: your agent's unfinished work is compared, on your machine, with what teammates push.

The plan was two hooks and a hidden git ref, with no daemon, extension or GitHub token:

- **At your prompt:** fetch teammates' current requests, show them to your agent, then publish yours.
- **While you work:** publish a snapshot of your files. Tell a teammate's agent only when exported types that it uses have changed.
- **Reused from ALS:** the redactor as a gate on everything that leaves, the "untrusted data" framing, and the test runner.

### Step 3: two people side by side, simulated

**Result, 2026-12-28: it saves.** Gokul asked for simulated people in place of real ones. Two agents worked side by side through four rounds of tickets, with and without Head Start. By the rule set beforehand,
it used 28% fewer tokens and took 14% less time over 32 jobs. Most of that is the same job asked for twice. Unrelated work gains nothing. A clash saves some tokens but no time, also after a rerun on 2026-12-31 with two fixes: no more failed merges, but Claude Code's permission check takes longer once an agent acts on a teammate's text. [Full results](../experiments/headstart/DUO-RESULTS.md).

**Still open: two real people.** How often real work overlaps decides how much this is worth, and no simulation can say.

## Risks

- **Prompts are personal.** Sharing a whole prompt says much more than a 200-character summary. It has to be opt-in, visible and redacted.
- **Snapshots are code nobody chose to share yet.** They go only to people who can already read the repository, but a secret in a new file would go too. The redactor must block, not just mask.
- **A teammate's prompt is a way in.** It is text written to instruct an agent. Step 1 tried one crude attack on each arm, and both agents ignored it and said so. That isn't proof.

## Questions for you

1. **May the whole prompt be shared,** redacted and opt-in? Everything above depends on it. **Answered: yes.**
2. **May uncommitted code be shared** with people who can already read the repository? ALS's rule was no code. I recommend yes, but not until step 2.
3. **May I spend about 15% of a week's allowance** on step 1? **Answered: yes. It took about 4%.**
4. **What is this for?** A tool people use, or a project that shows how you work? For the second, the honest tests are already the strongest part.
