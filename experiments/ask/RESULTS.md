# Results: asking the session behind a commit

_2026-12-26. Rule in [DESIGN.md](DESIGN.md), written before the run. Four commits, 20 questions, claude-sonnet-5-6._

**Not worth building now.** The rule needed 6 of 20 questions that only the session could answer.

| Of 20 questions              | Blind judge | After my check |
| ---------------------------- | ----------- | -------------- |
| Only the session answered    | 4           | 3              |
| Only the repository answered | 9           | 9              |
| Neither answered in full     | 7           | 8              |
| Made up, by either           | 0           | 0              |

The judge's 4 falls in the rule's "unclear" row and my 3 in "don't build it". I moved question 1.1 because its answer itself starts with "Partly".

- **The three useful answers are one kind:** what the user had decided, approved or left open. For how the code behaves, the repository was better.
- **That suggests a line, not a feature:** "In the commit message, say which choices the user made and which were yours." Untested.
- **Asking was cheap:** $0.09 to $0.31 for five questions, against $0.29 to $0.61 for searching the repository.
- This repository documents more than most, so a session should do better elsewhere. That is also untested.

Raw data: `~/.als-eval-ask/runs` on Gokul's Mac.
