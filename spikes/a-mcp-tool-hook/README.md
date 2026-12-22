# Spike a: `mcp_tool` PreToolUse hook into the plugin's own MCP server

**Question.** Can a plugin's PreToolUse hook call a tool on the plugin's own, already-running stdio MCP server, and use the tool's text output as the hook decision? How fast is it, and what happens when the server is slow, crashed or not yet started?

**Environment.** Claude Code 2.1.353, macOS 27.0.1 (arm64), Node 24.18.0, `--model haiku`, `-p`, `--permission-mode acceptEdits`, plugin loaded with `--plugin-dir`. Measured 2026-12-19.

## Setup
- `plugin/`: a plugin named `spike` with one stdio MCP server `spike` (`_shared/server.mjs`) and a PreToolUse hook on `Edit|Write|NotebookEdit`:
  `{"type":"mcp_tool","server":"plugin:spike:spike","tool":"_hook","input":{"event":"pre_edit","tool":"${tool_name}","path":"${tool_input.file_path}","session":"${session_id}"},"timeout":2}`.
- `variants/command.json`: the same check as a `command` hook (`node hooklog.mjs`), used for comparison.
- The server reads `logs/control.json` on every call, so each scenario switches behaviour: deny, delay, crash, or output format.

## Commands
```sh
spikes/a-mcp-tool-hook/run.sh latency   # 10 edits through the mcp_tool hook, plus a deny
spikes/a-mcp-tool-hook/run.sh command   # 10 edits through a command hook
spikes/a-mcp-tool-hook/run.sh slow      # server replies after 5 s; hook timeout is 2 s
spikes/a-mcp-tool-hook/run.sh crash     # server exits on its first hook call
spikes/a-mcp-tool-hook/run.sh late      # server answers initialize after 20 s
spikes/a-mcp-tool-hook/run.sh formats   # plain text, isError, and empty content
spikes/a-mcp-tool-hook/run.sh substitution  # ${…} edge cases, see "Input substitution" below
spikes/a-mcp-tool-hook/crash-interactive.sh  # interactive: server exits on its first hook call, then 3 more edits, then /mcp
```
Latencies come from `_shared/hooktimes.mjs`, which reads `--debug-file` timestamps at 1 ms resolution. The window runs from "mcp_tool calling" to the parsed result.

## Measured
| Case | Result |
|---|---|
| Hook round trip, happy path (`{}`), n=10 | **p50 4 ms, p90 8 ms, max 8 ms** (2, 2, 5, 5, 4, 1, 2, 3, 5, 8) |
| Server-side handling of `_hook` | 0.3–0.7 ms |
| Command hook (`node` spawn per call), n=10 | p50 61 ms, p90 64 ms, max 64 ms |
| Slow server (5 s; hook `timeout: 2`) | Hook cancelled at **2007 ms**. The edit **proceeds** (fail open). Transcript: `hook_cancelled`. |
| Server crashes during a hook call, **`-p`** | `mcp_tool hook error: Connection closed`. The edit **proceeds**. Claude Code clears its connection cache and **starts a new server process on the next hook call**, adding about 60 ms to that call. |
| Server crashes during a hook call, **interactive** (`crash-interactive.sh`) | The edit proceeds. The server is **not restarted** (1 start, 1 crash). Every later hook logs "mcp_tool hook skipped — MCP server 'plugin:spike:spike' not connected", and all 4 later edits went through **unchecked**. `/mcp` shows `✘ plugin:spike:spike`. This matches R2: no auto-restart in interactive sessions, and a failed plugin server is skipped for 15 minutes. |
| Server not yet connected (init delayed 20 s) | The hook "is waiting up to 2000ms … for MCP server … to finish connecting", then "skipped — … not connected". The edit **proceeds** after a **2 s** stall. `-p` starts the first turn without waiting for the server. |

## Findings
1. **Server name.** Hooks address a plugin server as `plugin:<plugin>:<server>`, which is `plugin:spike:spike` here. The model sees its tools as `mcp__plugin_spike_spike__<tool>`. The spec sketch's `"server": "crewlatch"` must become `plugin:crewlatch:crewlatch`.
2. **Output parsing.** A single text item holding JSON is parsed as hook output ("Successfully parsed and validated hook JSON output"). A deny with `permissionDecisionReason` blocks the edit. The model receives `PreToolUse:Edit hook error: <reason>` as an `is_error` tool result, and the haiku session neither retried nor worked around it. Text that is not JSON is "treated as plain text" and allows the edit. `isError: true` and connection errors are non-blocking errors, so the edit proceeds.
3. **Happy path costs zero context.** `{}` writes a `hook_success` attachment to the transcript, and errors write `hook_non_blocking_error` or `hook_cancelled`. **None of these appear in the API request sent to the model.**
4. **Fail open.** A timeout, a crash or a server that hasn't started never blocks an edit (`onFailure` defaults to `continue`). While the server is still starting, every edit stalls for the full hook `timeout`. Crewlatch's server must start fast, answer `initialize` at once, and connect to the relay lazily in the background. A pre-edit `timeout` of 1 s caps the stall.
5. **A crash disables the gate for the rest of an interactive session.** Only `-p` respawns the server. In interactive sessions the server stays failed until the user reconnects it in `/mcp`, and the hooks fail open silently. The local process must therefore be built not to crash, and a crash must be made visible to the user (DESIGN §4). State on disk still matters for `-p` respawns and resume.
6. **Validation runs before hooks.** An Edit with invalid input (empty `old_string` on an existing file) fails validation and never reaches PreToolUse. That doesn't matter for leases.
7. **The server process.** Its cwd is the project directory. Its environment includes `CLAUDE_PROJECT_DIR`, `CLAUDE_PLUGIN_ROOT`, `CLAUDE_PLUGIN_DATA`, `CLAUDE_CODE_SESSION_ID` and `CLAUDE_CODE_ENTRYPOINT` (names only were logged; this list first included `CLAUDE_PID`, which was wrong, see spike f). Hook `tool_input.file_path` is absolute.

## Input substitution (variants/substitution.json, one `-p` run)
| `input` value | What the tool received |
|---|---|
| `"${tool_input.notebook_path}"` on an Edit (missing field) | `""` |
| `"${no.such.field}"` | `""` |
| `"${tool_input.replace_all}"` (boolean) | `"false"` (a string) |
| `"${stop_hook_active}"` on Stop | `"false"` (a string) |
| `"p=${tool_input.file_path};x"` | interpolated in place |
| `"${cwd}"` | the session's cwd |

So every value arrives as a string, and a missing path comes through as an empty string, with no error. `mcp_tool` also works on Stop.

**Verdict.** The key design bet holds. An `mcp_tool` hook is about 15× faster than a command hook (p50 4 ms against 61 ms), well inside the 30 ms budget, and it fails open in every failure mode tested. Caveat: in an interactive session, a crashed server stays down, so robustness of the local process is a hard requirement.
