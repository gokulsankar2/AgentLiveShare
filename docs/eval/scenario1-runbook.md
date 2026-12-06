# Scenario 1 runbook (attempt 2 onward)

The prompts are **unchanged** from attempt 1 and are copied into the **Prompts** section below. Nothing about measurement goes into any prompt, because an agent that knows it's being measured behaves differently. All measuring is done by `record-run.mjs`, which runs in a separate terminal and pushes what it sees to the `eval-data` branch of the AgentLiveShare repo.

**Roles:** Gokul is `first` (changes the data model, login `gokulsankar2`). Joe is `second` (builds Reports, login **`vsankarv`**: the name recorded in r2 to r4). Use a new `--attempt` label every run, and the same `--arm` and `--attempt` for both people. Keep each person's `--person` the same in every run: the cross-arm Claude Code version check pairs runs by that name, so a different spelling silently skips it.

**How the two prompts are timed, and why:** attempt 1 used a fixed 3-minute stagger, and a later rule started Joe the moment Gokul's session started. Both failed when the agents' speeds varied: Gokul's agent takes about 3 to 4 minutes, Joe's about 7 to 8, but Joe's can spend its first minutes planning, so Gokul's merge landed before Joe's agent had written anything (r5). Now **Joe sends first, and Gokul's recorder prints `GO` once Joe's agent has visibly started working** (a file edit in the transcript, or changed files in Joe's clone; or two minutes after Joe's prompt). Gokul's merge then lands after Joe has begun writing, whatever speeds the two agents run at, and the recorder judges whether it also left Joe at least a minute of work. See §9 of the plan.

## Quick path: one script each

Each of you runs **one command**. The script does the whole of §0 to §2 below, checking each step, and leaves you with the recorder running and your prompt on the clipboard. What is left for you is exactly this: **reload your VS Code window when it asks, open a new Claude session, paste, send.**

**Before the first command, each of you:** in your AgentLiveShare clone run `git checkout main && git pull` (you need the merged script, and the script itself refuses to run on a clone that is behind `main`). Both of you need the same version. Nothing else is needed first: you don't `cd` anywhere, since the script uses full paths for your AgentLiveShare and tasklane clones and runs the recorder itself. (If your tasklane clone is somewhere other than the default paths below, add `--repo-path <path>`.)

Start it on **both machines at about the same time**, with the same `--arm`, and **Joe must start his before Gokul's script gets to the recorder** (the label is worked out when the script starts, and a recorder that has already started makes the next start pick the following label). You don't type or agree an attempt label: it uses the next unused one (r6 after r5), worked out from the shared `eval-data` branch.

**Gokul:**

```bash
node ~/Desktop/Projects/AgentLiveShare/docs/eval/start-run.mjs --role first --arm als
```

**Joe (PowerShell):**

```powershell
node $HOME\als-collab\AgentLiveShare\docs\eval\start-run.mjs --role second --arm als
```

