# ADR 0011: The local process, and how we notice when Claude Code changes under us

- Status: Accepted with the Phase 3 plan on 2026-12-22.
- Updated 2026-12-22 (Phase 4): U4 added.
- Date: 2026-12-22. Tested on Claude Code 2.1.355: macOS, Ubuntu, and Windows without U2.

## Context
The lease gate rests on Claude Code behaviours that its documentation doesn't promise, and so does waking an idle session. If one stops holding, nothing crashes: edits just go through unchecked, or under the wrong agent's name. Claude Code ships almost daily, so this has to be noticed by itself.

| | Behaviour | If it breaks |
|---|---|---|
| **U1** | A hook can call `_hook`, which the server leaves out of `tools/list` (F9) | No hook reaches us. Edits aren't checked. |
| **U2** | `mcp_tool` SessionStart hooks run on in-session `/resume` (F8) | We keep acting as the previous agent. |
| **U3** | The server's parent pid is the `CLAUDE_PID` that command hooks get (F17) | The shim and the waiter can't find the server. |
| **U4** | When the Stop waiter exits with code 2, a turn starts, and its prompt hook gets a text by which we know our own wake (F55) | Urgent messages reach an idle session only at the next typed prompt. Edits are still checked. |

## Decision: three layers

**1. Contract tests** (`pnpm test:contract`). The real `claude` with the built plugin, against a loopback stub of the Messages API: a temporary config directory, no login, no tokens (F41). They fail if `claude` is missing; they never skip it.
- Each of U1–U4 also runs against a plugin broken on purpose, and has to fail there.
- The control for U2 checks that the hook does *not* run at launch, where it would give the context twice.
- When a whole run passes, the version is recorded in `packages/plugin/compat.json`, per platform. A filtered or partly failing run records nothing.
- CI runs them on a pinned version, so a new release can't break the build. Windows has no pseudo-terminal we can drive, so U2 and U4 aren't checked there and nothing is recorded for them.

**2. At run time, without anyone asking.**
- The Stop waiter is a command hook, so it runs even when `mcp_tool` hooks don't. It asks the local process whether *this turn's* Stop hook reached it. If the process is dead, missing, deaf or lost, it wakes Claude once with a fixed line. An older hook proves nothing: Claude Code starts a server that dies during a call again, for that call, and then forgets it (F51). "Has any hook ever arrived?" was our first version, and missed exactly that.
- A process that Claude Code closed in the ordinary way is not a crash: the launch note says `closed`. The process writes that only for a goodbye, meaning stdin EOF or a SIGTERM right after a SIGINT (F50). A SIGTERM alone is a kill, and is reported.
- The SessionStart shim leaves a note of each session change. If the next hook comes from a resumed or branched session whose `session_start` never arrived, the process switches identity from the note, so the gate stays right, and records that U2 failed.
- If the waiter finds the server only through its session id, U3 failed. Edits are still checked, so this is recorded for doctor, not announced.
- The first wake after a typed prompt has to bring our prompt hook within 15 s. If it doesn't, U4 failed, which is recorded for doctor. Later wakes prove nothing, because they may hit Claude Code's cap.

**3. `crewlatch doctor`.** One block for each of U1–U4:

| Result | When | Exit |
|---|---|---|
| `PASS` | The version is in `compat.json`, or worked in this user's sessions, or passes the probe | 0 |
| `FAIL` | The probe, or a real session, showed it broken. A banner at the top and bottom says what isn't protected and how to fix it | 1 |
| `NOT CHECKED` | The probe couldn't run. It says how to check by hand, and is never shown as a pass | 2 |

**A `FAIL` for U3 needs evidence**: two different pids, or a launch hook that ran and had none (it leaves a note). If something merely hasn't reported within 12 s, the answer is `NOT CHECKED`. On a busy Windows runner the launch hook hit its 3 s limit, and doctor called Claude Code broken. The hook's limit is now 10 s.

For a version it doesn't know, doctor runs the probe itself; it is the contract tests' own code. A recorded failure beats `compat.json`, and only a fresh probe clears it. `--list-hook` turns on the fallback for U1.

## Other decisions
- **State files.** Each fact has its own file under `CLAUDE_PLUGIN_DATA`, replaced in one step. The run file, with the waiter socket's address, is written before the first hook can be answered, so an early crash is still reported as one.
- **The waiter socket has a random name** in a private directory, recorded in the run file. A name made from the pid could be guessed, and squatted on by another user of the machine.
- **Paths are resolved from the file's own nearest git root**, which must share the session's common dir. Resolving against `cwd`, as DESIGN §5 had it, would have let an edit in a nested worktree past the lease.
- **Deny reasons name the path being edited, not the holder's pattern.** The pattern is the other side's text, and could be long.
- **A lease is released whole.** `lease release` with some of a lease's patterns is refused, and says which go together. Core has no partial release, and dropping the rest silently would open files the agent still relies on.
- **The push guard reads shell syntax**, and is tested against a real bash with a stand-in git. Splitting on `;` and `|`, as DESIGN §8 had it, missed `$(git push …)`, `sh -c`, redirections and `cd`. It is still not a sandbox: variables, aliases and scripts are Phase 6's pre-push guard's job.
- **`room create` prints the steps that put `.crewlatch.json` on the integration branch**, and refuses if that branch already has a room. The file has to be on a branch teammates pull, or their sessions start without Crewlatch and don't say so.
- **On Windows the credentials folder is granted to the user's SID**, as `whoami` gives it. Doctor compares account ids too, because names can be missing, differ or be translated. `SYSTEM` and `Administrators` may stay on the list: like root, they can read any file. If the folder can't be made private, no token is saved.
- **Command ids are uuid v4**, because idempotency is per member and a member's agents share a token.
- **The client gives up for good** on close codes 4401, 4403 and 4409. Otherwise two processes on one agent would replace each other forever.
- **Tools say `low`, `normal`, `high` or `urgent`**, not the spec's 0–3, which reads backwards next to the usual P0–P3.
- **The phase cuts:** the waiter's long poll, the digest, PostToolBatch and `send` come in Phase 4; the Stop nudge, which needs merged tasks, in Phase 5.
- **Runtime dependencies** (bundled into `dist/`): `@modelcontextprotocol/server` 2.6.0 for the MCP server (ADR 0001), and zod, which core already uses. The CLI has none of its own; it parses arguments with `node:util`. esbuild is a dev dependency, already installed through wrangler. The probe's pseudo-terminal is python3's standard library, because the npm packages for it need a compiler.

## Consequences
- An unknown Claude Code version costs a doctor run about 15 s, once.
- `compat.json` always trails Claude Code. That is why doctor probes, and doesn't just warn.
- The probe types into a real terminal session, so it depends on the wording of the first-launch dialogs (F49). If they change, U2 becomes `NOT CHECKED`, not a false pass.
