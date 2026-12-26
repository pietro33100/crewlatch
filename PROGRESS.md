# Progress

## Current phase
**Phase 8: hardening and the v0.1 release. Built and reviewed. CI is green, `main` is at it, and the repository is public since 2026-12-26. Nothing is on npm yet.** Branch `phase-8`, from `phase-7`. What comes next needs your OK, step by step: see Next.

## Phase 8 (2026-12-25)
Someone without this checkout can install Crewlatch, and set a repository up without typing a git command. ADR 0016 records how it is delivered; A21 the changes to the spec; `docs/security.md` the security review.

**Built:**
- **One npm package, `crewlatch`,** that is both the plugin and the command, and a marketplace entry that points to it. 25 files, 1.1 MB, no dependencies, with the licences of the twelve packages bundled in it.
- **`room create` and `join` do the git work and install the plugin,** each step after a yes. `tasks publish` settles this clone's copies the same way. Claude and scripts get the commands printed instead.
- **`crewlatch members`, `members remove` and `invite --cancel`.** The relay could do this all along, and no command did.
- **`doctor` looks at the installed plugin:** whether it is on here, and whether it and the command have different versions.
- **`pnpm demo --release`:** §11's acceptance with two real sessions, on the packed package.
- **README, CHANGELOG, CONTRIBUTING, SECURITY** and `examples/tasks.yaml`. The install test takes its commands from the README, the one that takes the plugin out included. After the report, the README got real output, a diagram, a table of commands and a section on taking it out, and `.github` got templates for issues and pull requests. There is no code of conduct, because it needs an address to write to.
- **`release.yml`,** started by hand. It hands a version in to npm, and a person approves it with a second factor. No token is stored.
- No new dependency.

**Acceptance** (spec §11), by `pnpm demo --release`. Each session gets one prompt; the checks read git, the relay's log, the hooks' records and what the hooks told Claude:

| Point | Checked | Sonnet | Haiku |
|---|---|---|---|
| Both agents claim work | Claims by two agents | 5 of 5 | 10 of 10 |
| A blocked edit, handled without help | An edit was refused, nobody typed anything, and the file has both changes in the end | 5 of 5 | **6 of 10** |
| A contract published and used | By one person's agent, used in the code of the other's | 5 of 5 | 8 of 10, see below |
| All land through the merge slot | Four merges, one line of history, no other push | 5 of 5 | 10 of 10 |
| Nobody runs git, the tests pass | The plan's own tests, in a new clone | 5 of 5 | 10 of 10 |

- **Haiku often asks for the lease before it edits.** Then it is refused that, and there's no edit to refuse. The two agents settle it in the same way. As the plan foresaw, Sonnet was tried next, and it is the default now. A run takes one to four minutes: about $0.37 with Sonnet, $0.04 with Haiku.
- The two missing contracts were the check's fault: it looked for a call and not for the import. That is corrected, but those runs weren't done again.
- **The example plan was changed four times after looking at runs,** and these rates belong to the last version only. The versions before it passed 7 of 7 (but the contract never went from one person to the other, and nothing checked that), 2 of 5 (comments in the plan told the agents that they would be blocked), 2 of 5 (one task said that it needs the shared file, so agents asked first) and 5 of 5 (the contract could again stay with one person).
- In all 37 runs since the example project was fixed, the four tasks landed, the history was straight and the tests passed.

**Security review** (`docs/security.md`): every §12 requirement has a test now. Six things found and fixed:
- nobody could be removed from a room, nor an invite ended;
- one member could take all 256 connections of a room, and keep out the admin who would remove them (the review found that the first fix wasn't enough);
- on Windows, a `git.exe` in the repo would have run instead of git;
- the stand-in API of `doctor --probe` answered web pages;
- the check on Claude's commands missed some ways to start ours, such as `npx crewlatch@^0.1`;
- leases could grow a room's state to about 50 MB. A21's limit keeps them to about 5.
- None of the 263 packages in the lockfile has a known vulnerability in npm's advisories (2026-12-25).

**Tests:** 1,207 in 98 files, plus 2 that are skipped on this machine, and 42 contract tests on the real Claude Code 2.1.358 (2 more run only on Windows).
- Coverage (lines): 93.1% overall, core over 99%.
- Property tests pass with 2,000 runs each. Both smoke checks, `claude plugin validate --strict` and `pnpm demo --auto` pass.
- **The README's quickstart, word for word,** in a clean home with an npm stand-in: it works, with 6 seconds of commands, eight answers (npx's one included) and no git command. The plan came from `examples/tasks.yaml`, since `/crewlatch:plan` needs a real model. It showed that npx asked about the download twice; fixed (F83).
- **Teeth check:** 42 planted bugs. Three got through: two have a test now, and one changed nothing, because a second check covers it.
- **CI's first run** (2026-12-25, `602e625`): Windows passed on Node 24 and 26, the code that starts git and node by their full path included, with 1,181 tests and 29 contract tests; Docker passed too. On Ubuntu two tests failed because of what they expected of the machine. One took the user name `runner` for a person's, and one waited for a question that npx doesn't ask in CI. Both were reproduced here and corrected. **The second run** (2026-12-26, `ee3b77d`) passed on all seven jobs, and so did the run on `main`.
- `release.yml` has never run.

**History scan before going public** (every file version on every branch, all commit messages and authors): no keys, tokens, private addresses, email addresses of yours, or home folders. Your first name is in three files (`docs/DESIGN.md`, `docs/MASTER_PROMPT.md` and a test), and the computer model in two. Every commit is by `pietro33100` with GitHub's no-reply address. The old branches `phase-0` to `phase-7` and the past Actions logs become public with the repository.

**Tests changed to new behaviour** (not weakened):
- The relay's test of its 256 connections uses three members now, because one may have only 100. A new test covers that limit.
- The speed test's room respects the new limit on leased patterns.
- The install test begins with the README's own commands, npx's question included.
- `clean.test.ts` also expects the data of a second clone to go.
- The tests of the plugin's installation begin with a room whose file is pushed, because `join` now offers that push again after a "no".
- Two test commands that waited forever now end by themselves. Runs that were cut short had left some behind.

**Review** (a fresh reviewer subagent, against the acceptance criteria): no blocker, seven major findings and nine minor ones. Fixed, with 13 tests that didn't exist before:
- **A removed member could come straight back** with the invite they first joined with, although we said they couldn't. `members remove` now lists the open invites and offers to end them.
- **One person could still lock the admin out,** by joining three times. 24 connections are now kept for admins.
- **`tasks publish` replaced edits made while its question was open.** It now looks again first, and `room create` does the same.
- **Switching branches overwrote files that git ignores,** such as `.env`. It now refuses.
- **`room create` pushed the person's own commits past their pre-push hook.** The hook now runs if commits of theirs go along.
- **A local `hack/main` that had gone its own way** gave wrong messages, and `join` couldn't finish. Nothing is switched now, and the message says how to get out of it.
- **After Ctrl-C at a question nothing said how to go on.** `join` now takes up what is left.
- Smaller: the demo only checked that an agent was told of the other's contract, and now checks that its code imports it; two missing release steps; `crewlatch.cmd` and a `node.exe` in the repo.

Not done as proposed:
- **`npx` in a hostile repository** runs that repository's own `crewlatch` or registry before any code of ours, so skipping folders on the PATH wouldn't help. It is documented, with a global install as the way out.
- The reminder about an unpublished contract was said to lead to a refusal. Through our tool it doesn't; a test shows it.
- Claude could give itself a terminal and a clean environment, and then answer `join`'s questions. That is the known limit of reading commands.

20 more bugs planted in these fixes: 15 caught at once, four after new tests, and one changed nothing.

