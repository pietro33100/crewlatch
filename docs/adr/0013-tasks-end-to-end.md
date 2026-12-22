# ADR 0013: Tasks from `tasks.yaml` to the next claim

- Status: Accepted with the Phase 5 plan on 2026-12-22 (amendment A19).
- Date: 2026-12-22. Tested on Claude Code 2.1.356, macOS.

## Context
Since Phase 1 core has had tasks, dependencies, a scheduler and pause. People had no way to put tasks into a room, and an agent that finished one stopped there. Three questions had to be settled:
- which steps are a person's to take, when Claude runs the commands;
- how far claiming a task should go in the person's repo;
- how an agent goes on to the next task without going on for ever.

## Decision

**`tasks.yaml`** (`cli/src/tasks/`). A list of task specs, with the field names of spec §5.
- It has no `status`. The room is the only source of that, and a second one in a file would be wrong most of the time. A task that is imported without `--approve` is `proposed`.
- Problems name the line, the task and the field. They never quote the file, because Claude reads them and a teammate may have written it.
- YAML features that can surprise are refused: aliases, custom tags (`!name`), directives, several documents, duplicate keys. So are links and files over 1 MiB. YAML's own `!!str` is accepted, because it changes nothing here.
- `tasks check` runs core's own `task_import` on a copy of the room, so it can't disagree with the relay. A file may depend on tasks that only the room has; without the room that is a warning, since nobody can tell. It also warns about what core allows and people regret: tasks that touch the same files and don't wait for each other, a contract nobody publishes, a `done_when` that isn't committed on the integration branch (A10).
- The git steps it prints are one `&&` chain: a step that fails must not lead to a commit on the wrong branch. They take in origin's newer work before the push. If the integration branch has another version of the file, or the current branch has one it lacks, `git switch` would fail or drop yours. The person is then told to move the file aside first.
- The parser is `yaml` 2.9.1 (ISC, no dependencies of its own), bundled into `cli.js` only. It gives positions for errors. `js-yaml` needs another package.

**What only a person may start** (`local/src/personal.ts`): `say`, `invite`, `tasks import`, `tasks cancel`, `pause` and `resume`. The Bash hook refuses them to Claude, except in the turn that the person began by typing the matching slash command.
- An import that the person typed without `--approve` may not be run with it.
- `invite` has no slash command, so Claude can't run it at all. Before this phase it could: an agent could be talked into making an admin invite and sending it to somebody.
- A person can always use a terminal, or `!` in Claude Code, which runs no hooks (F67).
- It reads the command, like the push guard. That covers Windows paths, `pwsh -c`, `cmd /c`, and another `claude` that is given our slash command as its prompt. It isn't a sandbox: scripts and aliases go unseen.

**Claiming makes the branch, and never switches to it** (`local/src/task-branch.ts`). The local process fetches the integration branch from `origin` and creates `task/<id>` from it, or from `origin/task/<id>` if an earlier claimant pushed work that isn't merged yet. Claude gets the `git switch` to run, under its user's permission rules.
- A branch that exists is never touched. Claude is told what it lacks: a teammate's pushes, or dependencies merged since. If another worktree has it checked out, Claude is told that instead of a `git switch` that would fail.
- Git runs with no terminal, no password prompt and none of the repo's hooks, for at most 10 s of fetching. Otherwise ssh would ask for a password in the middle of Claude Code's screen. It ends when the local process does.
- No password helper is asked either (`GIT_ASKPASS` is empty), because some open a window. Credential stores such as the macOS keychain still work. Where only such a helper has the password, the fetch fails and Claude is told to fetch by itself.
- Two claims in one repo can fetch at the same moment, and git then refuses one of them. That one tries again.
- The claim stands whatever git does. If the fetch fails, the branch starts from what was last fetched, and Claude is told that newer work may be missing.
- The answer also has the last claimant's note, which claiming clears, and the version and place of each contract the task builds on.

**The nudge** (`takeNext` in `local/src/agent.ts`). When a turn ends, Claude gets one fixed line if all of these hold:
- a task of this agent's was merged since the last turn ended;
- it holds no other task;
- the room isn't paused, and the relay can be reached;
- the scheduler has a task for it.

The line has two task ids and nothing else from anybody. It says to stop if the user wanted only the first task.
- **Each merge brings at most one**, so the chain ends when work does: with nothing ready, or with a turn in which nothing was merged. That is our own count. DESIGN §3 had `stop_hook_active` as the guard, which is true at every Stop after the first (F66) and would have ended the chain after one task.
- **A merge is forgotten when the conversation changes** (`/clear`, `/resume`, a fork): the next one may be about something else. A new prompt in the same conversation doesn't clear it. If it is about something else, the line's "if your user wanted only" is what stops Claude.
- Claude Code may ask twice (F39). The first Stop of a turn gives a repeat the same nudge. A later Stop looks just like its own repeat, so there a repeat hears nothing: a lost nudge is better than one that goes round in circles.
- Claude Code runs no prompt hook for the turn that follows (F65). So the Stop hook itself starts it: Claude is busy, no person prompted it, the count of messages sent is zero, and what the person allowed by typing a command has ended.

**Contracts are followed through the task.** Whoever has claimed a task follows its `contracts_in` until it ends. `followersOf` in core works this out from the task, and no event records it. The relay, the relevance check and the `contract` tool all ask the same function.

**A member's connection may act for one of that member's agents**: an optional `as` on `cmd` frames (ADR 0005). Core checks that the agent is theirs and online. An agent's own connection may not use it. Phase 6's `crewlatch merge` needs this, because it is a separate process. In this phase only tests use it.

## Consequences
- **Until Phase 6 nothing reports a merge outside tests.** In real use dependent tasks stay `todo`, and the nudge stays silent.
- Someone has to commit `tasks.yaml` and push it to the integration branch by hand. Phase 6's pre-push guard blocks pushes there, so its plan has to say how this file gets in.
- A claim can take up to 10 s when origin doesn't answer. Hooks go on meanwhile.
- `shared_paths` can only be chosen when the room is made: no command changes a room's settings yet. A plan that needs one file in many tasks gives it to one task that the others wait for.
- A merge that happens while the relay can't be reached at the end of the turn brings no nudge.
- `/tasks` and `/resume` are Claude Code's own commands. Ours need the prefix: `/crewlatch:tasks`.
