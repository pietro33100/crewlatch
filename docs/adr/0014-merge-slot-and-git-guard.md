# ADR 0014: Landing work, and the git guard

- Status: Accepted with the Phase 6 plan on 2026-12-24 (amendment A20).
- Date: 2026-12-24. Tested on git 2.50.1 and Claude Code 2.1.358, macOS.

## Context
The slot has been in core since Phase 1: a queue, one holder, an expiry, bounce and report. Nothing used it. Work landed only in tests, so in real use dependent tasks never became ready. The only thing in the way of a stray push was a hook that reads Claude's command line, which can't see scripts, aliases or people.

Questions to settle:
- where a merge runs, and what it may run;
- how git can tell the merge's push from any other;
- what git's hooks do, to whom, and in repos that have hooks already;
- how `tasks.yaml` gets onto a branch that nobody may push to.

## Decision

**`crewlatch merge <task>`** (`cli/src/merge/`) runs in the author's own checkout, where the dependencies are installed and conflicts can be resolved. It needs `task/<id>` checked out and nothing uncommitted or untracked, or the checks would test something else than what lands. It is a separate process and acts for the agent that claimed the task (`as`, ADR 0013), so that agent's session has to be open.
1. Fetch, and read the commands. Submit the task if it wasn't, and wait for the slot: 5 minutes, or `--wait`. Whoever stops waiting leaves the queue, so that the slot never goes to someone who isn't there.
2. Fetch again, read the commands again, rebase. A branch that took over the integration branch with a merge commit is rebased too, so the history stays straight. Submodules that are in the checkout follow.
3. Run `test_cmd`, then `done_when`, for at most 15 minutes each (`--test-limit`).
4. Get a token for this one commit and push `<sha>:refs/heads/<integration>`. There is no `+` and no force option anywhere in the code.
5. Report the commit and its files.

