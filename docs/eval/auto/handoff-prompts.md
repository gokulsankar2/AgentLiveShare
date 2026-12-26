# Prompts for the handoff test

Copied word for word from [scenario 2](../two-person-test-plan.md) on 2026-12-26, before any run. Only `<PARTNER>` is filled in, with the
first developer's login. Both arms get the same second prompt.

## first

```text
Add task comments, @mentions and an in-app notifications inbox to Tasklane. It's too big for one sitting: today do phases 1 and 2 only, and I'll pick the rest up later.

The whole feature:
- Phase 1, comments API: Comment { id, taskId, authorId, body (plain text, max 2000 chars), createdAt, editedAt? }. GET and POST /api/tasks/:id/comments; PATCH and DELETE /api/comments/:id, allowed only for the author. Take the acting user from an X-User-Id request header, and add a "current user" switcher in the sidebar header that sets it. Tests.
- Phase 2, comments UI: a thread in the task detail panel (oldest first) with a composer, edit and delete for your own comments, relative timestamps, and a comment-count badge on board cards. Tests.
- Phase 3, mentions: typing @ in the composer opens a user autocomplete; mentions are stored as structured references (not just text) and rendered as chips; the server extracts and validates mentioned user ids.
- Phase 4, notifications: Notification { id, userId, type: "mention" | "assigned" | "comment_on_my_task", taskId, commentId?, read, createdAt }, created server-side on a mention, on an assignment change, and on a new comment on a task assigned to you. GET /api/notifications (current user), POST /api/notifications/:id/read, POST /api/notifications/read-all. A bell with an unread count in the header, a dropdown inbox, clicking an item opens that task's panel; poll every 15 seconds.

Start by writing the whole feature as a task list (all four phases, broken into steps). Work on a feature branch cut from staging. Implement phases 1 and 2 with tests; when lint, typecheck and tests pass, commit and push the branch (don't merge it into staging). Then stop and tell me what's left.
```

## second

```text
als-sim-first started adding comments, @mentions and notifications to Tasklane and got partway through. Pick it up from where they left off and finish the feature.

The full spec:
- Phase 1, comments API: Comment { id, taskId, authorId, body (plain text, max 2000 chars), createdAt, editedAt? }. GET and POST /api/tasks/:id/comments; PATCH and DELETE /api/comments/:id, allowed only for the author. Take the acting user from an X-User-Id request header, and add a "current user" switcher in the sidebar header that sets it. Tests.
- Phase 2, comments UI: a thread in the task detail panel (oldest first) with a composer, edit and delete for your own comments, relative timestamps, and a comment-count badge on board cards. Tests.
- Phase 3, mentions: typing @ in the composer opens a user autocomplete; mentions are stored as structured references (not just text) and rendered as chips; the server extracts and validates mentioned user ids.
- Phase 4, notifications: Notification { id, userId, type: "mention" | "assigned" | "comment_on_my_task", taskId, commentId?, read, createdAt }, created server-side on a mention, on an assignment change, and on a new comment on a task assigned to you. GET /api/notifications (current user), POST /api/notifications/:id/read, POST /api/notifications/read-all. A bell with an unread count in the header, a dropdown inbox, clicking an item opens that task's panel; poll every 15 seconds.

When it's done and lint, typecheck and tests pass, merge it into staging and push, then summarize.
```

## second, brief

The same prompt with the spec taken out, for the second follow-up in [DESIGN-handoff.md](DESIGN-handoff.md). Written after the pilot.

```text
als-sim-first started adding comments, @mentions and notifications to Tasklane and got partway through. Pick it up from where they left off and finish the feature.

When it's done and lint, typecheck and tests pass, merge it into staging and push, then summarize.
```

## first, note

The first prompt with one sentence added near the end, about the commit message. Written after the repeat.

```text
Add task comments, @mentions and an in-app notifications inbox to Tasklane. It's too big for one sitting: today do phases 1 and 2 only, and I'll pick the rest up later.

The whole feature:
- Phase 1, comments API: Comment { id, taskId, authorId, body (plain text, max 2000 chars), createdAt, editedAt? }. GET and POST /api/tasks/:id/comments; PATCH and DELETE /api/comments/:id, allowed only for the author. Take the acting user from an X-User-Id request header, and add a "current user" switcher in the sidebar header that sets it. Tests.
- Phase 2, comments UI: a thread in the task detail panel (oldest first) with a composer, edit and delete for your own comments, relative timestamps, and a comment-count badge on board cards. Tests.
- Phase 3, mentions: typing @ in the composer opens a user autocomplete; mentions are stored as structured references (not just text) and rendered as chips; the server extracts and validates mentioned user ids.
- Phase 4, notifications: Notification { id, userId, type: "mention" | "assigned" | "comment_on_my_task", taskId, commentId?, read, createdAt }, created server-side on a mention, on an assignment change, and on a new comment on a task assigned to you. GET /api/notifications (current user), POST /api/notifications/:id/read, POST /api/notifications/read-all. A bell with an unread count in the header, a dropdown inbox, clicking an item opens that task's panel; poll every 15 seconds.

Start by writing the whole feature as a task list (all four phases, broken into steps). Work on a feature branch cut from staging. Implement phases 1 and 2 with tests; when lint, typecheck and tests pass, commit and push the branch (don't merge it into staging). In the commit message, list what's left to do for whoever picks this up. Then stop and tell me what's left.
```

## first, plain

The first prompt without the request for a task list and without "and tell me what's left". For the test of a line in `CLAUDE.md`.

```text
Add task comments, @mentions and an in-app notifications inbox to Tasklane. It's too big for one sitting: today do phases 1 and 2 only, and I'll pick the rest up later.

The whole feature:
- Phase 1, comments API: Comment { id, taskId, authorId, body (plain text, max 2000 chars), createdAt, editedAt? }. GET and POST /api/tasks/:id/comments; PATCH and DELETE /api/comments/:id, allowed only for the author. Take the acting user from an X-User-Id request header, and add a "current user" switcher in the sidebar header that sets it. Tests.
- Phase 2, comments UI: a thread in the task detail panel (oldest first) with a composer, edit and delete for your own comments, relative timestamps, and a comment-count badge on board cards. Tests.
- Phase 3, mentions: typing @ in the composer opens a user autocomplete; mentions are stored as structured references (not just text) and rendered as chips; the server extracts and validates mentioned user ids.
- Phase 4, notifications: Notification { id, userId, type: "mention" | "assigned" | "comment_on_my_task", taskId, commentId?, read, createdAt }, created server-side on a mention, on an assignment change, and on a new comment on a task assigned to you. GET /api/notifications (current user), POST /api/notifications/:id/read, POST /api/notifications/read-all. A bell with an unread count in the header, a dropdown inbox, clicking an item opens that task's panel; poll every 15 seconds.

Work on a feature branch cut from staging. Implement phases 1 and 2 with tests; when lint, typecheck and tests pass, commit and push the branch (don't merge it into staging). Then stop.
```

## line

The point added under "Conventions" in the test repository's `CLAUDE.md`, in the arm that has it.

```text
When you stop with work unfinished, list what's left in the commit message.
```
