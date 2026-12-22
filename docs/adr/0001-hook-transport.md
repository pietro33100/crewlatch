# ADR 0001: Hooks reach the local process through `mcp_tool` hooks

- Status: Accepted. Amendments A1, A2 and A3 were approved on 2026-12-19. A11 (crash warning) was approved before Phase 1.
- Date: 2026-12-19. Claude Code ≥ 2.1.328 is required (`mcp_tool` with `onFailure`). Tested on 2.1.353.
- Updated 2026-12-22 (Phase 3, ADR 0011): contract tests pass on 2.1.355; the shell matcher is `Bash|PowerShell`; the low-level `Server` replaces `McpServer`; the pid file is named after the server's parent pid.
- Updated 2026-12-22 (Phase 4, A17): `pre_edit` and `pre_bash` have a 5 s limit, and a PostToolUse hook reports edits that weren't checked in time.

## Context
Spec §4 bets that hooks can call a tool on the session's already-running MCP server, the local agent process, so that nothing is spawned per tool call and no port has to be discovered. The fallback was command hooks plus a per-session socket.

## Evidence
- S-a: the `mcp_tool` round trip is p50 4 ms, p90 8 ms, max 8 ms (n=10). A command hook that spawns `node` is p50 61 ms.
- S-a: the output is parsed as hook JSON, and deny with a reason works. A timeout (2007 ms), a crash, or a server not yet connected all **fail open**. After a crash, `-p` respawns the server on the next call, but **an interactive session does not**: every later hook is skipped until the user reconnects in `/mcp`.
- S-b and S-e: `mcp_tool` is **not available on SessionStart at launch** (`startup`, launch-time `resume`, `fork`). It works on `clear`, `compact`, in-session `resume`, and every other event we use.
- S-d: hooks can call a tool that `tools/list` omits.
- R4: the v2 SDK's `McpServer` refuses calls to disabled or unknown tools.

## Decision
1. Every hook except SessionStart(`startup|resume|fork`) and the idle-wake waiter is `type: "mcp_tool"`, with `server: "plugin:crewlatch:crewlatch"` and `tool: "_hook"`. Inputs are passed with `${…}` substitution, and all values arrive as strings. Every hook sets an explicit short `timeout` (1–2 s; 5 s for `pre_edit` and `pre_bash`, A17), because the default is 600 s.
2. `_hook` is **not listed** in `tools/list`. The local process handles `tools/list` and `tools/call` itself on the SDK's low-level `Server`, and routes `_hook` to the hook dispatcher. Its input is validated with zod; any malformed input returns `{}`, which fails open.
3. SessionStart(`startup|resume|fork`) is a command hook, `dist/session-start.js`. It reads the snapshot files the local process writes and makes no network calls. If the local process for this `CLAUDE_PID` is already running, which it checks through a pid file the process writes in `CLAUDE_PLUGIN_DATA`, the case is an in-session resume. Then it prints nothing, because the `mcp_tool` hook covers that case.
4. MCP SDK: `@modelcontextprotocol/server` 2.6.x and `zod` 4.x, connected with `connect(new StdioServerTransport())` on revision 2025-11-25 so that channels stay possible. Logs go to stderr only.
5. **Robustness is part of the transport.** The MCP front (stdio, cache, `_hook`) never throws and does no network I/O. The relay connection lives in a restartable `worker_thread`. If the front dies, the Stop waiter finds no answer on the socket and tells the user once (ADR 0002, A11).

## Consequences
- The lease check costs about 4 ms of transport plus the cache lookup, comfortably under p99 30 ms.
- We depend on undocumented behaviors: the unlisted tool (U1), `mcp_tool` running on in-session resume (U2), and the server's parent pid being the hooks' `CLAUDE_PID` (U3). Contract tests run a real `claude` against the built plugin and check them, and `crewlatch doctor` checks versions they don't cover (ADR 0011). Fallback for U1: `crewlatch doctor --list-hook` lists `_hook` with a "never call" description.
- Since Claude Code 2.1.354 a hook call may be repeated (F39), so every `_hook` handler is idempotent.
- In an interactive session, a crash of the front silently disables the gate for that session, until the user reconnects in `/mcp`. This is the spec's fail-open behavior. The design makes it rare, and visible within one turn.
- There's one extra process launch, about 60 ms, per Claude Code start, for the SessionStart shim.
