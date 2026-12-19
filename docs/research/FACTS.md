# Facts AgentRoom relies on (Phase 0, 2026-12-19)

These facts were verified against Claude Code **2.1.353**, Node 24.18 and macOS 27. Each one has a minimum version where one exists, and a source: a research sheet (R1–R5, with doc URLs inside) or a spike (S-a … S-e, with measured numbers). **Bold** marks facts that change the spec. Re-verify everything here when Claude Code's minor version moves.

## Hooks into the local process
| # | Fact | Min version | Source |
|---|---|---|---|
| F1 | `type: "mcp_tool"` hooks call a tool on an already-connected MCP server, with fields `server`, `tool`, `input`, `timeout` (seconds) and `onFailure`. | 2.1.328 (`onFailure` for mcp_tool) | R1, S-a |
| F2 | **A plugin server is addressed as `plugin:<plugin>:<server>`. Its tools appear to the model as `mcp__plugin_<plugin>_<server>__<tool>`.** | – | R1, R2, S-a |
| F3 | `input` string values support `${path}` substitution from the hook input JSON (`${tool_input.file_path}`, `${session_id}`, `${source}`, …). The tool never sees the full hook input. Every value arrives as a **string**: a missing path becomes `""` and a boolean becomes `"false"`. Interpolation inside larger strings works. | – | R1, S-a |
| F4 | The tool must return one text item holding a JSON object. `{}` means no objection. Text that isn't JSON is "treated as plain text" and allows. `isError` is a non-blocking error. | – | R1, S-a |
| F5 | The mcp_tool round trip is **p50 4 ms, max 8 ms** (n=10). A `node` command hook costs p50 61 ms. | – | S-a |
| F6 | PreToolUse fails open on timeout, a crash, or a server that isn't connected yet. While the server is still connecting, the hook waits up to its own `timeout` (bounded by `MCP_TIMEOUT`, 30 s by default) and then skips. | – | R1, S-a |
| F7 | A server that dies gets respawned by Claude Code on the next hook call ("Cleared connection cache for reconnection"), about 60 ms. The docs (R2) say there is no auto-restart; the measured behavior wins, but the design tolerates both. | – | S-a |
| F8 | **`mcp_tool` hooks do not run on SessionStart `startup` or `resume`** ("no MCP client context"). They do run on `compact` and `clear`. Command hooks run on every source. | – | R1, S-b, S-e |
| F9 | A hook may call a tool the server **does not list** in `tools/list`. The call works and the model never sees the tool. This is undocumented behavior, so it needs a contract test. | – | S-d |
| F10 | `additionalContext` (inside `hookSpecificOutput`) reaches the model on UserPromptSubmit, PostToolUse, PostToolBatch (once per batch) and SessionStart. The cap is 10,000 chars per field. An empty `{}` adds nothing to the request. | – | R1, S-a, S-b |
| F11 | The edit tools are `Edit` and `Write` (`file_path`, always absolute) and `NotebookEdit` (`notebook_path`, not guaranteed absolute). `MultiEdit` no longer exists. Input validation runs before PreToolUse. | – | R1, S-a |
| F12 | When several hooks decide, deny wins. Deny holds even under bypassPermissions. A hook can never grant a permission its rules deny. | – | R1 |
| F13 | SessionEnd hooks share a **1.5 s** budget that plugin timeouts can't raise. SessionEnd also fires on `/clear` (`reason: "clear"`). | – | R1, S-e |
| F14 | `async`/`asyncRewake` exist only on command hooks. `asyncRewake` exit 2 wakes an idle session at once; stderr is shown as a system reminder. The hook's `timeout` is enforced, and consecutive wakes are capped at 8. | – | R1, R2, S-c |

## Session and process identity
| # | Fact | Source |
|---|---|---|
| F15 | `session_id` is in every hook input. It is stable across compaction and `--resume`, and **changes on `/clear`**. | S-e |
| F16 | **There is one MCP server process per Claude Code process.** It survives `/clear`, and a resume starts a new one. Its env `CLAUDE_CODE_SESSION_ID` is set at spawn, so it goes stale after `/clear`. | S-e, R2 |
| F17 | The server's cwd is the project directory. It gets `CLAUDE_PROJECT_DIR`, `CLAUDE_PLUGIN_ROOT`, `CLAUDE_PLUGIN_DATA`, `CLAUDE_PID` and `CLAUDE_CODE_SESSION_ID`. Command hooks get the same plus their own current `CLAUDE_CODE_SESSION_ID`. | S-a, S-e |
| F18 | On shutdown the server gets SIGINT, then SIGTERM after 100 ms, then SIGKILL after another 400 ms. | R2, R4 |

