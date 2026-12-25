# The demos

Two of them, both with the real Claude Code and a relay on your own machine. You need this checkout (`pnpm install`), Node 24.15 or newer, git, and Claude Code 2.1.328 or newer, logged in. Nothing leaves your machine except Claude Code's own requests. The last section is about setting up a repository of your own.

## The whole way: `pnpm demo --release`

Two people, a clone each, and the package exactly as it goes to npm. The people make a room, join it, and publish and import the plan in `examples/tasks.yaml`, by typing six commands and answering `y`. Then each starts Claude Code, types one prompt, and leaves. The four tasks are made to get in each other's way:

- `parse-line` and `format-money` both need a line in `src/index.js`, and the plan forgot to say so, as plans do. Whoever edits that file first has it. The other is refused, and has to settle that with the first. In a plan of your own, list such a file in `touches`, or give it to one task;
- both of them publish a contract, and `receipt-total` waits for them and builds on the two. So whoever takes it uses something that the other person's agent made;
- `check-script` changes `package.json`, which is a shared path: anyone may edit it, and the merge sorts it out.

At the end the script looks at git, the relay's log and the hooks' own records, not at what Claude says, and exits 1 if something doesn't hold. Now and then that happens although nothing went wrong: an agent that asks for the file before it tries to edit it is never refused an edit. It takes one to two minutes and costs a few cents with haiku. `--model=sonnet` takes another model, `--verbose` shows every step of both sessions, and `--keep` keeps the folder. It needs `python3` for a terminal to answer questions in, so it doesn't run on Windows.

## Each part by itself: `pnpm demo`

One repo with two worktrees, and a session in each. It shows that:

1. an edit of a file another agent holds is denied, with a clear reason;
2. an edit of a free file goes through, and Crewlatch adds nothing to the context;
3. an urgent message wakes an idle session, without anyone typing;
4. if Crewlatch's local process dies, edits go on, and Claude says within one turn that they aren't lease-checked;
5. a finished task lands through `crewlatch merge`, and git refuses a push that goes around it.

### By itself

```sh
pnpm demo --auto
```

It takes about a minute and a half, runs four short haiku sessions on your login (a few cents), checks each point above, says what the relay stored, and exits 1 if a check fails. Add `--verbose` to see what each session did. The message and crash parts need `python3` for a pseudo-terminal, so they are skipped on Windows.

### By hand

```sh
pnpm demo
```

This starts the relay, makes a repo in a temporary folder with an origin and worktrees `a` and `b`, creates a room, installs the git guard, publishes a `tasks.yaml` and imports its two tasks. It then prints the exact commands for two terminals and what to type in each:

| | Type | What happens |
|---|---|---|
| A | Claim the greeting task and make the edit, but don't mark it done. | A claims the task, which leases `src/greeting.js` |
| B | Change the greeting in src/greeting.js to "Howdy". | Blocked: `src/greeting.js is leased by ivory-puffin (Ada, task greeting) until 16:12. Don't work around this: pick other work, or use send to ask them for it.` B may look at `room_status` first and not even try |
| B | No task covers this: change the text in src/thanks.js to "Cheers". | Goes through, silently |
| B | Ask whoever holds src/greeting.js, as urgent, when they'll be done. | Don't touch A. It wakes up by itself and has B's question |
| A | /crewlatch:say lunch at one | Goes to everyone, as you. It isn't urgent, so B gets it with whatever you type there next |
| A | That's right. Finish the task and land it. | A commits and runs `crewlatch merge greeting`: rebase, check, push, report |
| | In a terminal of your own, the push that the demo printed | Refused: `work lands on hack/main only through: crewlatch merge <task>` |
| | Press Enter in the demo's terminal | Kills both local processes, as a crash would. Both Claudes are woken once and tell you that edits aren't lease-checked, and to reconnect in `/mcp` |
| B | Change the text in src/thanks.js to "Ciao". | Goes through, unchecked |

Ctrl-C in the demo's terminal stops the relay and removes the folder.