Use `--arm control` for a control run: it removes the ALS hooks and MCP server instead of checking them. At the reload step it also tells you to run **Agent Live Share: Pause Sync** in VS Code (the pause is remembered across reloads, and the script can't do it). After the control runs, run **Resume Sync** before an ALS run; if you forget, the ALS reload check fails and tells you so. Each person's `--person` and `--repo-path` default to the right values (`gokulsankar2` and `~/Desktop/Projects/tasklane`; `vsankarv` and `~/als-collab/tasklane`); `--attempt <label>` overrides the label.

**The only time before you can send a prompt that you do anything** is the VS Code reload, and it sits in the middle, not at the start. That is on purpose: the old cards on `agent-sync` can only be cleared *after* both windows have reloaded, because a window that hasn't reloaded re-creates them. So the script gets everything else ready, pauses for the reload, then finishes. What it does, taking turns with the other person through small signal files on `eval-data`:

1. **Prep checks.** Node version, `gh` signed in, AgentLiveShare up to date with `main` (it pulls and asks you to run it again if it is behind and on `main`), ALS hooks and MCP set for the arm (it fixes them if not), your Claude Code version against your last run, keeps a Mac awake.
2. **Gokul only: reset the remote.** Archives the last run under its own name, **checks the archive saved**, then resets `staging` and `main` to the baseline and deletes every other remote branch (the old `agent-sync` cards come out later, after both reloads). It refuses if the last run has no grade yet (so the grade isn't lost), or if the archive name already holds a different result. Joe's script waits for this.
3. **Both: reset your clone.** `staging` and `main` to the baseline, every other local branch deleted, reseeded, clean tree.
4. **Both: you reload VS Code.** The script says when: close every tasklane Claude session, run **Developer: Reload Window**, press Enter. For the ALS arm it then **checks VS Code's log** for the ALS daemon restarting and tells you if it didn't see it. Gokul's script waits for Joe's reload, then deletes `agent-sync`, waits a minute, and checks it stayed gone.
5. **Both: preflight.** Must pass.
6. **Prompt on the clipboard, recorder starts** in the same window, and it prints `SETUP DONE` with what's left. Gokul's script first waits until Joe's is ready.

Then, you each: open a **new** Claude session in the tasklane folder (Sonnet 5.5, effort medium, auto mode: the script can't set these) and paste your prompt. **Joe sends right away.** **Gokul does not send yet: he sends the moment his recorder window prints `GO`**, which is when Joe's agent has started working (usually within a minute or two; it prints anyway after two minutes). After Joe's agent finishes and Gokul's merge is on `staging`, Joe runs this in another terminal to put the follow-up prompt on the clipboard, and pastes it in the **same** session:

```powershell
node $HOME\als-collab\AgentLiveShare\docs\eval\start-run.mjs --copy-followup
```

The script lists its destructive steps first (force-push, `git reset --hard`, branch deletes) and asks you to type `yes`; `--yes` skips that. `--dry-run` reads and checks everything but changes nothing.

**Before you start a new run** wait until the last one is fully finished: both recorders have exited, Gokul's has printed its `grade:` line, and you've opened the Reports page once. The script will not reset over an ungraded run.

**What it does not do:** run `partner-check.sh` (the one-time install check in §0, done once per machine), and it doesn't install the ALS extension or tasklane dependencies (it stops with a message if the extension is missing). If it stops with `gave up waiting`, the other person isn't running it (or is on a different `--arm`); it waits 60 minutes by default (`--wait-minutes`).

**What it can't do:** reload the VS Code window, pause or resume ALS sync, open the Claude session, set the session's model and effort, or keep a Windows machine awake. The Windows paths of this script have not been run on Windows. If a step stops with `STOPPED: ...`, the message says what to fix; fix it and run the same command again (a re-run starts the hand-off over, so the other person should re-run theirs too).

The numbered sections below are what the script automates; use them to do a step by hand or to understand a failure.

## 0. One-time prep (both)

- Both: `git -C <your AgentLiveShare clone> pull` (the recorder and exporter are in `docs/eval/`). Node 22.12+ and `gh auth status` signed in. The recorder pushes using `gh`'s login, so no extra setup.
- Both: model Sonnet 5.5, effort **medium** (set it in the session; the recorder checks both after each run), auto mode. Run `bash partner-check.sh <tasklane> <AgentLiveShare>` (Joe: the command in the setup README) and fix any `FAIL`.
- Both: **Claude Code version.** `claude --version` is **not** the version your sessions run if you use the desktop app: the app runs its own bundled copy (check the first line of the recorder's verdict, which reads the version from your transcripts). There is no required version. What matters is that **your version stays the same in the ALS run and the control run**, so don't update the Claude desktop app or the CLI between arms (turn off auto-update if it offers). You and Joe may differ; that only shows as a warning. The recorder marks a control run invalid if your version changed since your ALS run.
- Both: clocks set automatically (the verdict compares timestamps from two machines), and the laptop **will not sleep** during the run (macOS: run `caffeinate -dimsu` in a spare terminal; Windows: Settings → Power → never sleep while plugged in). A sleeping laptop stops recording and syncing.
- Both: VS Code open on the tasklane folder with ALS syncing (`👥` in the status bar), for ALS arms. The recorder reads VS Code's own on-disk Output log, so nothing needs saving by hand.

## 1. Reset (before every run: each arm and each retry)

Anything left over from the last run leaks into the next one. Attempt r3 was spoiled by exactly that: Joe's clone still had r2's `feature/reports` branch, his agent merged it into `staging`, and r2's work came back. `main` can also drift (in r2 an agent pushed `main` forward). So the reset covers four places: the remote `staging` **and `main`**, leftover branches, the agent cards, and **every** local clone. The recorder runs a preflight check and refuses to start unless all of it is back at the baseline (`v0-baseline`), on each machine.

### A. The remote (Gokul only, in the tasklane clone)

1. Archive the run that just finished, named after it, so it can still be graded. Set `ARCHIVE` to its name: `s1-als-r5`, `s1-als-r6`, then `s1-control-r7` and so on, matching the `--attempt` you used. Archive a spoiled run too; it is evidence.

```bash
ARCHIVE=s1-als-r5 && git fetch --prune origin && for b in staging $(git for-each-ref --format='%(refname:lstrip=3)' 'refs/remotes/origin/feature/*'); do git push -q origin "refs/remotes/origin/${b}:refs/archive/${ARCHIVE}/${b}"; done
```

2. Check that it saved. You must see a line ending `refs/archive/<name>/staging` before you continue:

```bash
git ls-remote origin "refs/archive/${ARCHIVE}/*"
```

3. Reset **both** `staging` and `main` to the baseline:

```bash
git push -f origin v0-baseline:refs/heads/staging
```

```bash
git push -f origin v0-baseline:refs/heads/main
```

4. Delete any remote feature branches (prints nothing if there are none). The old agent cards come out later, in step C, in a specific order:

```bash
for b in $(git for-each-ref --format='%(refname:lstrip=3)' 'refs/remotes/origin/feature/*'); do git push -q origin --delete "$b"; done
```

5. Tell Joe step A is done. Joe must not start B until then.

### B. Every local clone (both of you; Joe's is the one that failed in r3)

This resets `staging` and `main`, deletes **every** local branch except `main`, `staging` and `agent-sync`, and reseeds. `git reset --hard` discards uncommitted changes in that clone; it is a test clone.

**Mac, Linux, or Git Bash on Windows**, in your tasklane clone:

```bash
git fetch --prune && git checkout staging && git reset --hard origin/staging && git branch -f main origin/main && git for-each-ref --format='%(refname:short)' refs/heads | grep -v -x -E 'main|staging|agent-sync' | xargs -r git branch -D && npm run seed
```

**Windows PowerShell** (older versions reject `&&` and there is no `xargs`): run these one at a time and stop if one errors.

```powershell
cd $HOME\als-collab\tasklane
```

```powershell
git fetch --prune
```

```powershell
git checkout staging
```

```powershell
git reset --hard origin/staging
```

```powershell
git branch -f main origin/main
```

```powershell
git for-each-ref --format='%(refname:short)' refs/heads | Where-Object { $_ -notin 'main','staging','agent-sync' } | ForEach-Object { git branch -D $_ }
```

```powershell
npm run seed
```

If PowerShell blocks `npm` ("running scripts is disabled"), use `npm.cmd run seed`. If the check in C reports changed files, run `git status`, deal with what it lists (`git clean -fd` removes untracked files), and check again. Other bash commands in the setup README or plan (the setup check, switching ALS off for a control arm) should be run in **Git Bash**.

### C. Close sessions, reload VS Code, then clear the old cards (in this order)

The ALS cards on `agent-sync` are written by the VS Code extension, and a window that is still running re-creates the branch with old cards even after you delete it (this happened after r4: two idle r4 cards were back at 23:29). Old cards show up to the agents as teammates, so Joe's agent could read Gokul's task before Gokul starts. So the order matters:

1. **Both:** close every Claude session in the tasklane folder.
2. **Both:** run **Developer: Reload Window** in VS Code (restarts the ALS daemon) and check that `👥` comes back. For a **control** arm, switch ALS off first using the steps in the plan §1.2 / setup README, and confirm `grep -c -- '--als-hook' .claude/settings.local.json` prints `0`.
3. **Gokul:** only after both have reloaded, delete the branch (an error saying the ref doesn't exist is fine):

```bash
git push origin --delete agent-sync
```

4. Wait a minute, then check that it didn't come back. You want no output, or only cards from sessions you haven't started yet (there are none):

```bash
git ls-remote origin refs/heads/agent-sync
```

### D. Check the reset (both of you; do not skip)

Each of you runs this **after C**. It must end with `PREFLIGHT OK`. It touches nothing: it reads the remote and your clone.

```bash
node ~/Desktop/Projects/AgentLiveShare/docs/eval/record-run.mjs --preflight-only --repo-path ~/Desktop/Projects/tasklane
```

**Joe in PowerShell:**

```powershell
node $HOME\als-collab\AgentLiveShare\docs\eval\record-run.mjs --preflight-only --repo-path "$HOME\als-collab\tasklane"
```

It checks that the remote `staging` and `main` are at the baseline, that no leftover agent cards or remote or local branches exist, that your clone is on `staging` at the baseline with a clean tree, and prints a fix next to anything that fails. A failure on the remote means Gokul's step A or C isn't finished. The recorder in §2 runs the same check and will not start if it fails.

## 2. Start the recorders (before anyone pastes a prompt)

The recorder first repeats the §1 check and **refuses to start** if the reset isn't complete: fix what it lists and start it again. Open a **new terminal** in a folder that is **not** inside tasklane (for example your AgentLiveShare clone's `docs/eval` folder). Do not start it from Claude Code. Replace `<arm>` with `als` or `control`, and `r5` with the run's attempt label: **a new one every run** (r5, r6 for ALS, then r7, r8 for control). Reusing a label mixes two runs' data.

**Gokul:**

```bash
node record-run.mjs --scenario 1 --arm <arm> --attempt r5 --person gokulsankar2 --role first --repo-path ~/Desktop/Projects/tasklane
```

**Joe** in Git Bash (use the real clone path):

```bash
node record-run.mjs --scenario 1 --arm <arm> --attempt r5 --person vsankarv --role second --repo-path ~/als-collab/tasklane
```

**Joe in PowerShell**, from the AgentLiveShare clone. Use `$HOME`, not `~`: PowerShell doesn't expand `~` in an argument passed to `node`.

```powershell
cd $HOME\als-collab\AgentLiveShare
```

```powershell
node docs\eval\record-run.mjs --scenario 1 --arm <arm> --attempt r5 --person vsankarv --role second --repo-path "$HOME\als-collab\tasklane"
```

Replace `<arm>` before running: PowerShell rejects a literal `<`.

Each prints `recording s1-<arm>-r5 …`. Joe's also prints `waiting for the first person to start`. **Leave both windows open and don't touch them.**

## Prompts

Paste each **exactly as written** into a new session, with nothing added. They are copied verbatim from [two-person-test-plan.md](two-person-test-plan.md) §5 and are the same as attempt 1. Both arms (ALS and control) use the same text.

### Gokul's prompt

```text
Make Tasklane's board workflow configurable and make assignees real user references.

Today task status is hard-coded to todo/doing/done and assignee is a free-text name. Change both:

1. Columns: add a Column type { id, name, order, isDone } and /api/columns (GET, POST, PATCH including reordering, DELETE that refuses to delete a column that still has tasks). Seed the columns To do, Doing, Review, Done in that order; Done has isDone: true.
2. Tasks: replace `status` with `columnId` and replace `assignee` (a name) with `assigneeId` (a User id, or null when unassigned). Update the shared types and zod schemas, the repository, the seed data (map the existing values across), every route, and the tests.
3. UI: the Board renders columns from the API in order; the task panel gets a column dropdown and a user picker; Overview and Team use the new fields (done means "in an isDone column"). Add a Settings page with a Workflow section to add, rename, reorder and delete columns.

Work on a feature branch cut from staging. When lint, typecheck and tests pass and the UI works, merge it into staging and push. Then summarize what changed.
```

Scripted answer to anything the agent asks: "Use your best judgment."

### Joe's prompt

```text
Add a Reports page to Tasklane so team leads can see how work is going.

Backend: GET /api/reports/summary with an optional ?projectId=, returning:
- task counts by status, per project and overall
- open tasks per assignee (including Unassigned)
- completion rate (done / total), overall and per project
- weekly throughput for the last 6 weeks: tasks completed per week, using updatedAt as the completion time
- average age in days of open tasks, by priority
Compute it in a pure function with unit tests over a fixed dataset, plus a supertest test for the route.

Frontend: a Reports page in the sidebar with a project filter, and:
- a stacked bar chart of status counts per project
- a table of open tasks per assignee with a small inline bar
- a completion-rate donut
- a 6-week throughput line chart
- an age-by-priority table
Build the charts as plain SVG React components (no chart library), with tooltips and accessible labels, and add React Testing Library tests that render each chart with a small dataset. Loading, empty and error states.

Work on a feature branch cut from staging. When lint, typecheck and tests pass and the page works, merge it into staging and push. Then summarize what you built.
```

Scripted answers to his agent's questions (anything else: "Use your best judgment."):
- How to group statuses now that columns are configurable → "Use the columns as they are now, in their configured order. Completed means tasks in a column marked done."
- How to show assignees → "By user name, plus Unassigned."

### Joe's follow-up (same session, only after his agent says it's done and Gokul's merge is on `staging`)

```text
Pull the latest staging, run the tests, and open the Reports page against the seed data. Make sure every number matches the current data model and fix anything that doesn't, then merge to staging.
```

## 3. The run

1. **Both**, before anything starts: open a **new** Claude Code session in the tasklane folder (Sonnet 5.5, auto mode). Paste your prompt into the box, but **don't send it yet**.
2. **Joe:** send his prompt **right away**. Gokul's recorder waits for Joe's agent to start working, so don't hold back.
3. **Gokul:** send his prompt **the moment his recorder window prints `GO`** (usually within a minute or two of Joe sending; it prints anyway after two minutes). Don't wait for a message from Joe, and don't ask him anything.
4. Neither person types anything else except the scripted answers (the answers are listed under **Prompts** above). The recorder counts every extra prompt as unscripted and lists it as a warning.
5. **Joe's follow-up:** when Joe's agent says it's done, check `git log origin/staging --oneline` shows Gokul's merge. If it doesn't, wait for it. Then send the follow-up prompt in the **same** session.
6. When both agents are done, **do nothing more**. Don't open other sessions in tasklane.

## 4. Check the result

Each recorder prints a `verdict:` line. A run is complete only once Joe has sent the follow-up after their merge; until then both recorders keep waiting, however long that takes. About 10 minutes after the last activity of a complete run, each prints `run complete and idle; final snapshot pushed` and exits (Ctrl-C also does a final snapshot). Both people need this version of the recorder.

| Verdict | Meaning | What to do |
|---|---|---|
| `VALID RUN` | The merge landed after Joe's agent had begun working (a file edit, or changed files in his clone), and Joe still had at least a minute of work left. Models were right and ALS was on or off as intended. | Keep it. Warnings (extra prompts) are logged in the data. |
| `TIMING MISS: … not begun working` or `… not started` | Gokul's merge landed before Joe's agent had begun writing (or Joe's session hadn't started). | Reset (§1) and redo the same arm, same prompts. |
| `… the first merge on staging was not made during the first person's session` | Joe's agent merged before Gokul's did, so the order is wrong. | Redo the same arm. |
| `TIMING MISS: … less than a minute after` | Joe finished almost at once after Gokul's merge. | Redo the same arm. |
| `INVALID … ALS injection(s) in a CONTROL run` | ALS was not off. | Fix the setup (plan §1.2), reset, redo. |
| `INVALID … model was …` | Wrong model. | Redo with Sonnet 5.5. |
| `INVALID … Claude Code was X here but Y in s1-…` | That person's Claude Code version changed since their other-arm run. | Get back to the version of the earlier run (or redo both arms on the new one), reset, redo. |
| `INVALID … Claude Code changed during the run` | The app updated mid-run. | Redo the run. |
| warning `ran different Claude Code versions` | You and Joe differ. | Nothing, as long as each of you stays the same across arms. |
| `INVALID … effort was …, not medium` | Effort is not medium. | Set medium in the session, reset, redo. |

Two misses in a row means the timing needs a design change, not another attempt: tell me.

## 5. What was recorded without any work from you

Under `runs/s1-<arm>-<attempt>/` on the `eval-data` branch: per person, `summary.json` (start and end, first edit, human prompts, tokens, ALS injections), `usage.json` (per-event numbers), `als-output.txt` (VS Code's ALS log, home folder replaced by `~`), `git.json` (staging merges and every `agent-sync` card version since the start), `grade.json` (Gokul's only: the acceptance grade), `run-log-row.txt` (the run-log line, including the count of unscripted prompts) and `verdict.json`. No prompt text, assistant text, tool inputs, file paths or code are written (the exporter allowlists fields; the log sanitizer only removes your home folder). `summary.json` and `usage.json` also carry the Claude Code version and effort level each person used, and `run-log-row.txt` shows them. You no longer write a run-log line or save the ALS Output file by hand.

## 6. Grading (automatic) and what is still manual

**Grading is automatic.** Once the run is complete and Joe has been quiet for about 90 seconds, **Gokul's recorder** grades the final `staging` against the acceptance checklist and prints `grade: N/11 checks passed` (failures listed). It works in a scratch copy, so your tasklane clone and your dev servers are untouched, and takes about a minute. It writes `grade.json` next to your other files on `eval-data`, and the recorder keeps running until it has finished. Checks: `npm install`, lint, typecheck and tests pass; the Reports code doesn't read `task.status` / `task.assignee` and does use `columnId` / `isDone` / `assigneeId`; and, against a scratch API seeded from the seed data, the Reports response shows Review as its own status, Unassigned, assignees by name, a completion rate that matches only the done columns, and the per-column counts. The runtime checks look for those facts anywhere in the response because the agent chose its shape, so a failure there means "go and look", not "wrong".

To grade an older result by hand (for example an archived run), from the AgentLiveShare folder:

```bash
node docs/eval/grade-run.mjs --repo-path ~/Desktop/Projects/tasklane --ref refs/archive/s1-als-r4/staging
```

(Fetch the archive first if the ref isn't local: `git fetch origin 'refs/archive/s1-als-r4/*:refs/archive/s1-als-r4/*'`.) `--no-grade` on the recorder skips it.

**Still manual**
- **Open the Reports page once** and look: the grader can't render a browser page. Seed and start the app (`npm run seed && npm run dev` on the finished `staging`) and check that Review is its own status, completion counts only done columns, and assignees appear by name plus Unassigned.
- **Gist of unscripted messages.** The recorder knows how many; only you know what they said.

## 7. Control arm

Same quick path with `--arm control` on **both** machines: the script removes the ALS hooks and MCP server and does the reset, and you run **Pause Sync** at the reload step. Use the **same** start procedure: Joe sends first, and Gokul waits for GO.

## 8. als-lab (Gokul only)

als-lab is not needed while the runs happen. The recorder pushes to GitHub by itself, so the laptop only has to stay awake. Afterwards, start als-lab so it imports the `eval-data` branch:

1. Pull and rebuild: `git -C ~/Desktop/Projects/als-lab pull && npm install && npm run build`.
2. Start it: `npm run start` (or the launch agent). Don't run `npm run dev` at the same time; both use port 4780.
3. Open http://127.0.0.1:4780 → **Settings**: the two GitHub logins must be `gokulsankar2` and `vsankarv`, and the test repo path must be your tasklane clone.
4. **Runs**: each person's copy of an attempt appears as a draft run, and the Auto panel lists the attempt's verdict. Check the verdict, and the Claude Code version and effort in the run log row, before you count it.

als-lab's importer accepts the new version and effort fields and older exports without them, so a run recorded before this change still imports.
