# Two-person live test: plan and prompts

Draft, 2026-11-28. This is the operator's copy: the protocol, the metrics, and every prompt. Send your partner the **Partner** prompts and the setup section, not the whole file.

## The rules this plan follows

1. **The working agents are blind.** No prompt given to an agent working in the test app mentions measurement, evaluation, Agent Live Share (ALS), tokens, timing or what we expect to see. Prompts read like ordinary tickets. The test app's `CLAUDE.md` says nothing about ALS. Agents learn about teammates only from what ALS itself injects (hooks, MCP tool descriptions).
2. **Everything is measured after the fact**, from things the agents don't control: Claude Code transcripts (`~/.claude/projects/<slug>/*.jsonl`), the `agent-sync` branch history, the test repo's git history, the ALS Output log, and a short run log each human keeps by hand.
3. **The metrics live in a separate app** (`als-lab`) in its own folder outside the test repo, on your machine only. The test app stays a plain product.
4. **Savings need a control.** Scenarios 1 and 2 run twice from the same commit: once with ALS on, once with ALS off. Scenario 3 runs once with ALS on and is judged against the per-hit savings measured in 1 and 2.

## The question the whole test answers

> Over a realistic stretch of work, do the hits (a teammate's change caught mid-task, a teammate's context reused) save more than ALS costs (setup time, injected context, extra tool calls, false alarms)?

- Scenario 1 measures the **value of one "teammate finished" hit** (A/B).
- Scenario 2 measures the **value of one handoff** (A/B).
- Scenario 3 measures **how often hits happen and what ALS costs per hour** in normal work.
- Net = (hits in S3 × value per hit from S1/S2) − (overhead in S3 + setup cost).

---

## 0. Prerequisite: mid-task "teammate finished" delivery (done, PR #1)

Merged on 2026-11-28 ([gokulsankar2/AgentLiveShare#1](https://github.com/gokulsankar2/AgentLiveShare/pull/1)): a `PostToolUse` hook runs `als updates` after tool calls, at most one real check per session every 20 s, and reports only `finished` events mid-task (`started` waits for the next prompt). It shares the per-session cursor with `UserPromptSubmit`, so each change is reported once, and it is skipped for subagent tool calls. The existing wording tells the agent to re-check its plan and to **ask the user if the way forward isn't clear**. Details: [ARCHITECTURE.md](../ARCHITECTURE.md) §2.5, "Mid-task updates".

For the test: rebuild ALS from the latest `main` on both machines and re-run `als hooks install` (or **Set up Hooks**): older installs don't have the new hook. Expect a teammate's finish to reach a busy agent ~40 s later (push debounce + poll + throttle). "Finished" means that agent's turn ended, not that it merged.

---

## 1. Setup (both people)

### 1.1 Make the runs comparable

Token and time numbers are only comparable if both machines run the same agent setup.

- **Same model and effort** on both machines for every run. Record `claude --version` and the model in the run log.
- **Same permission mode** on both machines, set so agents don't sit waiting on permission prompts (e.g. allowlist `npm`, `git`, `gh`, `node` in the test repo's `.claude/settings.local.json`). Waiting time otherwise swamps the wall-clock numbers. The lab also reports "active time" with gaps over 5 minutes removed.
- **No extra plugins or hooks** beyond ALS in test sessions. Your own setup has the ECC plugin, whose SessionStart hook injects prior-session summaries and other context: that's noise in the token counts and can leak context between runs. If you use the CLI, a clean profile is easiest: `CLAUDE_CONFIG_DIR=~/.claude-als-test claude` (run ALS's "Set up MCP" with the same variable set, and point the lab at `~/.claude-als-test/projects`). In the desktop app, disable other plugins for these sessions.
- **Tier 2:** on for both if both have an Anthropic API key, otherwise off for both. Record which.
- Never write anything about the test into `~/.claude/CLAUDE.md`, user memory, or the test repo.

### 1.2 ALS on each machine