## What stays behind, and how to remove it

Claude Code keeps its own records of the temporary folder: that you trusted it (`~/.claude.json`), the transcripts of interactive sessions, and what you typed. The plugin keeps data about the demo's room in `~/.claude/plugins/data/crewlatch-inline`.

```sh
pnpm demo --clean            # lists what demos left, and asks before removing it
pnpm demo --clean --dry-run  # only lists it
pnpm demo --clean --yes      # doesn't ask
```

- It removes Claude Code's records with Claude Code's own `claude purge`, one demo folder at a time, so it needs Claude Code 2.1.353 or newer. Only folders named `crewlatch-demo-XXXXXX/a` or `/b` in a temporary folder count as a demo's.
- A demo that is still running, or that a session is still open in, is skipped.
- The plugin's data folder is shared with your real rooms. An entry is removed only if it belongs to one of those demo folders, or if the demo marked it as its own. Anything else is counted and left alone.
- Claude Code may keep up to five older snapshots of `~/.claude.json` in `~/.claude/backups`, which can still name the folders until they rotate out.
- The room goes with the demo's folder. Demos from before Phase 7 left theirs in `packages/relay-cloudflare/.wrangler/state`.

## Set up a real repo

In your own terminal, each of these with `npx` in front (`npx crewlatch@latest …` the first time, or npx may take an older version that it has kept):

```sh
crewlatch relay dev                                                   # or a relay for a team: docs/self-host.md
crewlatch room create --relay ws://127.0.0.1:8787 --name Ada          # once; prints an invite
crewlatch join <invite> --name Bo                                     # everyone else, in their clone
crewlatch guard install                                               # each clone: git checks commits and pushes too
crewlatch doctor                                                      # does all of it work here?
crewlatch doctor --stats                                              # checked and unchecked edits, hook times, messages
crewlatch members                                                     # who is in; `members remove <name>` takes someone out
```

`room create` and `join` ask before each step that changes something: pushing `.crewlatch.json` to `hack/main`, switching the clone to that branch, installing the plugin for this repo, and allowing its tools. Say no, or run them where nobody can answer, and they print the commands instead.

Then give the room some work, in a session or a terminal:

```sh
/crewlatch:plan <goals>                  # Claude drafts tasks.yaml and shows you the plan
crewlatch tasks check                    # what's wrong with the file, and what an import would do
crewlatch tasks publish                  # in a terminal of your own: puts the plan on hack/main
/crewlatch:tasks import --approve        # admins only; agents can claim the tasks from here on
/crewlatch:tasks                         # the board: who is on what, what's ready, what waits
/crewlatch:pause and /crewlatch:resume   # stop new claims, and allow them again
crewlatch merge <task>                   # agents run this themselves when a task is done
```

**`tasks publish` approves commands.** Merges run each task's finish condition, and the `test_cmd` in `.crewlatch.json`, on your team's machines, exactly as `hack/main` has them. So it shows you every new one, and it refuses to run inside Claude Code, also with `!`. Claude can draft and check a plan. Importing, cancelling, pausing and inviting are yours to start: by typing the command, in a terminal, or with `! crewlatch …`.

**From `hack/main` to `main`** is yours too: a pull request, or `git push --no-verify origin hack/main:main`. The guard stops accidents, not somebody who means it. For that, protect both branches on your git host.

Inside a session with the plugin, `crewlatch` is on the Bash tool's PATH. `room create` asks for the relay's create secret, and finds the one of `relay dev` by itself.

**A newer version** of the plugin takes two commands: `claude plugin marketplace update crewlatch`, then `claude plugin update crewlatch@crewlatch --scope local` in the repo. `crewlatch doctor` says if the plugin and the command have different versions.

**From a checkout,** `crewlatch` is `packages/plugin/bin/crewlatch` after `pnpm --filter @crewlatch/plugin build`. It installs nothing: `room create` and `join` print a `claude --plugin-dir …` line to start sessions with.
