---
description: Draft tasks for the team in tasks.yaml, for you to review and import
argument-hint: <goals>
disable-model-invocation: true
---

Plan work for the agents in this repo's Crewlatch room. My goals: `$ARGUMENTS`

You draft and I decide: write `tasks.yaml`, show it to me and stop. Don't import it, don't claim anything and don't start on the work. If I gave no goals, ask me for them.

1. Run `crewlatch tasks` with the Bash tool to see what the room already has. If the shell can't find `crewlatch`, use its full path in its place, here and below: `"${CLAUDE_PLUGIN_ROOT}/bin/crewlatch"`.
2. Read enough of the repo to plan well: its structure, how it is tested, and the files each part of the goals would touch.
3. Write the tasks to `tasks.yaml` at the root of the repo. If that file exists, keep the tasks in it and add yours.
4. Run `crewlatch tasks check` and fix what it finds, until only things that I have to do are left.
5. Show me the plan: for each task its id, title, size, what it waits for and how it's checked; then which tasks can run at the same time; then anything you had to guess. End with how I go on: `/crewlatch:tasks import --approve`, and the `tasks publish` command that `check` gave, for me to run in a terminal of my own.

How to cut up the work:
- **Shared shapes first.** When several tasks share types or an API, the first task defines them and lists the contract in `contracts_out`. Tasks that use it list it in `contracts_in` and depend on that first task.
- **30 to 120 minutes of agent work each.** Split what's bigger, and merge what's smaller into its neighbour.
- **A `done_when` that runs:** one command that fails now and passes once the task is done, using tools and scripts the repo already has. If a task adds the test it is checked by, its `goal` says so.
- **As little overlap in `touches` as possible.** Tasks that touch the same files can't be worked on at the same time. If many tasks need one file, such as a route table or a lockfile, give the file to one task that the others wait for. Files that everyone may edit at once are chosen when a room is made, so a plan can't add any.
- **Every dependency explicit** in `depends_on`. Add none that isn't needed: each one makes somebody wait.
- A `goal` stands on its own. Whoever takes the task hasn't read this conversation.

The file is a list like the one below. Only `id`, `title`, `goal` and `done_when` are required. An `id` has lowercase letters, digits and hyphens. `touches` lists exact paths, or directories written `dir/**`. `size` is S, M or L. `priority` goes from 0 to 3, and the highest is claimed first.

```yaml
- id: session-type
  title: Define the session type
  goal: Add the Session type and its zod schema in src/auth/session.ts, with tests in test/session.test.ts.
  done_when: npm test -- session
  touches: [src/auth/session.ts, test/session.test.ts]
  contracts_out: [session]
  size: S
  priority: 2

- id: login-page
  title: Build the login page
  goal: Add a login form under src/pages/login that creates a Session, with a test that logs in.
  done_when: npm test -- login
  touches: [src/pages/login/**, test/login.test.ts]
  depends_on: [session-type]
  contracts_in: [session]
  notes: The design is in docs/login.md.
```
