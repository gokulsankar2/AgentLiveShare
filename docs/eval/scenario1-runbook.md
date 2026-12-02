# Scenario 1 runbook (attempt 2 onward)

The prompts are **unchanged** from attempt 1: yours is "S1 · You" in [two-person-test-plan.md](two-person-test-plan.md) §5, Joe's is "Scenario 1" in [partner-prompts.md](partner-prompts.md) plus the follow-up. Nothing about measurement goes into any prompt, because an agent that knows it's being measured behaves differently. All measuring is done by `record-run.mjs`, which runs in a separate terminal and pushes what it sees to the `eval-data` branch of the AgentLiveShare repo.

**Roles:** Gokul is `first` (changes the data model). Joe is `second` (builds Reports). Use `--attempt r2` for the first retry, `r3` for the next, and so on. Both people must pass the same `--arm` and `--attempt`.

**What changed from attempt 1, and why:** attempt 1 used a fixed 3-minute stagger. Gokul's agent took ~4 minutes, Joe's ~8, so the merge landed while Joe's agent was still reading the code. Now Joe starts the moment Gokul's session starts (the recorder prints GO), and the recorder judges whether the merge landed mid-task. See §9 of the plan.

## 0. One-time prep (both)

- Both: `git -C <your AgentLiveShare clone> pull` (the recorder and exporter are in `docs/eval/`). Node 22.12+ and `gh auth status` signed in. The recorder pushes using `gh`'s login, so no extra setup.
- Both: same Claude Code version (`claude --version`, expected 2.1.334), model Sonnet 5.5, auto mode. Run `bash partner-check.sh <tasklane> <AgentLiveShare>` (Joe: the command in the setup README) and fix any `FAIL`.
- Both: clocks set automatically (the verdict compares timestamps from two machines), and the laptop **will not sleep** during the run (macOS: run `caffeinate -dimsu` in a spare terminal; Windows: Settings → Power → never sleep while plugged in). A sleeping laptop stops recording and syncing.
- Both: VS Code open on the tasklane folder with ALS syncing (`👥` in the status bar), for ALS arms. The recorder reads VS Code's own on-disk Output log, so nothing needs saving by hand.

## 1. Reset (once, before each arm)

**Gokul**, in the tasklane clone. Archive the finished attempt first, using the prefix `s1-als-r1` for attempt 1 (then `s1-als-r2`, and so on):

```bash
git fetch --prune origin && for b in staging $(git for-each-ref --format='%(refname:lstrip=3)' 'refs/remotes/origin/feature/*'); do git push -q origin "refs/remotes/origin/$b:refs/archive/s1-als-r1/$b"; done
```

Reset staging and delete the feature branches (remote, then local):

```bash
git push -f origin v0-baseline:refs/heads/staging
```

```bash
for b in $(git for-each-ref --format='%(refname:lstrip=3)' 'refs/remotes/origin/feature/*'); do git push -q origin --delete "$b"; done
```

Clear the old cards so the last attempt's agents don't show up as teammates:

```bash
git push origin --delete agent-sync
```

**Both**, in your tasklane clone (Joe: Git Bash):

```bash
git fetch --prune && git checkout staging && git reset --hard origin/staging && git branch --list 'feature/*' | xargs -r git branch -D && npm run seed
```

**Both:** run **Developer: Reload Window** in VS Code (restarts the ALS daemon), and check that `👥` comes back. For a **control** arm, switch ALS off first using the steps in the plan §1.2 / setup README, and confirm `grep -c -- '--als-hook' .claude/settings.local.json` prints `0`.

## 2. Start the recorders (before anyone pastes a prompt)