## Phase 7 (2026-12-25)
A team can host the relay itself: one process, one folder, the same engine and the same tests as on Cloudflare. ADR 0015 records the design.

**Built:**
- **`packages/relay-node`:** Phase 2's engine on `node:http`, `ws` and one SQLite file per room, bundled into one file of 1 MB.
- **`crewlatch relay dev` runs it from the plugin alone.** No wrangler, no checkout. `room create` finds its secret by itself.
- **One set of HTTP rules** for both relays (`engine/http.ts`), moved out of the Worker.
- **A Dockerfile and a CI job** that builds the image, checks it end to end and replaces its container on the way.
- **`docs/self-host.md`**, and a cost note from measured counts.
- New dependency: `ws` 8.23.4, in `relay.js` only.

**Acceptance:**

| Point | Holds |
|---|---|
| The Phase 2 suite passes against both relays | The same 20 tests, in one place, on workerd and on a real Node server with real files |
| Phase 2's criteria hold for Node | 50 agents and one winner; one winner for overlapping leases; resume without loss or repeat; abandonment on time; three `kill -9` under load with every confirmed command still there, once |
| A cost note for 48 h and four agents, from measured counts | `docs/cost-cloudflare.md`: within the Free plan's daily limits, so it costs nothing. The tightest is duration, at most 83% if the room never sleeps; rows written are at 22%. Commands per turn and per task are measured; how many of those a team has in 48 hours is a guess, and the note says so |

**Tests:** 1,123 pass and 1 is skipped (Windows only); lines covered: core 100%, relay-node 94%. 40 contract tests pass with Claude Code 2.1.358, run beside the coverage run, and 2 are skipped (the halves without a terminal, as before). The property tests pass with 2,000 runs. The end-to-end check passes on both built relays. By hand, from a copy of the plugin outside the checkout: `relay dev`, `room create`, a stop, a `kill -9`, and `join` from a second clone.

**Measured** (MacBook Air M3, Node 24.18, 50 agents, client and relay on one machine):

| | Result | Limit |
|---|---|---|
| A command until its reply | p50 6.4 ms, p99 9.2 ms, each on the disk before the reply | 150 ms |
| A command until each agent has the event | p50 5.8 ms, p99 10.6 ms | 200 ms |
| Another room's reply while a room with 500 full tasks writes its snapshot | 62 ms at worst | |
| `pnpm demo --auto` with haiku | 28 commands and 49 events for four sessions and two tasks | |

**Review:** a fresh reviewer found all three points met, no blocker, one major bug and nine minor ones. All ten are fixed, each except the Docker health check with a test that failed first:
- **Major, on both relays:** an agent that left while the disk was full stayed online, and its task stayed claimed, for good. That it left couldn't be stored, and nothing tried again.
- **Minor:** a room on a failing disk was opened again every second; rooms that couldn't be opened weren't logged; `127.1` as the address switched off the check of `Host` and `Origin`; a room file emptied by a broken restore was deleted together with its log; half an upgrade request got a 500; a create secret with spaces was accepted and then never matched; `room create` insisted on `relay dev`'s secret for any relay on this machine; anyone who knew a large room's id could make the relay open it over and over; the image's health check ignored the port setting.
- **Docs:** the cost note's summary named the wrong limit as the tightest, and `docker restart` doesn't pick up a new secret.
- Ten of the reviewer's 16 planted bugs went unnoticed by our tests. All but one are caught now. That one, a rollback that SQLite has already done by itself, changes nothing that anybody could see.

**CI, first run:** Ubuntu, both contract jobs and the Docker job passed at once. On Windows one test failed, on Node 24 and 26: "a client that stops reading is dropped" also dropped the client that does read. Its limit of 200 KB was smaller than one import's events, and Windows sends nothing before the relay is done with a command. The limit in the test is 1 MB now. The relay didn't change: its own limit is three times the most that a healthy client is ever sent at once.

**Tests changed to new behaviour** (not weakened):
- `relay dev` used to ask for a checkout, and a test said so. It doesn't any more, and `cli/test/relay-dev.test.ts` tests the real thing.
- Phase 2's acceptance, limits, time and HTTP tests moved to `relay-cloudflare/test/harness/suite/`. The assertions are the same. Where the runtimes differ (the text in the reply to a close), each target states its own exact value.
- The contract tests and the demo run on the Node relay, because that is what `relay dev` is now. The plugin's integration tests stay on workerd.
- In the demo, the interactive session may use git like the others. In the first run haiku looked at its own diff there and waited at a permission prompt, and three checks failed.
- The vitest project `relay-node` is now the new package. The engine's tests are `relay-engine`.

## Phase 6 (2026-12-24)
Finished work now lands: one task at a time, rebased and tested on top of what is there. ADR 0014 records the design; A20 the changes to the spec.

**Built:**
- **`crewlatch merge <task>`** waits for the slot, rebases, runs `test_cmd` and `done_when`, pushes and reports. Exit codes: 0 merged, 1 turned back, 3 still in line, 4 a conflict. Running it again goes on after a conflict, and `--abort` undoes it and tells the other author.
- **`crewlatch guard install`/`uninstall`:** a pre-commit hook for files that others hold (agents are stopped, people warned) and a pre-push hook that keeps the integration and default branches for merges. Existing hooks and husky go on working.
- **`crewlatch tasks publish`** puts `tasks.yaml` and `.crewlatch.json` on the integration branch. This approves the commands that merges run, so only a person can do it: the command and the Bash hook both refuse Claude, and a merge refuses a task that changes either file.
- **A one-time push token** from the relay, for one commit of the slot's holder. The relay keeps only a hash.
- **Agents hear of merges that overlap their branch**, and `submit` answers with the full merge command. `doctor` checks that git really runs the guard.
- No new dependency.

**Acceptance** (spec §11), on temporary repos with a bare remote:

| Point | Holds |
|---|---|
| Clean merge | Two at once land in order, in a straight history. Dependents become ready |
| Conflict bounced to its author | Resolved and landed, aborted, or run out of time: the slot is free each time |
| Failing test bounced | Nothing is pushed. The room hears which check failed, never its output |
| Rejected push | It rebases and tests again. After a crash between push and report, the next run only reports |
| No way to force-push | Every git command of the merge tests is recorded and checked, and origin only moves forwards. The guard refuses `--force`, `+`, deletions and aliases |
| Warnings on human commits | A person is warned, an agent stopped. Also with husky, older hooks, a linked worktree, and no relay |

The real Claude Code lands its tasks with the real `crewlatch merge` in the contract tests, and can't publish, whatever the person typed.

**Tests:** 1,032 in 80 files, plus 1 that runs only on Windows, and 42 contract tests on the real Claude Code 2.1.358 (2 of them only on Windows).
- Coverage (lines): 92.5% overall, core over 99%, `cli/src/merge` 96%, `cli/src/guard` 99%, `cli/src/tasks` 99%.
- Property tests pass with 2,000 runs each. The smoke check now issues a push token and uses it.
- **CI** (Ubuntu and Windows, Node 24 and 26, and the contract tests on Claude Code 2.1.355) passed on its second run. In the first, seven tests failed on Windows, all because of what they expected: `crewlatch` where Windows has `crewlatch.cmd` (six), and a file's exact line ends (one). There, 1,007 tests pass and 26 are skipped, and the real Claude Code lands its tasks through `crewlatch merge` as well.
- **Teeth check:** 63 planted bugs, then 42 more in what the review changed. 13 and 3 survived at first, and one of those 3 was planted wrongly and done again. The first round was then repeated on the reviewed code. One more survived, which showed that no test merged a branch from before its plan was published; now one does. The tests catch all of them.
- Side by side with the contract tests, on a machine at a load of 72, four CLI tests ran into their 20 s limit and two contract tests failed: one looked a moment too early, and one didn't know one of our own warnings. See "Tests changed".

