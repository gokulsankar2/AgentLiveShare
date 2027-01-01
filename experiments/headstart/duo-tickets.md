# Tickets for the two simulated people

Fixed before any run. `duo.mjs` reads the blocks by their headings, and adds the closing paragraph to each.

### closing

```text
Work on a feature branch cut from staging. When lint, typecheck and tests pass, push your feature branch. Don't merge it and don't push to staging: it is merged for you after review. Then summarize what you built.
```

## Tuning set

The dependent, clash and duplicate rounds are step 1's `late`, `clash` and `duplicate` pairs ([step1-tasks.md](step1-tasks.md)).

### tuning unrelated first

```text
On the Projects page, show how many open tasks each project has, and let people sort the list by name or by number of open tasks. Keep the choice in the URL so it survives a reload. Add tests.
```

### tuning unrelated second

```text
Add a "Recently finished" list to the Overview page: the last five tasks that were done, newest first, each with its project and how long ago it was finished. Use updatedAt for when. Show a friendly line when there are none, and add tests.
```

## Final set

### final unrelated first

```text
I'd like a dark theme for Tasklane. Put a switch at the bottom of the sidebar with Light, Dark and System, use System until someone chooses, and remember the choice in the browser. Every page has to be readable in both, charts included. Add tests for the switch.
```

### final unrelated second

```text
Managers want the numbers from the Reports page in a spreadsheet. Add a "Download CSV" button above the open tasks per assignee table that downloads that table as it is shown, with the project filter applied. Names with commas or quotes must come out right. Put the CSV part in a pure function with unit tests.
```

### final dependent first

```text
Teams want to plan by size. Give every task an `estimate`: a whole number of points from 0 to 100, or null when nobody has estimated it yet. Add it to the shared types and zod schemas, the repository, creating and updating tasks, and the seed data (estimate about half of the tasks). In the client, add a number field to the task form and the detail panel, and show the points on the card. Cover it with tests.
```

### final dependent second

```text
We need to see who has too much on their plate.

Backend: GET /api/capacity returns one entry per user, in the users' order: { userId, name, points, tasks, unsized }. points is the sizes of their open tasks added up (open means not in a done column), tasks is how many open tasks they have, and unsized is how many of those have no size yet. Put the counting in a pure function with unit tests, and add a supertest test for the route.

Frontend: a Capacity page in the sidebar with a bar per person, red above 20 points, and the unsized count next to it. Loading, empty and error states, and a React Testing Library test.

If tasks don't have a size yet, add what you need for it.
```

### final clash first

```text
A task can have more than one person on it. Replace `assigneeId` with `assigneeIds`, a list of user ids that is empty when nobody is assigned. No duplicates, and unknown ids are rejected like they are now. Change the shared types and zod schemas, the repository, every route, the seed data and the tests. A task with two people counts for both of them wherever we count tasks per person. In the client, let people pick several assignees in the form and the detail panel, and show all their avatars on the card.
```

### final clash second

```text
Add a My Work page so that people can see just their own tasks.

Backend: GET /api/my-work?userId=... returns { userId, name, columns }, where columns has one { columnId, columnName, tasks } per board column that isn't a done column, in board order, with the tasks that person is assigned to, high priority first and the oldest first when equal. An unknown user is a 404. Put the grouping in a pure function with unit tests, and add a supertest test for the route.

Frontend: a My Work page in the sidebar with a person picker that remembers the last choice, and the tasks under their column. Loading, empty and error states, and a React Testing Library test.
```

### final duplicate first

```text
Add archiving to Tasklane.

Backend: tasks get `archivedAt`, a timestamp or null. POST /api/tasks/:id/archive and POST /api/tasks/:id/unarchive set and clear it. GET /api/tasks leaves archived tasks out, and GET /api/tasks?archived=true returns only those. Everything that counts tasks leaves them out too. Add supertest tests.

Frontend: an Archive button in the detail panel, and an Archive page in the sidebar that lists archived tasks with a Restore button. Loading, empty and error states, and a React Testing Library test.
```

### final duplicate second

```text
People delete finished tasks just to clear the board, and then ask us to get them back. Give them a way to put a task away without deleting it. It should disappear from the board and from every number we show, there should be a page where you can see everything that was put away, and one click should bring a task back. It needs an API route and tests too.
```