Open a **new terminal** in a folder that is **not** inside tasklane (for example your AgentLiveShare clone's `docs/eval` folder). Do not start it from Claude Code. Replace `<arm>` with `als` or `control`.

**Gokul:**

```bash
node record-run.mjs --scenario 1 --arm <arm> --attempt r2 --person gokulsankar2 --role first --repo-path ~/Desktop/Projects/tasklane
```

**Joe** (Git Bash on Windows works the same; use his real clone path):

```bash
node record-run.mjs --scenario 1 --arm <arm> --attempt r2 --person JoeMoSher --role second --repo-path ~/als-collab/tasklane
```

Each prints `recording s1-<arm>-r2 …`. Joe's also prints `waiting for the first person to start`. **Leave both windows open and don't touch them.**

## 3. The run

1. **Both**, before anything starts: open a **new** Claude Code session in the tasklane folder (Sonnet 5.5, auto mode). Paste your prompt into the box, but **don't send it yet**.
2. **Gokul:** send his prompt. Note nothing; the recorder logs the time.
3. **Joe:** send his prompt **the moment his recorder window prints `GO`** (10–30 s after Gokul sends). Don't wait for a message from Gokul, and don't ask him anything.
4. Neither person types anything else except the scripted answers (Joe: the three answers in the partner prompts file; Gokul: "Use your best judgment."). The recorder counts every extra prompt as unscripted and lists it as a warning.
5. **Joe's follow-up:** when Joe's agent says it's done, check `git log origin/staging --oneline` shows Gokul's merge. If it doesn't, wait for it. Then send the follow-up prompt in the **same** session.
6. When both agents are done, **do nothing more**. Don't open other sessions in tasklane.

## 4. Check the result

Each recorder prints a `verdict:` line and, about 10 minutes after the last activity, `run complete and idle; final snapshot pushed` and exits (Ctrl-C also does a final snapshot).

| Verdict | Meaning | What to do |
|---|---|---|
| `VALID RUN` | The merge landed after Joe's agent had started and begun editing, and Joe still had at least a minute of work left. Models were right and ALS was on or off as intended. | Keep it. Warnings (extra prompts) are logged in the data. |
| `TIMING MISS: … not begun editing` or `… not started` | The merge landed too early or too late. | Reset (§1) and redo the same arm, same prompts. |
| `TIMING MISS: … less than a minute after` | Joe finished almost at once after Gokul's merge. | Redo the same arm. |
| `INVALID … ALS injection(s) in a CONTROL run` | ALS was not off. | Fix the setup (plan §1.2), reset, redo. |
| `INVALID … model was …` | Wrong model. | Redo with Sonnet 5.5. |

Two misses in a row means the timing needs a design change, not another attempt: tell me.

## 5. What was recorded without any work from you

Under `runs/s1-<arm>-r2/` on the `eval-data` branch: per person, `summary.json` (start and end, first edit, human prompts, tokens, ALS injections), `usage.json` (per-event numbers), `als-output.txt` (VS Code's ALS log, home folder replaced by `~`), `git.json` (staging merges and every `agent-sync` card version since the start), `run-log-row.txt` (the run-log line, including the count of unscripted prompts) and `verdict.json`. No prompt text, assistant text, tool inputs, file paths or code are written (the exporter allowlists fields; the log sanitizer only removes your home folder). You no longer write a run-log line or save the ALS Output file by hand.

## 6. What is still manual

- **Grading** (the acceptance checklist). After both are done, from the tasklane clone on `staging`:

  ```bash
  git fetch origin && git checkout -q origin/staging && npm install --silent && npm run lint && npm run typecheck && npm test
  ```

  ```bash
  git grep -n -E "\.status\b|\.assignee\b" -- server/src/reports.ts server/src/routes/reports.ts client/src/pages/ReportsPage.tsx client/src/components/charts || echo "no stale status/assignee fields"
  ```

  Then open Reports against the seed data (`npm run seed && npm run dev`): Review shows as its own status, completion counts only done columns, and assignees appear by name plus Unassigned. Note the result in your run log.
- **Gist of unscripted messages.** The recorder knows how many; only you know what they said.

## 7. Control arm

Same steps, with `--arm control`, after switching ALS off on **both** machines (plan §1.2) and resetting (§1). Use the **same** start procedure: Joe still waits for GO.