**Measured** (macOS, Node 24.18, git 2.50.1):

| | Result | Limit |
|---|---|---|
| 7 tools and the instructions | about 960 tokens | 2,000 |
| A commit through the guard | about 210 ms (the reviewer's figure, on a loaded machine) | |
| `pnpm demo --auto` with haiku, two merges in it | passes in 1:18 | |

**Review** (a fresh reviewer subagent, against the acceptance criteria): it said "not ready", with one blocker and nine major findings. All are fixed, each with a test that failed first (35 tests in all):
- **Blocker: a task could approve commands for everyone.** A task branch that changed `test_cmd` landed under the old check, and the new command then ran for the next person. Both files are now refused in a merge.
- **What landed could differ from what was tested, or from what it should be:** merge commits, conflict markers that the author had added by hand, submodules left at their old commit, and untracked files that git was set not to show.
- **The room could choose which branch the commands come from.** It now has to agree with `.crewlatch.json`.
- **`tasks publish` could take a teammate's tasks out again**, one publish after combining both versions. It now says which tasks go.
- **The pre-push guard missed a push whose source has a space in it**, forced ones included.
- **Existing hooks that look at their own name** stopped doing anything.
- **A merge could stay open** for as long as something that a check had started, and a landed task could become impossible to report.
- Smaller: no way out of a rebase when its task or the relay had gone; a rebase that can't be signed looked like a conflict without files; thousands of git commands to find whose change it was; a `.git/hooks` that is a link to a shared folder; personal commands inside `tmux` or `ssh`; and git couldn't ask a person for a password in `tasks publish`.

**Ultrareview** (2026-12-24, `phase-6` against `main`): seven findings, three normal and four small. All were real and are fixed, each with a test that failed first. 21 more bugs planted in the fixes; one got through at first, and its test now exists.
- **`crewlatch doctor` could start your own hooks** when the guard was broken, which is when one runs it. Our lines in the hook now end it there. The review missed one way in: the guard's script being gone altogether.
- **A package manager that hangs could hold the merge slot for good** while a lockfile was written, and Ctrl-C did nothing. It now gets 3 minutes and 5 seconds, and stopping the merge ends it.
- **A setting from a newer version turned Crewlatch off** for teammates who hadn't updated. It is now left out and named. `tasks publish` refuses settings it doesn't know, so that a typo doesn't pass.
- **After a check that leaves files behind, the next merge said to commit them.** The merge now names such files when the check ends, and says to ignore them. The review proposed to let the next run pass over them. It still stops there: a file that is tested and doesn't land may be one that the author forgot.
- **A relay from before this phase looked like a lost slot**, and the slot stayed taken. The merge now says that the relay is too old, and gives the slot back.
- **A check that crashed or was killed** was reported as one that couldn't be run.
- **After a lost connection git was asked once per missed merge** what is on a branch; now once per branch.

**Tests changed to new behaviour** (not weakened):
- The nine tests on how `tasks check` told a person to commit the finish conditions went with that advice. The tests of `tasks publish` take their place.
- In the contract tests the stand-in that reported merges is gone; `crewlatch merge` does it.
- `submit` answers with the merge command, and its test expects that.
- A task branch that changes its own checks used to be merged under the committed ones. Now it is refused, and the test says so.
- Old hooks are kept in `before-crewlatch/`, no longer as `pre-commit.before-crewlatch`.
- The CLI's tests may take 60 s instead of 20, like core's and the relay's. Alone, the slowest takes 5 s.
- The contract test for a server that dies during a hook call also accepts the "hooks aren't reaching the server" warning. Claude gets that one if the replacement is slow to start. The warning now says to reconnect first.
- For Windows, three CLI tests and the contract tests' script take `crewlatch.cmd` and that system's line ends too. The contract test with six tasks may take 150 s instead of 90, for six real merges; it took 18 s there.

## Phase 5 (2026-12-22)
A team can plan work in `tasks.yaml`, approve it, and have agents work through it in the right order. ADR 0013 records the design; A19 the changes to the spec.

**Built:**
- **`crewlatch tasks`** (the board), **`tasks check`, `import [--approve]`, `export` and `cancel`**, and **`pause`/`resume`**. Problems in the file are told by line, task and field.
- **`/crewlatch:tasks`, `plan`, `pause` and `resume`.** `plan` drafts `tasks.yaml`, checks it, shows it and stops.
- **Only a person can start** an import, a cancel, a pause or a resume, by typing the slash command. An agent can never make an invite; before, it could.
- **Claiming makes `task/<id>`** from the newest integration branch, or from what an earlier claimant pushed. It never switches to it.
- **The nudge:** when a task of an agent's is merged, the end of the turn points it to the next one, until nothing is ready.
- **Contracts are followed through the task**, with nothing to subscribe to.
- **`as` on `cmd` frames**: a member's connection may act for one of that member's agents. Phase 6 needs it; now only tests use it.
- New dependency: `yaml` 2.9.1, in `cli.js` only.

**Acceptance** (spec §11): two simulated agents and one real Claude Code session claim a six-task graph in a valid order. The session goes on by itself twice, once to a task that had to wait for two others. The model is scripted, and the test stands in for Phase 6's merge.

**Tests:** 918 in 69 files, plus 1 that runs only on Windows, and 41 contract tests on the real Claude Code 2.1.356 (2 of them only on Windows).
- Coverage (lines): 91.7% overall, core over 99%, `packages/local` 97%, `cli/src/tasks` 99%.
- Both suites also pass side by side. Property tests pass with 2,000 runs each.
- `pnpm demo --auto` passes with haiku, and now imports its tasks from a `tasks.yaml`. The slowest edit check took 10 ms, and an urgent message woke an idle session in 44 ms.
- **CI** (Ubuntu and Windows, Node 24 and 26, and the contract tests on Claude Code 2.1.355) passed on its first run. On the second, two tests ran out of time on a slow Windows machine; see "Tests changed". On the third, a property test found a real bug: `tasks export` dropped the spaces from a text of only spaces and line breaks, so importing it again showed a change. Fixed. All five of this phase's contract tests ran on Windows, the acceptance test included.
- **Teeth check:** 66 planted bugs. Four survived at first, and one of those changed nothing, so the option it removed is gone. The tests now catch the rest.

**Measured** (macOS, Node 24.18, Claude Code 2.1.356):

| | Result | Limit |
|---|---|---|
| 7 tools and the instructions | about 950 tokens | 2,000 |
| The nudge | 161 characters; 271 with the longest ids | 300 |
| Added at the end of a turn without a nudge | nothing | nothing |
| One real `/crewlatch:plan` with haiku | 60 s, $0.014; a plan that passes `tasks check`, nothing imported | |

**Review** (a fresh reviewer subagent, against the acceptance criteria): acceptance and the approved decisions hold. Fixed, each with a test that failed first:
- **`check` and `import` refused plans that the relay accepts**, when a task depends on one that only the room has.
- **The git steps for `tasks.yaml` could commit it to the wrong branch**, or be refused by a newer origin. They are one chain now, and say when to move the file aside first.
- **Windows paths got past the guards** on pushes and on personal commands. So did `pwsh -c`, and another `claude` given our slash command as its prompt.
- **The claim's answer could be wrong**: about what an existing branch lacks, a branch in another worktree, a failed fetch, or a repo without `origin`. Two claims at once could make origin look unreachable.
- **The nudge could land in another conversation.** A merge is now forgotten at `/clear`, `/resume` and a fork.
- Smaller: password helpers could open a window; git could outlive a session that ended during a fetch; a repeated Stop lost the nudge; `plan` suggested a setting that nobody can change.
- Ten of the reviewer's planted bugs had survived our tests.

**Tests changed to new behaviour** (not weakened):
- The gate's tests are in three files instead of one, the same 17.
- The git steps are pasted as one chain. An unknown dependency is a problem only with the room known, and a warning without it.
- The nudge tests send `stop_hook_active` as Claude Code does.
- One time limit is now in CPU time, like the push guard's: beside the contract tests it had waited 9 s for 0.7 s of work. The limit is the same.
- The push guard's 1 MB line may take 3.6 s of CPU time instead of 0.9 s, because it is four times as long as the other inputs; a new 250 KB line has the 0.9 s. The guard itself is about 30% faster on it, and now knows `bash.exe -c`.
- The bundle test waits up to 10 s, not 1 s, for the room to hear that a session ended. In a simulation the relay noticed a close, a cut and a reset within 10 ms, so nothing is lost there; only macOS was tried.

## Phase 4 (2026-12-22)
Agents can now write to each other, and an urgent message reaches an agent by itself. ADR 0012 records the design; A17 and A18 the changes to the spec.

**Built:**
- **`send`, `inbox` and `contract`**, which makes seven tools. Messages that concern an agent come with its next prompt; urgent ones after its next tool call, or by waking its idle session.
- **Loop guards** (A18): limits per sender, on repeats, on threads without a person, per turn, and on wakes. Core enforces them for every relay.
- **`/crewlatch:say` and `crewlatch say`**, for people. An agent can't use them by itself.
- **The edit gate waits up to 5 s** instead of 1 s (A17). An edit that still goes unchecked is named to Claude in one line, checked again later, and counted.
- **`crewlatch doctor --stats`**: edits checked, refused and unchecked by reason, hook times, characters added to the context, messages and wakes; per repo and per session.
- **U4**, a fourth behaviour of Claude Code that we rely on and its docs don't promise: a wake starts a turn that we recognise. Checked like U1–U3.
- **`pnpm demo --clean`**, and a message step in the demo.

**Tests:** 800 in 60 files, plus 1 that runs only on Windows, and 36 contract tests on the real Claude Code (2 of them only on Windows). All pass, with the two suites running side by side. Coverage by lines: core 99.8% or more, `local` 96%, everything 91%.
- Property tests at `FC_NUM_RUNS=2000` pass. They first found a gap in our own test walk: its new step ran four commands, and the checks saw only the last. A step is now one command at most.
- `pnpm demo --auto` passes with haiku, message step included.
- **Teeth check:** 60 planted bugs. Each is now caught by a test, except one that changes nothing.
- **CI** (Ubuntu and Windows, Node 24 and 26, and the contract tests on both) passes. Its first run found that `pnpm demo --clean` didn't work on Windows: it couldn't start a `claude` that npm had installed, and it would have missed the folder-trust entries (F64). Both are fixed. `pnpm demo` had the first problem too. That fix hasn't been run on Windows, because the demo needs a login.

**Measured** (macOS, Node 24.18, Claude Code 2.1.355 and 2.1.356):

| | Result | Limit |
|---|---|---|
| Urgent message to the model's request, idle session | 51–66 ms; 0.4–1.4 s with the whole test suite running beside it | 2 s |
| Normal and low messages to an idle session | no wake, no request | none |
| Two real Claude Codes that answer everything, urgently | silent after 7 messages: one a person asked for, 6 on their own | |
| 7 tools and the instructions | about 940 tokens | 2,000 |
| Server frozen for 2 s during an edit | still refused | |
| Server frozen for 5.8 s | the edit goes on; Claude is told who holds the file, and it is counted | |

**Review** (a fresh reviewer subagent, against the acceptance criteria): five of six passed. Fixed, each with a test that failed first:
- **In `open` rooms, edits counted as checked while the relay was away** (the failed criterion).
- **Messages could be lost**: to a person who came back in a new session, and to whoever held a file or task but gave it up before reading. The second kind could also reach the wrong agent.
- **Two agents that wrote to each other by their people's names were never stopped by the thread limit**, only by the cap on wakes.
- Task titles, goals and notes weren't defused as messages are, and invisible or look-alike characters got past it.
- A process that another one had replaced overwrote its successor's record, so messages came twice.
- Seven of the reviewer's 13 planted bugs had survived our tests.
- Smaller: `crewlatch say` through `pnpm exec` and others, a prompt that starts with a tag, half an emoji, one's own words coming back.

**Found and fixed while testing:**
- **`crewlatch` isn't always on the PATH** of Claude's shell (F62): if `~/.zshrc` fails or takes over 10 s, Claude Code leaves out every plugin's `bin/`. `say` and `join` now give the full path too. **Phase 6's `crewlatch merge` must do the same.**
- An agent could speak as its person if the plugin's path had a space in it.
- After a hang, the hook that names an unchecked file could overrun its own limit, so Claude heard one step late.

**Tests changed to new behaviour** (not weakened):
- core: the 1,000-message ring test advances its clock (rate limit); `inv9`, `hardening`, `walk-coverage` and the walk generator know the new messages.
- local: the tool list and its budget (4 tools within 1,200 tokens → 7 within 2,000), the deny text (`send`), the gate's two waits, the waiter that stays.
- cli and plugin: four behaviours in doctor (U4), and the bundle tests for the tool list and the waiter.
- `compat.json` started again, because its entries were recorded before U4 existed. It has 2.1.355 on macOS and Linux, and 2.1.356 on macOS.

## Phase 3 (2026-12-22)
The plugin connects Claude Code to the room: an edit of a file another agent has leased is denied. ADR 0011 records the design.

**Built:**
- **`packages/local`**: the plugin's MCP server and hooks. A front on the main thread, which does no network I/O, and the relay client in a worker thread. The lease gate, automatic leases, the push guard, identity, renewal, four tools (`room_status`, `claim_task`, `task_update`, `lease`), the outgoing scrubber, and the Stop waiter.
- **`packages/plugin`**: manifest, hooks, skill, `/crewlatch:status` and `/crewlatch:join`, the CLI as `bin/crewlatch`, and the bundles.
- **`packages/cli`**: `relay dev`, `room create`, `invite`, `join`, `doctor`.
- **The guard against Claude Code changing under us** (three behaviours its docs don't promise: U1, U2, U3): contract tests on the real `claude`, checks at run time that warn within the turn, and `crewlatch doctor`, which probes versions it doesn't know and exits 1 with a banner if one is broken. The probe and the contract tests run against a local stub: no login, no tokens.
- **CI:** a new job, `contract`, on Ubuntu and Windows with Claude Code pinned to 2.1.355.
- **Docs:** ADR 0011, ADRs 0001, 0002, 0006, 0007 and 0008 updated, DESIGN §3–6, §8 and §12, FACTS F39–F51, `docs/demo.md`, and A16.

**Tests:** 686 in 54 files (core 248, local 277, CLI 44, the bundles as real processes 10, relay 107), plus 20 contract tests, of which one runs only on Windows and six don't run there.
- Coverage (lines): `packages/local` about 96%, its client 95%, core 100%. `cli/src` is at about 87%, `cli/src/probe` at about 12% and `plugin/src` at 0%: those last two run only inside the contract tests and the bundles, which v8 coverage doesn't see.
- The push guard is compared with a real bash and a stand-in git, on the integration branch and on a task branch.
- `pnpm demo --auto` passes: two worktrees and three haiku sessions.
- **Teeth check:** 27 planted bugs, each caught by a test. Ten of the reviewer's 16 survived at first; the tests were strengthened until none did.

**Measured** (macOS, Node 24.18):

| | Result | Limit |
|---|---|---|
| `pre_edit`, 10,000 calls, about 2,000 leases | p50 0.09 ms, p99 0.17 ms | p99 < 30 ms |
| Slowest edit check in the demo, with an automatic lease from the relay | 9 ms | |
| 4 tools and the instructions | about 471 tokens | 1,200 |
| Deny reason in the demo | 149–150 characters | 200 |
| Added to the context when nothing is wrong | nothing | nothing |

**Review** (a fresh reviewer subagent, against the acceptance criteria): seven of eight passed. All findings are fixed, each with a test that failed first:
- **Blocker: a killed server was taken for a goodbye**, so nobody was told that edits were no longer checked. Only stdin closing, or SIGTERM right after SIGINT, is a goodbye now; that is how Claude Code does it (F50).
- `room create`'s printed steps didn't get `.crewlatch.json` to teammates.
- The scrubber refused repos with folders called `home` or `root`.
- The push guard missed `$(git push …)`, `sh -c`, redirections and more.
- After `/branch`, the fork kept acting as the original agent.
- Some of a teammate's text came before its label.
- Releasing one of a lease's patterns released all of them.
- Smaller: dropped notices, file modes and links on settings, a raw invite code in an error, a trace on a closed pipe, a brief lease renewed to 30 min, a file edited right after a release left unleased, a newline in a file name passing the gate.

**Found and fixed after the review**, by running the contract tests under load:
- **A server that dies while a hook is calling it is started again for that one call, then forgotten** (F51). The waiter saw a live process that had once received a hook, and stayed silent. It now asks for this turn's own Stop hook.
- The first prompt lost the room context for good if the relay was slow. A later prompt now brings it.
- Nested `eval` made the push guard slow on hostile input (0.4 s). Nesting is now bounded.
- The demo failed when Claude worded the warning differently. It now looks for the two facts, not for a phrase.

**Found and fixed by CI**, on its first runs with Phase 3:
- **An edit made before the first connection went through unchecked.** On busy runners Claude's first edit beat the relay's welcome. The gate now waits up to 600 ms for the first attempt to connect, and not at all once one has failed.
- **Doctor called every Windows credentials file exposed.** It compared account names from the environment, and took `SYSTEM` and `Administrators` for other people. It now compares account ids, and no token is saved if the folder can't be made private.
- **On a slow machine, doctor called Claude Code broken.** The launch hook hit its 3 s limit, and the U3 check took its silence for a missing `CLAUDE_PID`. The limit is 10 s now, and a `FAIL` for U3 needs evidence.
- The push guard's time test limited the sum of 20 hostile inputs to 2 s; Windows took 2.2 s. Each input now has to stay under the hook's own limit.

**A16, approved and built at the end of the phase:** your next session takes over the automatic leases your last one left, instead of being locked out for up to 30 minutes. `/branch` too. Teammates, sessions that are still open, tasks, and leases asked for are as before.
- Tests first: examples, a property over all patterns, the exact exception to invariant 8, and the gate, the relay engine and the real Claude Code end to end. 14 planted bugs in the rule, all caught.
- **The first version broke invariant 2**, and CI's random walks caught it (`main` hadn't moved). It moved a lease whole, files that weren't asked for included; if the old agent held one of those through a second lease, both agents had it. The plugin leases one file at a time and couldn't have caused it, but core must hold for any client. Now a lease moves only if all of it is asked for. A denser property covers several overlapping leases, and the lease properties are clean at `FC_NUM_RUNS=40000`; the 2,000 used before had missed it.
- The random walks never reached a lease ended by abandonment. They now include the edit gate's own leases, holders leaving, and people asking for what they left, and `walk-coverage.test.ts` requires every way a lease can end.

**Tests changed to new behaviour** (not weakened):
- The push guard's time test measures CPU time, against the same limit. Wall-clock time failed on a busy machine: 1.3 s for work that takes 0.07 s.
- "Switches agents on an edit too" holds its file with a claimed task, not an automatic lease (A16).
- Releasing one of two patterns is refused (was: both released).
- `lease` answers repeat the caller's own patterns, and `claim_task` lists leases after the label.
- Two `room create` tests were replaced by ones that run the printed steps against a bare origin.
- Doctor's banner is expected at the top and the bottom.
- The waiter's tests send a Stop hook for each turn, and accept either of two fixed lines after a crash.
- Two contract tests answer only once our agent is in the room, as a real model's delay allows. Edits before that are tested in `packages/local`.

## Phase 2 (2026-12-20)
Per §15 Q5 this is the spec's Phase 7 relay, built first. It meets the spec's Phase 2 acceptance criteria on workerd, locally, with no Cloudflare account. ADR 0010 records the design.

**Built:**
- **`packages/core` additions** (pure; tests first):
  - `protocol.ts`: zod schemas for the v1 frames (`hello`, `welcome`, `cmd`, `ack`, `err`, `evt`, `part`), the exact ping/pong texts, close codes, frame limits (A15), `chunkFrame`, `settingsHash`, the relay's HTTP bodies and its invite commands;
  - `sql.ts`: the relay schema shared with Phase 7 (`events`, `snapshot`, `snapshot_parts`, `idem`, `tokens`, `invites`, `meta`), text-keyed tables `WITHOUT ROWID`, and `splitText` (snapshot parts that never split a surrogate pair).
- **`packages/relay-cloudflare`** (about 1,600 lines in `src/`; the only runtime dependency is `@crewlatch/core`):
  - `src/engine/`: one room's relay logic, host-neutral, for reuse by the Phase 7 Node relay: storage and boot, sessions, auth and invites, limits, the outbox, alarms, reconcile.
  - `src/room.ts`: the `Room` Durable Object (Hibernation API, SQLite, `ctx.storage.sync()` before any frame that reports a commit).
  - `src/index.ts`: the Worker: `POST /v1/rooms` (needs `ROOM_CREATE_SECRET`, fails closed), `POST /v1/rooms/:room/join`, `GET /v1/rooms/:room/ws`.
  - `scripts/dev.ts` (`pnpm --filter @crewlatch/relay-cloudflare dev`), `scripts/smoke.ts` (`… smoke`), `bench/latency.ts` (`… bench`).
- **Dev dependencies:** wrangler 4.176.0, @cloudflare/vitest-plugin 1.13.0 (workerd 1.20261216.1), fast-check 5.0.1. Justified in ADR 0010.
- **Docs:** ADR 0010; A15; ADR 0005, DESIGN §9 and §11 updated; `docs/research/R6-relay.md` (verified facts, with versions); `docs/cost-cloudflare.md`; `docs/deploy-cloudflare.md` (a guide, not run).

**How the relay gets the time:** `Room.now()` returns `Date.now()`, read once per inbound event before any `await`, so production's frozen clock and local workerd's running one behave alike. Core clamps it to the room's last event time, which is persisted, so a host with a clock behind can't revive an expired lease; step-backs are counted. Tests inject a manual clock: on Node through `Host.now`, on workerd through `TestRoom`, which shares the test's isolate, and fire alarms with `runDurableObjectAlarm`. The production `Room` is also tested on the real clock.

**Tests:** 345 in 36 files (core 239 in 22, relay on Node 80 in 9, relay on workerd 26 in 5).
- **Acceptance, on workerd:**
  - 50 agents claim one task at once: one ack, 49 `conflict`, everyone sees one `task_claimed`;
  - overlapping exclusive leases race: one winner;
  - resume from `last_seq` with no loss or duplicate, in events mode and in snapshot mode (below the log floor);
  - abandonment at the grace period and not 1 ms before;
  - a restart mid-stream: acked work and idem rows survive, retries get the stored outcomes, snapshot plus tail equals live state;
  - an agent whose socket a restart dropped goes offline at the next event; hibernation keeps sockets and identities.
- **A state over 9 MB** (375 tasks at core's field limits) is stored in parts; commands, a restart and a resume keep working on workerd.
- **A15 limits**, on Node and workerd: 16,384 bytes before hello reach the parser and 16,385 close 1009; after hello 1,048,576 are accepted and 1,048,577 are refused with the socket kept; a failed hello keeps the 16 KiB cap; a 1.5 MB snapshot arrives as parts and equals live state.
- **Differential test:** core's random walks run through both `execute()` and the engine's command path, with restarts, snapshots, pruning and clock step-backs; outcomes and states must match after every step. At `FC_NUM_RUNS=2000`: 4,974 restarts, 732 replays, 762 conflicts and 309 step-backs, with snapshots and pruning in every run. This carries core's §6 invariant proofs over to the relay.
- **Cost test:** rows written, rows read and `setAlarm` calls for every operation in the cost note, pinned exactly, plus the snapshot's cost and the reads of a wake from hibernation.
- Coverage (lines): core 99.9%, the engine 97.15%, the Durable Object adapter 93.5%, the Worker 96.9%, all under 90% thresholds. v8 coverage turned out to reach into workerd (R6 corrected). Clean at `FC_NUM_RUNS=2000`.
- **A flake, and its real cause:** a resume test failed about 1 run in 8 locally, and once in CI (run #5, `main`, Windows, Node 24).
  - It was first blamed on `abortAllDurableObjects`, which resets every room in the runtime. The workerd target now resets only the room under test, which is better isolation either way, and test files run in parallel. But the failure came back in CI.
  - The real cause: the room never answered a client's close frame, so every client-initiated close took about 10 s to complete, and the test waited exactly 10 s. `webSocketClose` now replies, closes complete in under 1 ms, and a test checks it (it fails without the fix).
  - This was a relay bug too: real clients' closes would have hung for 10 s.
- **Teeth check** (before the review): ten planted bugs, each caught by the named test and reverted: idem rows not persisted, no reconcile at boot, the clock read twice per event, state booted without `state.clock`, no pre-hello cap, frames sent before `durable()`, no re-arm after a tick, no `evt` to the sender, an agent id reused across members, fan-out in the wrong order.
- **Smoke test against `wrangler dev`:** create (refused without the secret), join by invite, two agents race for one task (one ack, one conflict), wrangler killed and started again on the same state, both resume from `last_seq` with nothing lost and their agent ids kept, and the winner's retried claim returns the stored outcome. All passed.

**Measured** (macOS, Node 24.18, `wrangler dev --local`, 50 agents + 1 CLI, 200 rounds):

| | p50 | p99 | §3 budget (p50) |
|---|---|---|---|
| command → ack | 8.9 ms | 14.7 ms | < 150 ms |
| command → each agent's `evt` | 7.4 ms | 13.8 ms | < 200 ms |
| command → the last agent's `evt` | 9.5 ms | 15.3 ms | |

These are local: production adds the network round trip. Rows written: 2 per state-changing command, 0 per retry, 1 per refusal, 0 rows (plus one `setAlarm`) per idle liveness sweep. Rows read: 1 per command, and 12 plus one per event since the last snapshot each time the room wakes from hibernation. A 48-hour, four-agent hackathon at one command per agent per 30 s fits the Workers Free plan (about half its rows written, about 5% of its rows read); heavy use (one per 10 s) needs Paid, which is $5 with no overage (`docs/cost-cloudflare.md`). The command rates are assumptions until Phase 3 agents run.

**Review** (a fresh reviewer subagent, against the acceptance criteria): every criterion passed, with two blockers and several smaller problems. Each fix has a regression test written first (`test/node/hardening.test.ts`; 11 of its 13 tests failed before the fixes):
- **Blocker: a revoked admin's invites kept working.** A revoked admin could rejoin through an admin invite made earlier and revoke the others. Now `member_revoke`'s commit revokes that member's invites, and `join` refuses an invite whose creator is revoked.
- **Blocker: a snapshot over the 8 MB row limit wedged the room.** Core's limits allow a 14 MB state; once its snapshot fell due, every commit threw `SQLITE_TOOBIG`, forever. Snapshots are now stored in parts of at most 1.5 MB, and a 9 MB room round-trips on workerd.
- A failed commit left the client waiting forever. It now gets `err internal` with a fixed message (and the Worker a fixed 500), and nothing changes.
- 32 silent sockets could lock a room for anyone who knows its id. Now a newcomer closes the oldest waiting socket, and the alarm closes a socket exactly at its 10 s hello deadline.
- A socket closing while its hello was being checked left its agent online forever. Seen on the Node host only; now covered.
- Pruning scanned whole tables, and `MIN` with `MAX` scanned the log on every resume, all billed as rows read. Pruning now reads by key range, the log floor is a `MIN` lookup, and idem rows are pruned once a day (which also stops refusals piling up without snapshots). Rows read are now measured.
- The engine's own ping branch didn't count as hearing from a socket (Phase 7 hosts). Also: a reconnect now commits before closing the agent's older socket.
- Weak tests strengthened:
  - the unset-secret test really sends a valid bearer;
  - the restart test checks every in-flight reply against its retry, and the booted state against the pre-restart state;
  - the abandonment test follows the alarms the room actually arms;
  - the 100-invite cap is tested;
  - `SimAgent` rejects a stale snapshot.
- Doc fixes: R6's coverage note and canary references, the deploy guide's undefined `$SECRET`, close code 1000 (clients send it, the relay doesn't), and "non-core" errors in the alarm (it catches all).
- **Tests changed to the new behaviour** (not weakened): "refuses the 33rd unauthenticated socket" became "a 33rd closes the oldest"; two alarm tests now expect the hello deadline to come first; two snapshot readers read parts; the cost test was rewritten to pin every row of the note.

**Found and fixed along the way:**
- A TEXT primary key in a rowid table costs 2 rows written per insert (measured): the text-keyed tables are now `WITHOUT ROWID`, which brought a command from 3 rows to 2.
- Command ids collided in the bench because every client shared the admin's token; idempotency is per member, so ids must be unique per member (see Next).
- wrangler's banner runs an npm update check; the scripts set `WRANGLER_HIDE_BANNER=true` and `WRANGLER_SEND_METRICS=false`.
- A flaky core property test (the generated input could be a substring of a fixed message) now asserts the message is one of the fixed set, which is stronger.

## Phase 1 (2026-12-19)
**Built:**
- **Workspace:**
  - pnpm 12.30.1 via corepack;
  - TypeScript 7.1.2, strict, with `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`;
  - Biome 2.6.11 for lint and format;
  - vitest 5.1.2 with v8 coverage, and core's threshold at 90% lines;
  - Apache-2.0 `LICENSE`, SPDX headers and `CLAUDE.md`.
- **CI:** `.github/workflows/ci.yml` runs Ubuntu and `windows-latest` on Node 24 and 26, with actions pinned to SHAs. Its first run (2026-12-20) passed on all four jobs: lint, typecheck, and 214 tests at `FC_NUM_RUNS=500` with 99.89% line coverage.
- **`packages/core`:** a pure engine of about 2,700 lines in `src/`. The only runtime dependency is zod 4.6.7, justified in commit `702c0bb`. It includes:
  - lease patterns (ADR 0007, A9) and the zod schemas;
  - JSON-plain state, events and `foldEvent`/`reduceEvent` as the only writer, plus `replay`;
  - `apply`, with authorization per the DESIGN §9 table;
  - handlers for rooms, members, settings, agents, tasks, leases, the slot, messages, contracts and tick;
  - the scheduler, `checkEdit` (for the gate and the guard), and `nextDeadline` (for the relay alarm);
  - `execute()` idempotency with `idempotency_conflict`, plus per-key helpers for SQLite-backed stores;
  - a lease index for overlap queries, and a clock that never goes back past the last event.
- **Docs:**
  - ADR 0009 records every semantic choice core makes.
  - ADR 0005 and DESIGN §9 now include `idempotency_conflict`.
  - DESIGN §5's gate order is corrected.
  - Amendment A14 is approved and implemented (see Decisions).

**Tests:** 214 tests in 20 files; about 3,600 lines in `test/`.
- One property file per §6 invariant, each with random walks over a small universe in which collisions are common:
  - 3 members and 4 agents;
  - a DAG of 3–8 tasks;
  - overlapping and case-variant paths;
  - short TTLs;
  - every command type, including settings changes, re-imports, a second admin, task-linked leases and replies;
  - garbage commands, impostor and never-seen agents, a clock that steps back, and retries (same and changed payloads).
- Checkers run after every step. Replay is compared strictly, conflict refusals must trace to a live lease, and no result or event may share an object with another.
- `reference.test.ts` checks `overlaps`, `covers` and `within` against brute force over every path of a generated alphabet (as ADR 0007 promised), and the lease index against a naive scan.
- `hardening.test.ts` reproduces each problem the review found.
- `walk-coverage.test.ts` pins a seed and fails if the walks stop reaching any deep state (queue, grant, merge, bounce, abandonment, expiry) or any refusal code.
- Results: line coverage 99.9%, branch coverage 94%. Clean at `FC_NUM_RUNS=2000` (5 s).
- **Teeth check:** I planted one bug per invariant, ten in all, and each made its invariant's tests fail. After the review I planted four more (index without removal, index without ancestor prefixes, no clock clamp, current grace only); each was caught. All were reverted.

**Measured** (macOS, Node 24.18):
- With 1,500 leases and 400 tasks: `apply` with a keyed idempotency store takes 0.37 ms per command (`execute()` with its in-memory store, about 1.3 ms). `checkEdit` has a p99 of 0.002 ms, against the gate's 30 ms budget. Replay of 10,382 events takes 4 ms and equals the live state.
- At the lease cap (1,998 leases of 50 patterns): a scheduler claim over 500 ready tasks takes 2.5 ms, and one acquire 0.65 ms. Before the index, the reviewer measured 5.1 s for 60 tasks.

**Found and fixed along the way:**
- fast-check 5's `fc.assert` returns a Promise. Without `await`, a failing property showed up only as an unhandled rejection while the test stayed green.
  - Every call is now awaited.
  - Biome's `nursery/noFloatingPromises` is an error.
- The first walks were shallow: about 10 steps, with actors unrelated to the tasks they acted on, so they reached no merge or abandonment.
  - Walks are now longer and owner-aware.
  - The coverage test guards against this coming back.

**Review** (a fresh reviewer subagent; no blocker; its own 1,600-walk fuzzer found no invariant failure under a non-decreasing clock). Fixed, each with a regression test:
- A relay clock stepping back could revive an expired lease into a second overlapping exclusive lease (invariant 2). Core now acts at `max(now, last event time)`, and the reducer refuses an event from the past.
- The 50-agent cap was skipped when a known offline agent reconnected.
- State had no bound: unlimited contract placeholders and agent records. Contracts are capped at 200; agent records at 200, with idle offline agents forgotten.
- One agent could take all 2,000 leases, and the overlap scan was quadratic. Each agent now gets at most 500, and overlap goes through an index.
- Lowering `abandon_grace_min` after a disconnect shortened that agent's grace (invariant 8). The deadline at disconnect is now recorded and the later one governs.
- ADR 0007's promised reference model for patterns was missing (now `reference.test.ts`).
- `checkEdit` treated a path ending in `/**` as free; it is now `invalid`.
- Results and events shared objects (message refs, settings, the reorder queue, constant error outcomes).
- The reducer silently ignored an unknown event type; it now throws.
- Walk gaps (settings, re-import, admin revocation, linked leases, new agents) and a loose `toEqual` in the replay check.

Recorded rather than changed: the idempotency key has no agent in it (ADR 0005), so agents of one member must not reuse ids; they send uuid v4. `contract_subscribe` is agent-only (DESIGN §9 corrected), the scheduler's "unblocks" count and the full limits list are now in ADR 0009, and update and bounce notes go up to 1,000 as ADR 0009 says.

## Decisions
- **§15 answers:**
  - Q1: **Crewlatch**, renamed from AgentRoom (DESIGN §16).
  - Q2: Apache-2.0.
  - Q3: Node ≥ 24.15.
  - Q4: native Windows in v0.1, through a CI `windows-latest` job.
  - Q5: Cloudflare first. The DO relay is Phase 2 and the Node relay Phase 7.
  - Q6: warn on human commits.
  - Q7: `hack/main`.
- **Amendments:** A1–A13 are approved, with A10 committed-only and A13 at 30 min.
- **Plan review:** a retry with the same id and a different payload gets `idempotency_conflict` (ADR 0009).
- **A14 (2026-12-20):** `[ ]` and `( )` are literal in lease patterns, for route files such as `app/[id]`, `[...slug]` and `(group)`. `{ }` are refused, with an error that asks for one pattern per path. `*`, `?` and `!` stay refused. A refused pattern's error now names the parser's reason, from a fixed list.
- **GitHub (2026-12-20):** a private repo, `pietro33100/crewlatch`. Before the first push, the history was scanned (no secrets, tokens, session ids, logs or home paths), `.gitignore` gained secrets, `.dev.vars`, `.wrangler/` and logs, and every commit's author and committer were rewritten to the GitHub no-reply address. That rewrite changed every commit id, so ids quoted before 2026-12-20 no longer exist. This repo's `user.email` is now the no-reply address.

- **Phase 2 (2026-12-20):**
  - `crewlatch relay dev` spawns this workspace's pinned wrangler until Phase 7, then runs the Node relay in-process, so the published CLI never carries workerd.
  - Room creation needs the relay's create secret and fails closed without one.
  - A15: 16 KiB inbound frames until hello succeeds (larger closes 1009), 1 MiB after (larger is refused, the socket stays open), outbound frames over 1 MiB as parts.
  - **Snapshot interval: 100 events**, not 500 (ADRs 0003, 0004 and 0010 updated). A wake from hibernation reads 12 rows plus the events since the snapshot: 62 on average instead of 262, for about 1.6 more rows written per 100 events.
  - Workerd tests restart only their own room, and test files run in parallel. The room answers client close frames itself (they took 10 s before).

- **Phase 3 (2026-12-22, approved with the plan):**
  - One identity file per session; paths resolved from the edited file's own git root; the CLI inside the plugin; `PowerShell` beside `Bash` in the guard; the waiter's warnings.
  - The Stop nudge moved from Phase 3 to Phase 5, because it needs merged tasks.
  - Contract tests fail without `claude`; they never skip. CI pins the Claude Code version. There is no scheduled run on the newest version.
  - Tools say `low`, `normal`, `high` and `urgent` instead of the spec's 0–3.
  - A16, option 3: automatic leases without a task pass from your offline sessions to your next one. It is an exception to invariant 8. `main` was approved to move to `phase-3` with it.

- **Phase 4 (2026-12-22, approved with the plan):** A17 (gate limit 5 s, unchecked edits named and counted) and A18 (sending limits, `reply_to`, `say`, no monitor fallback).

- **Phase 6 (2026-12-24, approved with the plan, with two changes):** A20. Only a person runs `tasks publish`, enforced in code and in the Bash hook; and `main` waits for the ultrareview. Later that day: the push of `phase-6` waits for it too.

- **Phase 7 (2026-12-25, approved with the plan):** no HTTPS inside the relay; Docker is tested in CI only; the demo uses your login; old `relay dev` rooms don't move over; nothing is published.

- **Phase 8 (2026-12-25, approved with the plan):** A21. One npm package for the plugin and the command; the repository becomes public with its history; `room create` and `join` do the git work after a yes. Publishing is not part of the phase.

## Next
Each step needs your OK by itself:
1. ~~Push `phase-8`, and move `main` to it~~: done on 2026-12-26 (`95f53db`).
2. ~~Make the repository public~~: done on 2026-12-26, with private vulnerability reporting on. Before that, the history, 42 CI runs' logs and the one pull request were scanned: no secrets, no private addresses.
3. Protect `main` on GitHub (CONTRIBUTING.md). An ultrareview if you want one; only you can start it (`/code-review ultra`).
4. You publish `0.1.0-rc.1` to npm, with your second factor (CONTRIBUTING.md has the commands).
5. Install it for real from GitHub and npm. Then set up trusted publishing, run `release.yml` for `0.1.0`, approve it, and tag it.
6. Optional: deploy the relay to your Cloudflare account and run the smoke check against it.

## Known issues and open items
- **CI notice:** on Windows, `pnpm/action-setup`'s installer prints Node's `DEP0190` deprecation warning (it spawns with `shell: true`). It comes from that third-party action, not from Crewlatch, and is harmless.
- **`gh` lives in `/opt/homebrew/bin`**, which isn't on the PATH of agent shells; call it by full path. Pushes use `gh auth git-credential` as a one-off helper, so the global git config stays unchanged.
- **The clock is clamped only backwards.** A relay clock that jumps forward expires leases, the slot and abandonment early in real time; that is safe for invariant 2 but surprising. Workers have no monotonic clock that survives a move to another host, so a forward jump can't be detected; it shows up later as a counted step-back.
- **Room state is bounded at about 20 MB** (500 full tasks are about 14 MB, and A21's limit keeps leases to about 5), against a Durable Object's 128 MB. It was computed, not measured on Cloudflare.
- **Unauthenticated traffic still costs something.** Anyone who knows a room id (it is in the committed `.crewlatch.json`) can open sockets and send frames. Each costs a billed request, and the runtime accepts messages of up to 32 MiB before the relay's 16 KiB check sees them (unconfirmed whether that can exhaust memory). Cloudflare-level rate limiting is outside Crewlatch.
- **Untestable locally:** production's frozen clock (the read-once rule is what makes local tests representative) and whether the output gate covers `ws.send` (the relay awaits `storage.sync()` before any frame that reports a commit, so it doesn't rely on it).
- **The cost figures assume** production counts rows written as local workerd reports them (UNDOCUMENTED), and that auto-answered pings may be billed as incoming messages.
- **From Phase 7** (ADR 0015, Consequences):
  - The Docker image has run in CI only. There is no Docker on this machine.
  - Nobody has run the relay behind a real proxy or on a real server yet.
  - Windows runs the relay's tests in CI only. There a stop is a kill.
  - There is no command to list or delete rooms. A room is deleted by deleting its files while the relay is stopped.
  - `node:sqlite` is still a release candidate.
  - Rooms made by `relay dev` before this phase stay in wrangler's folder. `pnpm --filter @crewlatch/relay-cloudflare dev` opens them.
- **The lease index** is a per-process cache of 16 rooms. A relay hosting more rooms in one isolate rebuilds the index when it switches; correct, just slower.
- **From Phase 8** (ADR 0016, Consequences):
  - The marketplace entry names a version that npm doesn't have yet, so the README's commands work only after step 4 above. The README says so.
  - Not confirmed until then: the install from the real GitHub and npm, whether a first version with the tag `next` also becomes `latest`, and `release.yml`.
  - `room create` and `join` can't be tested with a person at a terminal on Windows.
  - `npx crewlatch` needs a network, since npm looks for a newer version each time (F83).
- **From Phase 3:**
  - **Windows is only partly tested.** U1, U3, the lease gate and the end of `claude -p` are checked there in CI. There is no pseudo-terminal we can drive, so the U2, crash and `/branch` contract tests don't run on it, and doctor says `NOT CHECKED` for U2. How an interactive session ends there is unknown (F50).
  - **An edit can still go unchecked** if the room takes over 3 s to connect, or our answer over 5 s (A17). Claude is then told which file it was, and it is counted.
  - The push guard doesn't expand variables or aliases, or open scripts. Shell commands can also write files without the gate. The git guard is the backstop for both, where it is installed.
  - The probe types into a real terminal session, so it depends on the wording of Claude Code's first-launch dialogs. If that changes, U2 becomes `NOT CHECKED`, not a false pass.
  - `claude plugin validate` gives one warning: no icon.
- **From Phase 4** (ADR 0012, Consequences):
  - After Esc or an API error an urgent message waits for the next prompt, because no Stop hook runs (F59). `claude -p` can't be woken.
  - After reconnecting in `/mcp`, an idle session can't be woken until its next turn has ended.
  - If our server isn't connected for a whole turn, there is no line per file, only the warning that it isn't running.
  - Prompts from `/loop` count as a person's, so they start the loop guards' counts again.
  - The guard on `crewlatch say` reads the command, as the push guard does. It isn't a sandbox.
  - U4, like U2, can't be tested on Windows.
  - Earlier demos left traces in Claude Code's configuration on this machine; `pnpm demo --clean` lists and removes them.
- **From Phase 6** (ADR 0014, Consequences):
  - **The guard stops accidents, not intent.** `--no-verify`, or a script that reads your credentials file or clears `CLAUDE_CODE_SESSION_ID`, gets past it and past `tasks publish`. Branch protection on the git host is the real lock.
  - The guard is per clone, and optional.
  - **Not tested on Windows:** what a check leaves running there, git and ssh asking for a password in `tasks publish`, hooks that are links or switched off, a run killed between its push and its report, and files with names that Windows doesn't allow. Stopping a package manager that hangs is tested there.
  - Builds from before Phase 6 refuse a `.crewlatch.json` with a `guard` setting. None was released, but anyone on one has to update before that setting is published.
  - A rebased task branch no longer matches what was pushed for it. Whoever gives such a task up pushes it as `task/<id>-2`.
  - The session that claimed a task has to be open when it is merged.
  - An uncommitted edit made while the checks run isn't noticed; a commit or a branch switch is.
  - On Windows, what a check leaves in the background can go on running. Some tests don't run there: links, names with control characters, signing, and git's password prompts.
  - Only git 2.50.1 was tried here. The lockfile commands for classic Yarn, uv and Go are only printed, and weren't checked.
- **From Phase 5** (ADR 0013, Consequences):
  - The guard on personal commands doesn't see scripts or aliases, like the push guard. Its Windows cases are tested as text, not in a real PowerShell.
  - Four tests of the git that runs at claim time don't run on Windows: a fetch that hangs, a session that ends during one, password helpers, and the repo's own hooks. Ending a git there (`taskkill`) is therefore untested.
  - The nudge can still come in the same conversation after the person has moved on to something else. Its line says to stop if they wanted only that task.
  - If only a password helper such as VS Code's has the login for `origin`, fetching at claim time fails, and Claude is told to fetch by itself.
  - `shared_paths` can only be chosen when a room is made.
  - `claude -p` prints `SessionEnd hook … failed: MCP server … is not connected` as it exits. The hook is from Phase 3 and never arrives there (F44); the relay notices the closed connection instead.
- Carried over from Phase 0:
  - An interactive session doesn't restart a crashed local process (A11: the user is told within one turn).
  - The asyncRewake waiter is deaf after its `timeout` (4 h), so it re-arms at every Stop.
  - `additionalContext` on SessionStart(`clear`) is not separately verified in the real Claude Code.
  - The Stop waiter costs about 60 ms of CPU in unconfigured repos.