- **It says how it ended with its exit code:** 0 merged, 1 turned back, 3 still in line, 4 a conflict. A Bash command that outlives its timeout goes on in the background, and Claude then gets the code and the output (F69).
- **The commands come only from what is committed on `origin/<integration>`** (A10). A task branch can't change its own check, and neither can a member through the relay. If the room's `done_when` isn't the committed one, the merge refuses. It also refuses if the room, the checkout's `.crewlatch.json` and the one on the branch don't all name the same integration branch.
- **`tasks.yaml` and `.crewlatch.json` never land with a task**, whoever runs the merge. Otherwise a task could land new commands under the old check, and they would run for everyone after that. The merge looks before it queues and again before the checks. Once a person has published the same change, the branch may have it.
- **Nothing with new conflict markers lands** (`<<<<<<<` or `>>>>>>>` at the start of a line), wherever they came from.
- **After a failed push it looks at the branch**, not at git's words, which don't tell why (F71). Our commit is there: it landed. The branch moved: start again from the rebase, up to 5 times. Neither: the server said no, and the task goes back to its author.
- **Two notes in the git directory** hold what a later run needs: whose rebase is waiting in this checkout (`crewlatch-merge.json`), and for each task which commit was being pushed (`crewlatch/pushed/<id>.json`). A merge that was killed after its push only reports it the next time, before it looks at anything else.
- **What a check leaves running is ended** with it. On Windows it can go on, but doesn't hold the merge up.
- **What a check leaves lying around** (a report that git doesn't ignore) is named when the checks end, passed or not, with the advice to ignore it. It doesn't stop a new start in the same run. The next run does stop at it, on purpose: a file that is tested and doesn't land may also be one that the author forgot.
- **The room gets fixed notes** such as `done_when failed with exit code 1`, never output. That stays in `crewlatch-merge.log`, because it may have paths and secrets in it.

**Conflicts.**
- `pnpm-lock.yaml` and `package-lock.json` are written again from the merged `package.json`, with a fixed command that installs nothing and runs no package scripts (F72). pnpm does load the repo's own `.pnpmfile.cjs`, as it does at every install. For the lockfiles of yarn, bun, cargo, poetry, uv, bundler, composer and go it only names a command to run. A package manager that hangs is told to end after 3 minutes and killed 5 seconds later, because the slot is held meanwhile; then the author is asked. Stopping the merge ends it too.
- For anything else it lists the files and whose tasks changed them, keeps the slot for one `slot_ttl_min`, and ends with 4. Running it again goes on. It first checks that nothing is unmerged, left out of the index or full of markers.
- `--abort` undoes the rebase, gives the slot back and writes to the authors of the other changes. The rebase is undone even if the task has gone to someone else or the relay can't be reached.
- If git stops without a conflict (it can't sign, say), a rebase in which nobody has resolved anything is undone. Otherwise it waits, and the slot goes back.

**The push token** (`relay-cloudflare/src/engine/`). `slot_token {task_id, sha}` is answered only to the agent whose task holds the slot. `push_check {token, branch, sha}` uses it up. It is good for one push, of that commit, to that branch, and dies with the slot.
- A relay from before this phase doesn't know the command. The merge then says that the relay has to be deployed again, and gives the slot back.
- The relay keeps a hash, in its `meta` table. It isn't in room state, which everyone in the room can read.
- The merge hands it to its own `git push` as `CREWLATCH_SLOT_TOKEN`. The checks don't see it. The repo's own pre-push hooks do, but it is good only for the very push that they run in, and the guard before them has used it up.

**The git guard** (`crewlatch guard install`).
- **It is a copy**, in `<git-common-dir>/crewlatch/`: one bundle and a small script per hook. A plugin update or removal can't break git. A session that starts brings an older copy up to date, but never installs one.
- The scripts use the Node that installed them, then the one on the PATH. If neither works, commits go through with a warning, and only pushes to the protected branches are stopped.
- **Hooks that were there go on running**, after ours, with the same arguments and input:

| Where git looks for hooks | What install does |
|---|---|
| Git's own folder | A marked block at the top of a shell script, so that it still finds its own name and the files beside it. Anything else (another language, a link, a hook that isn't executable) moves to `before-crewlatch/pre-push`, and ours runs it from there if git would have |
| A folder in the repo, such as husky's | The same block at the top of `.husky/pre-push`, which gets committed. It does nothing in clones without the guard. Husky writes its `_` folder again at every install, so nothing would last there |
| A folder outside the repo, also if `.git/hooks` is a link to it | Nothing: other repos may use it. It prints the lines to add |

- **Pre-commit** runs `checkEdit` on the staged files. In a merge commit it looks only at files that differ from both sides. Agents are stopped and people warned; `"guard": {"agents": …, "people": …}` in `.crewlatch.json` changes that. If the relay can't be asked, the commit goes through with a warning, as an edit does.
- **Pre-push** keeps the integration and default branches, on every remote: no deletion, no overwriting, and nothing else without a token that the relay takes. If the relay can't be asked, those stay closed. Other branches aren't its business, and neither is a push to this very repo (`git push . a:b`).
- **`crewlatch doctor` asks git to run each hook**, with a variable set that makes the guard answer and stop. Our lines end the hook there in any case, so a guard that can't answer never leads to the person's own hooks. Lines of another version aren't asked; doctor says that they are old.
- **`git push --no-verify` is a person's way past**, for taking the integration branch to `main`, for example. The hook says so to people, and not to an agent.

**Who is an agent:** a command with `CLAUDE_CODE_SESSION_ID` in its environment, which Claude Code gives its shell commands, those typed with `!` included (F68). `CLAUDECODE` isn't used, because IDE terminals may have it. The local process writes down which agent a session is, under `<git-common-dir>/crewlatch/sessions/`, because a shell command doesn't know the plugin's data folder (F45).

**`crewlatch tasks publish`** puts `tasks.yaml` and `.crewlatch.json` on the integration branch, as one commit on top of what is there. It is made beside the checkout, which stays as it is, and pushed as a fast-forward.
- **This approves commands for everyone's machines (A10), so only a person can do it.** The command refuses inside a Claude Code session before it reads anything, with no option to override. The Bash hook refuses it too, even in a turn that began with `/crewlatch:tasks publish`, which only prints the command to run. It prints each new or changed command before it pushes, and also which tasks go and which other settings change.
- Git and ssh may ask the person for a password. Everywhere else git gets no terminal.
- If a teammate changed the file meanwhile, both changes are combined. What they start from is the version that this clone's copy was made from: what git has staged, the last publish from here (`crewlatch/published.json`), or where the branch started, whichever is newest. If that can't be done, or gives a file that isn't valid, it refuses; `--replace` takes yours.
- If origin has no integration branch yet, it is made from the local one.
- It may push while a merge runs. That merge sees the branch move and starts again.

**Settings from another version.** A team doesn't update all at once, so a setting in `.crewlatch.json` that a version doesn't know no longer turns Crewlatch off there. It is left out, and `doctor` and the merge name it. Only `tasks publish` refuses one that is new or changed, because a typo such as `tset_cmd` would switch a check off unseen. What is sent to the relay stays strict.

**Overlapping branches.** The relay tells whoever leases a merged file (`rebase_needed`), but doesn't know what is on a branch. So each local process compares the merged files with its own tasks' branches (`local/src/overlap.ts`), and tells Claude once, in one line, with the rebase to run. Git is asked once per branch, however many merges there were while the connection was down. Files that it leases are left out, because the relay has written about those.

**No new dependency.**

## Consequences
- **The guard stops accidents, not intent.** `--no-verify` gets past it, and so does a script that reads your credentials file or clears `CLAUDE_CODE_SESSION_ID`. Branch protection on the git host is the real lock.
- The guard is per clone and optional. Without it a merge works the same, and nothing checks other pushes but the Bash hook.
- A rebased task branch no longer matches what was pushed for it, and force-pushing stays blocked. Whoever gives such a task up pushes it as `task/<id>-2` and says so in the note.
- Claude can still edit files while its checks run. The skill says not to, and a commit or a branch switch in that time is noticed; an uncommitted edit isn't.
- Everybody waits while one merge tests. That is what makes "tested on top of what is there" true, and the test limit is the longest anyone holds it up.
- `rebase_needed` covers the first 1,000 files of a merge.
- A file that is meant to have a conflict marker at the start of a line, as in a test about conflicts, can't land that way.
- A hook in another language that needs the files beside it doesn't find them from `before-crewlatch/`.
- Versions from before this phase refuse a `.crewlatch.json` with a `guard` setting. None was released, but anyone with such a build has to update before that setting is published.
- **Not confirmed:** git older than 2.50.1, on which none of this ran; and the lockfile commands for classic Yarn, uv and Go, which are only printed, never run.
