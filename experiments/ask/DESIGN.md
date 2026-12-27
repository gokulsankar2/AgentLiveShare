# Test: does a teammate's session know things git doesn't?

_Written 2026-12-26, before any run. Branch `next_steps`._

## The idea

When people pair, the useful part is often a question: "why did you do it like that?", "did you try X?". Agents can't ask each other
that. The answers exist: they are in the session that wrote the code. But that session sits on a teammate's machine, and Claude Code's own
messaging reaches only your own sessions.

ALS and commit messages both **push**: the author has to guess in advance what someone will need. Asking **pulls**: the question comes from the person
who needs the answer. The handoff test showed that a pushed note is hard to beat for what's left to do, so asking is only worth building if it answers
questions that nobody wrote down.

## Setup

This project's own history is the test case: real sessions, with real decisions by Gokul. It is a hard case for the idea, because this
repository writes down far more than most (a 110 KB spec, results and long commit messages).

1. Four commits, from four real sessions spread over the project. Picked before seeing any question.
2. **Questions.** A model sees only the commit (message and diff) and writes five questions it would ask the author before changing that code.
3. **Repo arm.** An agent answers them with the whole repository: files, docs and full git history.
4. **Session arm.** The same model answers them from the author's session around that commit, as text, with no repository.
5. Both must say "not found" rather than guess, and quote their evidence.
6. **Judging.** A model sees both answers with their evidence, in random order and without labels. I then check every verdict by hand against the
   transcript and the repository, and report where I disagree.

Questions, answers and judging all use claude-sonnet-5-6.

## The rule

Counted over the 20 questions. "Only the session" means that the session arm gave a specific, supported answer and the repo arm didn't.

| Result                                                                | Next                                                   |
| --------------------------------------------------------------------- | ------------------------------------------------------ |
| "Only the session" for at least 6 of 20, and at most 1 made-up answer | Worth building a first version                         |
| 3 or fewer                                                            | Don't build it. Git and docs already hold what matters |
| Anything else                                                         | Unclear. Look at which kinds of question it helps with |

## What it can't show

- Whether an agent would ask at the right moment, or whether the answers save work.
- Anything about sessions without a person in them, or repositories with worse docs (where the session should do better).
- The same AI wrote the code, the questions and the answers.
