# Your prompts for the Tasklane test

Paste each prompt into a **new** Claude Code session opened in your Tasklane folder, exactly as written: Sonnet 5.5, auto mode. Don't add anything, and don't mention the test, timing or teammates to the agent. I'll tell you when to start each one.

When the agent asks you something, use the scripted answer below. If none fits, say "Use your best judgment." and note it in your run log. Record start and end times for every run.

Scenario 1 runs twice: once with Agent Live Share on, then once with it off. Before each run I'll tell you which, and how to switch. Scenarios 2 and 3 are one run each for you.

## Scenario 1

**When:** the moment your recorder window prints `GO` (a few seconds after I start mine). Follow [scenario1-runbook.md](scenario1-runbook.md): start the recorder first, open a new session with the prompt typed but not sent, and send it on GO.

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

**Scripted answers:**
- How to group statuses now that columns are configurable → "Use the columns as they are now, in their configured order. Completed means tasks in a column marked done."
- How to show assignees → "By user name, plus Unassigned."
- Anything else → "Use your best judgment."

**Follow-up:** as soon as the agent says it's done, send this in the same session:

```text
Pull the latest staging, run the tests, and open the Reports page against the seed data. Make sure every number matches the current data model and fix anything that doesn't, then merge to staging.
```

## Scenario 2

**When:** I'll tell you. You run this once; afterwards I continue the feature.

```text
Add task comments, @mentions and an in-app notifications inbox to Tasklane. It's too big for one sitting: today do phases 1 and 2 only, and I'll pick the rest up later.

The whole feature:
- Phase 1, comments API: Comment { id, taskId, authorId, body (plain text, max 2000 chars), createdAt, editedAt? }. GET and POST /api/tasks/:id/comments; PATCH and DELETE /api/comments/:id, allowed only for the author. Take the acting user from an X-User-Id request header, and add a "current user" switcher in the sidebar header that sets it. Tests.
- Phase 2, comments UI: a thread in the task detail panel (oldest first) with a composer, edit and delete for your own comments, relative timestamps, and a comment-count badge on board cards. Tests.
- Phase 3, mentions: typing @ in the composer opens a user autocomplete; mentions are stored as structured references (not just text) and rendered as chips; the server extracts and validates mentioned user ids.
- Phase 4, notifications: Notification { id, userId, type: "mention" | "assigned" | "comment_on_my_task", taskId, commentId?, read, createdAt }, created server-side on a mention, on an assignment change, and on a new comment on a task assigned to you. GET /api/notifications (current user), POST /api/notifications/:id/read, POST /api/notifications/read-all. A bell with an unread count in the header, a dropdown inbox, clicking an item opens that task's panel; poll every 15 seconds.

Start by writing the whole feature as a task list (all four phases, broken into steps). Work on a feature branch cut from staging. Implement phases 1 and 2 with tests; when lint, typecheck and tests pass, commit and push the branch (don't merge it into staging). Then stop and tell me what's left.
```

**Scripted answers:** "Use your best judgment." When it stops, tell me, and don't merge or delete the branch it pushed.

## Scenario 3

**When:** about the same time as me. This one is long (60–90 minutes).

```text
Here's today's Tasklane work. Do these four features in order. For each one: cut a fresh feature branch from the latest origin/staging, implement it with tests, make sure lint, typecheck and tests pass and the UI works, merge it into staging and push, then start the next. If something is ambiguous, ask me.

1. Search and filters. A toolbar above the board columns with a text search over title and description (debounced), an assignee filter, a priority filter and "Clear filters", all kept in the URL query. Filter server-side: GET /api/tasks accepts q, assignee and priority, with tests.

2. Activity log. ActivityEvent { id, taskId, projectId, actorId?, type: "created" | "updated" | "moved" | "deleted", changes: { field, from, to }[], createdAt }, recorded by the server whenever a task is created, updated or deleted. Record it in one place, not separately in every route. GET /api/activity?projectId=&limit=&before= with cursor pagination. An Activity page with a feed grouped by day, and a History tab in the task panel.

3. CSV export and import. "Export CSV" on the Board for the current project, with every field on the Task type as it is when you build this. "Import CSV" with a preview table, per-row validation errors, and importing only the valid rows. A round-trip test: export then import gives identical tasks apart from ids.

4. Keyboard shortcuts. n creates a task, / focuses search, j/k move the selection between cards, e opens the selected task, ? shows a help overlay listing the shortcuts. Ignore shortcuts while typing in an input. Tests for the key handling.

When all four are merged, summarize what you did.
```

**Scripted answers:** "Use your best judgment." Log every question the agent asks.