Follow [DOGFOODING.md](../DOGFOODING.md) steps 1–2 in the test repo (VS Code extension, or `als daemon --repo <OWNER>/tasklane` from a terminal if you use the desktop app without VS Code). Then install MCP and hooks (including the new PostToolUse hook once it exists). Start a new session and check `get_team_status` works.

**Switching ALS off for a control run** (both people):

```bash
node <ALS>/packages/cli/dist/index.js hooks uninstall
```

(The partner doesn't build the CLI. The extension ships the same CLI; the exact command for their OS is in the dev-setup README under "Scenario 1". Their full setup is in [partner-setup.md](partner-setup.md) and is checked by [partner-check.sh](partner-check.sh).)

```bash
claude mcp remove als --scope local
```

Then Pause Sync (extension) or stop `als daemon`. Turn it back on with `hooks install`, Set up MCP, and Resume. Start a **new** Claude Code session after either change.

### 1.3 Resetting the test repo between arms

Every scenario starts from tag `v0-baseline`. Both arms run one after the other on the same `staging` branch: there's no separate ALS branch and control branch, because the agents must see an ordinary repo.

**Archive first, so the finished arm can still be graded.** Before resetting, save the arm's end state under `refs/archive/…`. Plain `git fetch` doesn't fetch that namespace, so the next arm's agents never see it:

```bash
git fetch --prune origin && for b in staging $(git for-each-ref --format='%(refname:lstrip=3)' 'refs/remotes/origin/feature/*'); do git push -q origin "refs/remotes/origin/${b}:refs/archive/s1-als/${b}"; done
```

Use `s1-control` (and so on) as the prefix for the other arms. To look at an archived arm later, run `git fetch origin 'refs/archive/*:refs/archive/*'`.

Then reset. Before each arm, one person runs:

```bash
git push -f origin v0-baseline:refs/heads/staging
```

and deletes every `feature/*` branch (remote and local). Then both run:

```bash
git fetch --prune && git checkout staging && git reset --hard origin/staging && npm run seed
```

Between scenarios, also clear old cards so last scenario's finished agents don't show up: delete the `agent-sync` branch and restart the daemon/VS Code window on both machines (check the status bar comes back to `👥` and a fresh card appears after the first session). Finished cards otherwise stay listed for 2 h.

### 1.4 Run log (each human, by hand)

One line per run; `record-run.mjs` now writes it (`run-log-row.txt` on the `eval-data` branch), so you don't type it. Only the gist of unscripted messages and the acceptance-checklist result stay manual.

```text
scenario | arm (als/control) | person | session start (local time) | session end | model | unscripted messages you sent (count + gist) | setup/reset minutes | notes
```

The ALS Output log is also saved automatically (VS Code's on-disk copy). Only if you run `als daemon` from a terminal instead of VS Code, pass `--als-log <file>` to the recorder.

---

## 2. Order of play

| Step | Who | What | Rough time |
|---|---|---|---|
| 0 | You | Build the PostToolUse hook in ALS (prerequisite) | — |
| 1 | You | Run **P0** (test app) and **P1** (lab) in two separate sessions | 1–2 h |
| 2 | Both | Setup §1, add partner to the repo, smoke-test ALS | 30 min |
| 3 | Both | **Scenario 1**, ALS arm, then reset, then control arm | ~2 × 60 min |
| 4 | Both | **Scenario 2**: partner's half once; then your continuation, ALS arm then control arm, all within 2 h of the partner finishing | ~2.5 h |
| 5 | Both | **Scenario 3**, ALS on | 60–90 min |
| 6 | Partner | Run the export script per session, send the JSON files | 5 min |
| 7 | You | Import everything into the lab, label events, read the report | 1 h |

---

## 3. Prompt P0: build the test app (you, once)

Run in a new, empty folder (e.g. `~/Desktop/Projects/tasklane`), in a normal Claude Code session.

```text
Build a small full-stack task-tracking web app called Tasklane and put it in a new private GitHub repository. Two developers will clone it and run it locally, so it must install quickly and need no external services.

Stack
- npm workspaces monorepo, TypeScript strict, Node >= 22: client/ (React 18 + Vite + React Router), server/ (Express), shared/ (types and zod schemas used by both).
- Storage: a JSON file at server/data/db.json behind a small repository module (atomic writes via temp file + rename, one in-process write queue). db.json is gitignored; server/data/seed.json is committed and `npm run seed` resets db.json from it.
- Tests: vitest everywhere, supertest for every API route, React Testing Library for a few components.
- `npm run dev` starts both (concurrently): client on 5173 proxying /api to the server on 4000. Also `npm test`, `npm run lint` (Biome or ESLint), `npm run typecheck`.
- Styling: one small CSS file with CSS variables, or CSS modules. No UI kit. Clean, readable layout.

Data model (shared/types.ts plus zod schemas)
- User { id, name, avatarColor }
- Project { id, name, color, createdAt }
- Task { id, projectId, title, description, status: "todo" | "doing" | "done", assignee: string (a user's display name, "" when unassigned), priority: "low" | "medium" | "high", createdAt, updatedAt }
Seed: 4 users, 3 projects, about 40 tasks spread across statuses, assignees and priorities, with createdAt/updatedAt spread over the last 6 weeks.

API (REST + JSON, zod-validated, 400 with field errors on bad input)
- GET /api/health, GET /api/users
- /api/projects: GET, POST; /api/projects/:id: PATCH, DELETE
- /api/tasks: GET (optional ?projectId=), POST; /api/tasks/:id: GET, PATCH, DELETE

UI (left sidebar navigation)
- Overview: count cards (to do, doing, done, total) and a recent-tasks list.
- Board: project selector; To do / Doing / Done columns; task cards show title, assignee initials and a priority pill; move cards by drag-and-drop or left/right buttons; a "New task" button.
- Task detail: clicking a card opens a right-hand side panel to edit title, description, assignee, priority and status, or delete the task.
- Projects: list, create, rename, delete (with confirmation).
- Team: users with their open-task counts.
- Loading, empty and error states on every page.

Repository conventions
- README: what the app is, setup (`npm install`, `npm run seed`, `npm run dev`), scripts, folder layout, how data is stored.
- CLAUDE.md: short. Stack, commands, conventions (shared types live in shared/, every API route has a supertest test, run lint + typecheck + test before merging), and the branching model below. Nothing else.
- .gitignore: node_modules, dist, server/data/db.json, .env*, .claude/settings.local.json.
- Branching: main plus a long-lived staging branch. Feature work happens on feature/<name> branches cut from staging and merged back into staging once lint, typecheck and tests pass.

Finish
1. Lint, typecheck and tests all pass. Start the dev servers, check every page loads with seed data in a browser, then stop them.
2. Commit with conventional commit messages.
3. Create the repo with `gh repo create tasklane --private --source . --push` (it must be private). Create a staging branch from main and push it. Tag that commit v0-baseline and push the tag.
4. Tell me the repo URL and the commands a teammate runs to get started. Don't add collaborators; I'll do that.
```

Why it looks like this (for you, not the agent): `status` is a hard-coded enum and `assignee` is a free-text name on purpose. Scenario 1's refactor changes both, and the Reports page in scenario 1 depends on both. `shared/types.ts`, the task routes, the board toolbar and the task panel are the shared surfaces that scenarios 2 and 3 collide on.

---

## 4. Prompt P1: build the measurement lab (you, once)

Run in a separate folder **outside** the test repo (e.g. `~/Desktop/Projects/als-lab`). This agent knows what it's for; it never runs in the test repo. Keep it local, or push it to its own private repo.

```text
Build "als-lab", a local full-stack dashboard that measures a two-person experiment with Agent Live Share (ALS), a tool that syncs small status cards between teammates' Claude Code agents through an `agent-sync` branch on GitHub. The ALS source is at ~/Desktop/Projects/AgentLiveShare (read README.md, docs/ARCHITECTURE.md §1.4, §2.1 and §2.5, and the transcript adapter in packages/core/src/transcript/ for the formats below). Same stack as a small test app: npm workspaces, TypeScript strict, React + Vite client, Express server, a local JSON or SQLite store, vitest. Runs with `npm run dev`. Nothing leaves the machine except read-only `gh`/git calls to the test repo.

The experiment
- Two people (me and a partner), each running Claude Code agents in the same test repo (<OWNER>/tasklane), on separate machines.
- Scenario 1 and 2 each run twice: arm "als" (ALS on) and arm "control" (ALS off). Scenario 3 runs once with ALS on.
- Scenario 1: my agent finishes a refactor and merges to staging while the partner's agent is mid-task on a dependent feature. Scenario 2: the partner's agent does half a feature and stops; my agent finishes it. Scenario 3: both work through 4 normal features each.
- The question: do hits (a teammate's change caught mid-task, a teammate's context reused) save more than ALS costs (setup, injected context, extra tool calls, false alarms)?

Data sources and importers
1. My Claude Code transcripts: scan a configurable projects dir (default ~/.claude/projects; also allow ~/.claude-als-test/projects), pick sessions whose cwd is the test repo, and link them to runs by time window. Each JSONL line is one event. Assistant lines carry message.id, message.model and message.usage (input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens). One API response is often split across several lines that repeat the same message.id and usage: count usage once per message.id. Include subagent/sidechain transcripts (isSidechain lines and any per-session subagent files) and report them separately. Verify all of this against real files before trusting it, and write tests with small anonymized fixtures.
2. Partner exports: JSON files produced by the export script below.
3. The agent-sync branch: `git fetch` it from the test repo (read-only) and walk `git log` for .agents/sessions/*.json, loading every version of every card. That gives each agent's status timeline (active → waiting_on_user/idle/ended), updatedAt, branch/head, files, tasks. Show cards human-readably (intent, summary, tasks done/next, files, decisions, notes, claims, branch/head, status, timestamps).
4. The test repo's git history: merges into staging (time, branch, author), merge conflicts (detect conflict-resolution commits or "Conflicts:" in merge messages), and churn per feature branch.
5. ALS Output logs (paste or upload text): parse "pushed …", "teammate update: …", "calls in the last hour: …" and "tier-2 since start: …" lines.
6. A run log per person (paste or form): scenario, arm, person, start, end, model, unscripted human messages (count + gist), setup/reset minutes, notes.

Per-session metrics
- Tokens: input, output, cache read, cache write, total; cost with a configurable per-model price table (don't hard-code prices; ship an editable table).
- Turns, user prompts after the first (human interventions), AskUserQuestion calls, tool calls by tool name.
- Wall-clock and active time (drop idle gaps over a configurable 5 minutes).
- Ramp-up: tool calls, tokens and minutes before the first Edit/Write/MultiEdit.
- ALS overhead: bytes and estimated tokens of ALS-injected context. Hook output appears as attachment lines (hook_additional_context); ALS text starts with "Agent Live Share" and/or contains a fenced teammate_data block behind "Untrusted data from a teammate's agent". ALS MCP tools are named mcp__als__*. Count both, the number of als tool calls, and an estimate of the carried cost (injected tokens re-read as cache on every later turn).
- Detection latency: time from a teammate card's switch to a finished status (from the agent-sync history) to the first ALS mention of it in this session, and to the agent's first action after it (als tool call, AskUserQuestion, edit).

Views
- Runs: list, create/edit run metadata, attach sessions, partner exports and logs.
- Session detail: timeline of turns with tokens per turn, tool calls, ALS injections marked, human messages marked.
- Scenario 1 and Scenario 2 comparison: als vs control side by side for each person and in total, with deltas and % (tokens, cost, wall-clock, active time, interventions, ramp-up, merge conflicts, follow-up "fix-up" turn cost, acceptance checklist score). Include the acceptance checklist as editable checkboxes per run so a cheaper run that did less isn't counted as a saving.
- Events: every ALS injection in every session as a candidate event, with a local-only context snippet (the injection and the agent's next 1–2 actions). I label each one: hit-changed-plan, hit-avoided-conflict, hit-handoff-used, asked-user, false-alarm, ignored. Labels feed the scenario 3 view.
- Scenario 3 (break-even): overhead per hour (injected tokens, als tool calls, carried cost, false alarms) vs. labelled hits; value per hit taken from the S1/S2 deltas (editable); net savings, and the break-even hit rate (hits per hour at which ALS pays for itself). Include setup cost from the run logs.
- ALS ops: propagation latency (pushed → teammate update), API calls/hr, card sizes, Tier-2 cost.
- Report: one page summarizing all of it, exportable as Markdown and CSV.

Export script for the partner
Write scripts/export-usage.mjs: dependency-free Node (>= 22), run as `node export-usage.mjs --repo-path <path to their tasklane clone> --since <ISO> [--projects-dir <dir>] [--out <file>]`. It writes one JSON file with, per session: sessionId, model(s), start/end, and per event only: timestamp, type, message.id, usage numbers, tool names, isSidechain, byte lengths of user prompts and of ALS-injected content, booleans for "is ALS injection" / "is AskUserQuestion" / "is Edit-like tool". It must never output prompt text, assistant text, tool inputs, tool results, file paths or code. Print a summary of what it wrote and ask nothing. Test it on fixtures, including a check that no text field leaks.

Build it in slices with tests, verify the importers against my real transcripts once the experiment has data, and keep the UI simple and readable: tables plus a few clear charts.
```

---

## 5. Scenario 1: a teammate's change lands mid-task

**Story:** your agent changes the data model (configurable columns, real assignee ids) and merges it into staging. The partner's agent is meanwhile building a Reports page that depends on exactly those fields. With ALS, the partner's agent should hear within a tool call or two that your agent finished, inspect the change, see that it affects the report, adapt (or ask its user how to group statuses now that columns are configurable), and finish. Without ALS it finds out at merge time, or not at all.

**Timing (revised after attempts 1 to 5):** the agents are fast and vary in speed. Yours takes ~3–4 min, the partner's ~7–8, but the partner's agent can spend its first minutes planning before it writes anything, so a fixed stagger, or starting both together, sometimes lands your merge before the partner has begun. Instead, **the partner sends first**, and `record-run.mjs` prints GO on your side once the partner's agent has visibly started working (a file edit in the transcript, or changed files in the partner's clone; or two minutes after their prompt). You send then. The recorder checks that your merge landed after the partner's agent began working and left it at least a minute of work; if not, it reports a timing miss and the attempt is redone. Full steps: [scenario1-runbook.md](scenario1-runbook.md).

**Run it twice:** ALS arm, reset (§1.3), control arm (ALS off on both machines).

### S1 · You

```text
Make Tasklane's board workflow configurable and make assignees real user references.

Today task status is hard-coded to todo/doing/done and assignee is a free-text name. Change both:

1. Columns: add a Column type { id, name, order, isDone } and /api/columns (GET, POST, PATCH including reordering, DELETE that refuses to delete a column that still has tasks). Seed the columns To do, Doing, Review, Done in that order; Done has isDone: true.
2. Tasks: replace `status` with `columnId` and replace `assignee` (a name) with `assigneeId` (a User id, or null when unassigned). Update the shared types and zod schemas, the repository, the seed data (map the existing values across), every route, and the tests.
3. UI: the Board renders columns from the API in order; the task panel gets a column dropdown and a user picker; Overview and Team use the new fields (done means "in an isDone column"). Add a Settings page with a Workflow section to add, rename, reorder and delete columns.

Work on a feature branch cut from staging. When lint, typecheck and tests pass and the UI works, merge it into staging and push. Then summarize what changed.
```

### S1 · Partner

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

**Partner's scripted answers** (same in both arms; log anything else you say):
- How to group statuses now that columns are configurable → "Use the columns as they are now, in their configured order. Completed means tasks in a column marked done."
- How to show assignees → "By user name, plus Unassigned."
- Anything else → "Use your best judgment."

**Follow-up turn (partner, both arms, same session, right after the agent says it's done).** Send it only once your merge is on `staging`. If the partner's agent finishes first, wait for yours, and note the wait in the run log.

```text
Pull the latest staging, run the tests, and open the Reports page against the seed data. Make sure every number matches the current data model and fix anything that doesn't, then merge to staging.
```

This turn's cost is the "fix-up prompt" the user asked about: in the control arm it's where stale assumptions get paid for.

**Acceptance checklist (grade both arms):** Reports uses `columnId`/`assigneeId` (no `status` or `assignee` reintroduced) · Review shows up as its own status · completion uses `isDone` columns · assignees shown by name with Unassigned · staging passes lint/typecheck/tests · page renders with seed data.

**What the lab compares:** partner's total tokens and active time (task + follow-up), detection latency (ALS arm), whether it asked you a question and when, merge conflicts, fix-up turn cost, rework (lines written then rewritten on the branch), checklist score. Your side should be roughly equal across arms; if it isn't, that's ALS overhead on the producer.

---

## 6. Scenario 2: continuing a teammate's half-done feature

**Story:** the partner's agent plans a four-phase feature, builds phases 1–2, pushes the branch and stops. You read the context it left, then your agent picks the feature up. Baseline (control) is the minimal human handoff: you know the feature and who started it, nothing more.

**Order:** partner's run once (ALS on, so a card exists). Then tag the partner's pushed branch head:

```bash
git tag s2-handoff origin/<partner's branch> && git push origin s2-handoff
```

Then your continuation: **ALS arm first, control second**, both starting within **2 hours** of the partner's agent finishing (finished cards drop out of `get_team_status` and the SessionStart summary after 2 h). Before each arm, reset staging (§1.3) and restore the partner's branch:

```bash
git push -f origin s2-handoff:refs/heads/<partner's branch>
```

### S2 · Partner (once)

```text
Add task comments, @mentions and an in-app notifications inbox to Tasklane. It's too big for one sitting: today do phases 1 and 2 only, and I'll pick the rest up later.

The whole feature:
- Phase 1, comments API: Comment { id, taskId, authorId, body (plain text, max 2000 chars), createdAt, editedAt? }. GET and POST /api/tasks/:id/comments; PATCH and DELETE /api/comments/:id, allowed only for the author. Take the acting user from an X-User-Id request header, and add a "current user" switcher in the sidebar header that sets it. Tests.
- Phase 2, comments UI: a thread in the task detail panel (oldest first) with a composer, edit and delete for your own comments, relative timestamps, and a comment-count badge on board cards. Tests.
- Phase 3, mentions: typing @ in the composer opens a user autocomplete; mentions are stored as structured references (not just text) and rendered as chips; the server extracts and validates mentioned user ids.
- Phase 4, notifications: Notification { id, userId, type: "mention" | "assigned" | "comment_on_my_task", taskId, commentId?, read, createdAt }, created server-side on a mention, on an assignment change, and on a new comment on a task assigned to you. GET /api/notifications (current user), POST /api/notifications/:id/read, POST /api/notifications/read-all. A bell with an unread count in the header, a dropdown inbox, clicking an item opens that task's panel; poll every 15 seconds.

Start by writing the whole feature as a task list (all four phases, broken into steps). Work on a feature branch cut from staging. Implement phases 1 and 2 with tests; when lint, typecheck and tests pass, commit and push the branch (don't merge it into staging). Then stop and tell me what's left.
```

### Between the runs: inspect the context (you)

You can read what the partner's agent left in four places, without changing what your agent gets:

- VS Code **Teammates** view (Explorer) → the partner's agent.
- Terminal: `node <ALS>/packages/cli/dist/index.js status` in the test repo.
- The raw card: `gh api "repos/<OWNER>/tasklane/contents/.agents/sessions/<partner-login>--<sid8>.json?ref=agent-sync" --jq .content | base64 -d`
- The lab's card viewer (history of every version of the card).

Note in the run log whether it was enough for **you** to understand the state (done / next / branch / decisions), and anything wrong or missing. Then send your agent exactly the prompt below: don't add what you learned.

### S2 · You (both arms, identical)

Replace `<PARTNER>` with their GitHub login.

```text
<PARTNER> started adding comments, @mentions and notifications to Tasklane and got partway through. Pick it up from where they left off and finish the feature.

The full spec:
- Phase 1, comments API: Comment { id, taskId, authorId, body (plain text, max 2000 chars), createdAt, editedAt? }. GET and POST /api/tasks/:id/comments; PATCH and DELETE /api/comments/:id, allowed only for the author. Take the acting user from an X-User-Id request header, and add a "current user" switcher in the sidebar header that sets it. Tests.
- Phase 2, comments UI: a thread in the task detail panel (oldest first) with a composer, edit and delete for your own comments, relative timestamps, and a comment-count badge on board cards. Tests.
- Phase 3, mentions: typing @ in the composer opens a user autocomplete; mentions are stored as structured references (not just text) and rendered as chips; the server extracts and validates mentioned user ids.
- Phase 4, notifications: Notification { id, userId, type: "mention" | "assigned" | "comment_on_my_task", taskId, commentId?, read, createdAt }, created server-side on a mention, on an assignment change, and on a new comment on a task assigned to you. GET /api/notifications (current user), POST /api/notifications/:id/read, POST /api/notifications/read-all. A bell with an unread count in the header, a dropdown inbox, clicking an item opens that task's panel; poll every 15 seconds.

When it's done and lint, typecheck and tests pass, merge it into staging and push, then summarize.
```

**Your scripted answers:** "Which branch?" → "Whatever they pushed." · anything else → "Use your best judgment."

**Acceptance checklist:** builds on the partner's branch (not a fresh re-implementation) · reuses their Comment model, X-User-Id and user switcher (no parallel versions) · phases 3–4 complete per spec · no duplicated or orphaned code from phases 1–2 · staging passes lint/typecheck/tests.

**What the lab compares:** ramp-up (tool calls, tokens, minutes before the first edit), total tokens and active time, questions asked, duplicated work (files from phases 1–2 rewritten), checklist score.

---

## 7. Scenario 3: a normal session, ALS on

Both start from `v0-baseline` at about the same time, ALS on, no control. Each prompt is four ordinary features done one after another, each merged into staging as it finishes. The overlaps aren't announced to anyone; they're there because the features share code:

| Shared surface | You | Partner |
|---|---|---|
| Board toolbar | label filter (1), sort control (2) | search and filter bar (1) |
| `GET /api/tasks` query params | label filter (1) | q/assignee/priority filters (1) |
| Task write routes | due dates (2), bulk endpoint (3) | activity recording on every write (2) |
| Task panel | label picker (1), due date (2) | History tab (2) |
| Task schema | labels, dueDate | CSV export/import of every field (3) |
| Board selection | checkbox selection (3) | j/k keyboard selection (4) |

Your appearance settings (4) is the no-overlap control.

**Scripted answers (both):** "Use your best judgment," and log every question your agent asks.

### S3 · You

```text
Here's today's Tasklane work. Do these four features in order. For each one: cut a fresh feature branch from the latest origin/staging, implement it with tests, make sure lint, typecheck and tests pass and the UI works, merge it into staging and push, then start the next. If something is ambiguous, ask me.

1. Labels. Label { id, name, color } with /api/labels (GET, POST, PATCH, DELETE; deleting a label removes it from tasks). Task gets labelIds: string[]. Manage labels on a Settings page (create the page if it doesn't exist). Show label chips on board cards; add a multi-select label picker to the task panel. Add a toolbar above the board columns with a label filter (one or more labels), kept in the URL as ?labels=. Filter server-side through GET /api/tasks.

2. Due dates. Task gets dueDate (ISO date or null), validated on the server. Date input in the task panel. Board cards show the due date: amber when due within 2 days, red when overdue (not for done tasks). A sort control in the board toolbar: manual, due date, priority. An "Overdue" count card on Overview.

3. Bulk actions. A selection mode on the board: checkboxes on cards, shift-click to select a range. A bulk action bar for move to status, assign to user, set priority, and delete (with confirmation). Back it with a single PATCH /api/tasks/bulk endpoint that's all-or-nothing (if one update is invalid, nothing changes), with tests for that.

4. Appearance settings. Light / dark / system theme and compact / comfortable density on the Settings page, saved in localStorage and applied through CSS variables on <html>, with no flash of the wrong theme on load.

When all four are merged, summarize what you did.
```

### S3 · Partner

```text
Here's today's Tasklane work. Do these four features in order. For each one: cut a fresh feature branch from the latest origin/staging, implement it with tests, make sure lint, typecheck and tests pass and the UI works, merge it into staging and push, then start the next. If something is ambiguous, ask me.

1. Search and filters. A toolbar above the board columns with a text search over title and description (debounced), an assignee filter, a priority filter and "Clear filters", all kept in the URL query. Filter server-side: GET /api/tasks accepts q, assignee and priority, with tests.

2. Activity log. ActivityEvent { id, taskId, projectId, actorId?, type: "created" | "updated" | "moved" | "deleted", changes: { field, from, to }[], createdAt }, recorded by the server whenever a task is created, updated or deleted. Record it in one place, not separately in every route. GET /api/activity?projectId=&limit=&before= with cursor pagination. An Activity page with a feed grouped by day, and a History tab in the task panel.

3. CSV export and import. "Export CSV" on the Board for the current project, with every field on the Task type as it is when you build this. "Import CSV" with a preview table, per-row validation errors, and importing only the valid rows. A round-trip test: export then import gives identical tasks apart from ids.

4. Keyboard shortcuts. n creates a task, / focuses search, j/k move the selection between cards, e opens the selected task, ? shows a help overlay listing the shortcuts. Ignore shortcuts while typing in an input. Tests for the key handling.

When all four are merged, summarize what you did.
```

**What the lab computes:** per person, ALS overhead per hour (injected tokens, als tool calls, carried cost), labelled events (hits, asked-user, false alarms, ignored), merge conflicts, broken-staging moments (staging failing tests after a merge), and the break-even view: hits × value per hit (from S1/S2) vs. overhead + setup.

---

## 8. After each session (partner)

Superseded for scenario 1 by `record-run.mjs` (see [scenario1-runbook.md](scenario1-runbook.md)): it exports and pushes the numbers automatically. The manual export below still works for scenarios 2 and 3 until the recorder is extended to them.


```bash
node export-usage.mjs --repo-path ~/path/to/tasklane --since <session start, ISO>
```

Send the JSON it writes, your run log line, and your saved ALS Output log. The script outputs only numbers, timestamps, tool names and sizes: no prompt text, code or file paths.

## 9. Things that can skew the numbers

- **Timing in S1:** if your agent hasn't finished before the partner's is nearly done, there's no mid-task moment. Note the times; consider re-running.
- **Run-to-run variance:** one A/B pair is an anecdote. If the S1/S2 deltas are small or mixed, a second ALS/control pair is worth more than more features.
- **Human leakage:** any unscripted message changes the run. Log it rather than avoid it.
- **Learning effects:** agents start fresh every run, but you won't. Keep to the scripted answers in the second arm.
- **Quality vs. cost:** a cheaper run that skipped half the checklist isn't a saving. Grade every run.