## Waking an idle session (S-c, interactive, n=5)
| # | Mechanism | Turn start p50/max | Constraint |
|---|---|---|---|
| F19 | `asyncRewake` Stop hook | 24 / 33 ms | Killed at its `timeout`, then can't wake the session until the next Stop. A long `timeout` is honoured: with 3600, it woke the session after 657 s idle, turn start +145 ms. |
| F20 | channel (`notifications/claude/channel`) | 27 / 38 ms | Needs `--dangerously-load-development-channels plugin:<name>@inline` and a dialog on every launch. Interactive only. Subject to the `channelsEnabled` policy. Fails on MCP revision 2026-07-28. |
| F21 | inbox socket `CLAUDE_CODE_MESSAGING_SOCKET`, posted by the MCP server | 31 / 34 ms | The line format is undocumented. The message appears as a user prompt. Subject to `crossSessionInbound`. |
| F22 | plugin monitor (`experimental.monitors`) | 246 / 252 ms | Experimental key. Not run under `-p`. A mid-turn event arrives as tool output. |
| F23 | Every mechanism fires UserPromptSubmit when it starts a turn, so the `mcp_tool` digest hook can add labelled details. | S-c |

## Plugin packaging
- F24: The layout is `.claude-plugin/plugin.json`, with `.mcp.json`, `hooks/hooks.json`, `skills/<name>/SKILL.md`, `commands/` and `monitors/monitors.json` at the plugin root. `${CLAUDE_PLUGIN_ROOT}` and `${CLAUDE_PLUGIN_DATA}` resolve in hook commands and MCP args; monitors get the substitution but no exported env (R2).
- F25: `--plugin-dir` loads a plugin as `<name>@inline`. Project-scoped enablement uses `enabledPlugins` in `.claude/settings.json`, and each user still installs the plugin once. `claude plugin validate` exists (R2).
- F26: Server `instructions` are truncated at 4,096 chars. Tools are deferred behind tool search by default, unless `_meta["anthropic/alwaysLoad"]` is set. Results over 50,000 chars spill to a file (R2, R4).
- F27: Plugins can't ship default permission allow rules (R2).

## MCP SDK (R4)
- F28: `@modelcontextprotocol/server` **2.6.x** (stable since 2026-07-27) needs Node ≥ 20 and zod ≥ 4.2, and installs 4 packages. v1 `@modelcontextprotocol/sdk` 1.32 installs 95 packages, including express and hono, and is in maintenance until about 2027-01.
- F29: Connect with `connect(new StdioServerTransport())`, which stays on revision 2025-11-25. Revision 2026-07-28 breaks channels. Never write to stdout; pass a stderr logger.
- F30: `enable()`/`disable()` send `list_changed` automatically. In the SDK, disabled tools can't be called, so the unlisted `_hook` (F9) needs a custom `tools/call` path.

## Relay runtimes (R5)
- F31: Durable Objects: SQLite-backed (the default, and the only choice on Free); `transactionSync` (no BEGIN); a single-threaded, input-gated room; the Hibernation API with free protocol pings; one alarm per object, delivered at least once; 32,768 sockets per room; 16 KiB socket attachment.
- F32: Pricing: incoming WebSocket messages bill at 20:1, outgoing are free. A hibernated room accrues no duration. A 48 h, four-agent hackathon fits the Free tier. The tightest limit is 100k rows written per day.
- F33: Wrangler is v4 and the config is `wrangler.jsonc`. `@cloudflare/vitest-pool-workers` is deprecated and replaced by `@cloudflare/vitest-plugin`.
- F34: Node: `node:sqlite` loads on 24.18 with no flag and no warning (release candidate since 24.15). Node has a built-in WebSocket client but no server, so we use `ws` 8.x. **Node 26 is Active LTS** (EOL 2029-04), and Node 24 has been in Maintenance since 2026-10-20 (EOL 2028-04).

## Positioning re-check (R3)
- F35: Cross-session messaging now wakes idle sessions and reaches the same account's other machines through Remote Control. It is still plain text, the same account only, with no tasks, leases or git.
- F36: Agent teams are still one lead session on one machine.
- F37: MCP Agent Mail (now Rust) has advisory leases, pre-commit and pre-push guards, and networked HTTP with auth. It is poll-only, has no per-person or account model, and no merge queue. Its license is "MIT with OpenAI/Anthropic Rider", which grants Anthropic no rights. **Ideas only: no code, no running it, no benchmarking against it.**
