# ADR 0001: Hooks reach the local process through `mcp_tool` hooks

- Status: Accepted (Phase 0). The A1, A2 and A3 parts are proposed and wait on the spec amendments.
- Date: 2026-12-19. Claude Code ≥ 2.1.328 is required (`mcp_tool` with `onFailure`). Tested on 2.1.353.

## Context
Spec §4 bets that hooks can call a tool on the session's already-running MCP server, the local agent process, so that nothing is spawned per tool call and no port has to be discovered. The fallback was command hooks plus a per-session socket.

## Evidence
- S-a: the `mcp_tool` round trip is p50 4 ms, p90 8 ms, max 8 ms (n=10). A command hook that spawns `node` is p50 61 ms.
- S-a: the output is parsed as hook JSON, and deny with a reason works. A timeout (2007 ms), a crash, or a server not yet connected all **fail open**. After a crash, `-p` respawns the server on the next call, but **an interactive session does not**: every later hook is skipped until the user reconnects in `/mcp`.
- S-b and S-e: `mcp_tool` is **not available on SessionStart at launch** (`startup`, launch-time `resume`, `fork`). It works on `clear`, `compact`, in-session `resume`, and every other event we use.
- S-d: hooks can call a tool that `tools/list` omits.
- R4: the v2 SDK's `McpServer` refuses calls to disabled or unknown tools.

## Decision
1. Every hook except SessionStart(`startup|resume|fork`) and the idle-wake waiter is `type: "mcp_tool"`, with `server: "plugin:agentroom:agentroom"` and `tool: "_hook"`. Inputs are passed with `${…}` substitution, and all values arrive as strings. Every hook sets an explicit short `timeout` (1–2 s), because the default is 600 s.
2. `_hook` is **not listed** in `tools/list`. The local process installs its own `tools/call` handler, which routes `_hook` to the hook dispatcher and everything else to `McpServer`'s handler. Its input is validated with zod; any malformed input returns `{}`, which fails open.
3. SessionStart(`startup|resume|fork`) is a command hook, `dist/session-start.js`. It reads the snapshot files the local process writes and makes no network calls. It does one local socket probe: if the local process for this `CLAUDE_PID` is up (in-session resume), it prints nothing, because the `mcp_tool` hook covers that case.
4. MCP SDK: `@modelcontextprotocol/server` 2.6.x and `zod` 4.x, connected with `connect(new StdioServerTransport())` on revision 2025-11-25 so that channels stay possible. Logs go to stderr only.
5. **Robustness is part of the transport.** The MCP front (stdio, cache, `_hook`) never throws and does no network I/O. The relay connection lives in a restartable `worker_thread`. A dead front is detected by the Stop waiter, which tells the user once (ADR 0002, A11).

## Consequences
- The lease check costs about 4 ms of transport plus the cache lookup, comfortably under p99 30 ms.
- We depend on undocumented behaviors: the unlisted tool, and `mcp_tool` running on in-session resume. A contract test in Phase 3 runs a real `claude` against the built plugin and checks both. Fallback: list `_hook` with a "never call" description.
- In an interactive session, a crash of the front disables the gate for that session. This is accepted as fail-open, per the spec, and made rare and visible.
- There's one extra process launch, about 60 ms, per Claude Code start, for the SessionStart shim.
