# Spike i: git hooks, lockfiles, and shell commands that Claude Code runs

**Questions (Phase 6).** Which git hooks run when, and what are they given? What does a failed push look like? How can a block of ours share a husky hook? Can a package manager settle a lockfile conflict without installing? How does a hook know that Claude is committing, and what happens to a merge that outlives the Bash tool's timeout?

**Environment.** git 2.50.1 (Apple), pnpm 12.30.1, npm 11.16.0, Claude Code 2.1.358, macOS 27, Node 24.18.0. Measured 2026-12-24. Husky's files are those of 9.1.7, written out from its source. The Claude Code part uses spike f's stub (no tokens, no login).

## Commands
```sh
node spikes/i-git-hooks/hooks.mjs commit   # which hooks run for commits, rebases and merges
node spikes/i-git-hooks/hooks.mjs push     # what pre-push is given, and how each refusal looks
node spikes/i-git-hooks/hooks.mjs husky    # our block in front of a hook that reads stdin itself
node spikes/i-git-hooks/hooks.mjs lock     # regenerating a lockfile in the middle of a rebase
node spikes/i-git-hooks/claude.mjs env     # variables that the Bash tool's commands get
node spikes/i-git-hooks/claude.mjs bang    # the same for a command typed with `!`
node spikes/i-git-hooks/claude.mjs slow    # a command that outlives its timeout, in a session
node spikes/i-git-hooks/claude.mjs slowp   # the same in `claude -p`
```

## Measured: git
| Question | Result |
|---|---|
| `git rebase`, and `--continue` after a conflict | No pre-commit |
| `git commit` that ends a conflicted merge | pre-commit runs |
| `git commit <path>` | pre-commit gets a temporary index in `GIT_INDEX_FILE`, which leaves out other staged files |
| `GIT_DIR` in hooks | Set in a linked worktree, not in the main one |
| pre-push for a deletion | `(delete) 000… refs/heads/x <remote id>` |
| pre-push for a push that isn't a fast-forward | Runs, with nothing on stdin. git refuses the push itself |
| `git push --porcelain` | Exit 1 in every case. Refused by our hook: no line for the ref. Not a fast-forward: `! … [rejected]`. Refused by the server: `! … [remote rejected]` |
| A block at the top of `.husky/pre-push` that reads stdin and puts it back with `exec <<EOF` | Both it and the rest of the file see every line |
| `pnpm install --lockfile-only --ignore-scripts --no-frozen-lockfile` and `npm install --package-lock-only --ignore-scripts --no-audit --no-fund`, on the upstream lockfile and the merged `package.json` | A lockfile with both sides' packages, and no `node_modules` |

## Measured: Claude Code
| Question | Result |
|---|---|
| Bash tool | Has `CLAUDE_CODE_SESSION_ID`, `CLAUDECODE`, `CLAUDE_CODE_CHILD_SESSION`, `CLAUDE_PID` and others |
| `!command` typed by a person | The same variables. A hook can't tell it from Claude |
| VS Code's terminals | The extension (2.1.358) sets only `CLAUDE_CODE_SSE_PORT` there, read from its code. The docs also name `CLAUDECODE` |
| A command that reaches its timeout | It isn't killed. It moves to the background, and Claude is told where its output is. When it ends, Claude gets a `<task-notification>` with the exit code, in a session and in `-p`. In `-p` it is stopped after 10 min in the background |

Not measured: which `sh` runs test commands on Windows. CI answers that.

**Verdict.** `CLAUDE_CODE_SESSION_ID` tells an agent's commands from those in a person's own terminal, and `!` counts as the agent's. The merge doesn't have to read git's messages: after a failed push it can look at where the branch is now. It may outlive the Bash tool's timeout, as long as its exit code says what happened.
