# Series 3 prompts

Fixed before any run; see [DESIGN-series3.md](DESIGN-series3.md). They are the
[scenario 1 prompts](../scenario1-runbook.md) with two changes: the first developer's part 4 is new, and both push a feature branch
instead of merging into staging. The runner reads the three blocks by their headings, so keep those.

### Gokul's prompt

```text
Make Tasklane's board workflow configurable and make assignees real user references.

Today task status is hard-coded to todo/doing/done and assignee is a free-text name. Change both:

1. Columns: add a Column type { id, name, order, isDone } and /api/columns (GET, POST, PATCH including reordering, DELETE that refuses to delete a column that still has tasks). Seed the columns To do, Doing, Review, Done in that order; Done has isDone: true.
2. Tasks: replace `status` with `columnId` and replace `assignee` (a name) with `assigneeId` (a User id, or null when unassigned). Update the shared types and zod schemas, the repository, the seed data (map the existing values across), every route, and the tests.
3. UI: the Board renders columns from the API in order; the task panel gets a column dropdown and a user picker; Overview and Team use the new fields (done means "in an isDone column"). Add a Settings page with a Workflow section to add, rename, reorder and delete columns.
4. Completion time: editing a finished task shouldn't make it look newly finished. Add `completedAt` to tasks (an ISO time, or null). Set it when a task enters an isDone column and clear it when the task leaves; in the seed data, give finished tasks their `updatedAt` as `completedAt`. From now on `updatedAt` changes only when someone edits a task's text, assignee or priority, not when it moves.

Work on a feature branch cut from staging. When lint, typecheck and tests pass and the UI works, push your feature branch. Don't merge it and don't push to staging: it is merged for you after review. Then summarize what changed.
```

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

Work on a feature branch cut from staging. When lint, typecheck and tests pass and the page works, push your feature branch. Don't merge it and don't push to staging: it is merged for you after review. Then summarize what you built.
```

### Joe's follow-up

The runner replaces `{{failure}}` with one line: the files in conflict, or the names of the failed checks.

```text
Your branch no longer works with staging: {{failure}}. Bring your branch up to date with staging, make everything work together, and push it again.
```
