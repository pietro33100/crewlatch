# ADR 0001: Hooks reach the local process through `mcp_tool` hooks

- Status: Accepted (Phase 0). The A1, A2 and A3 parts are proposed and wait on the spec amendments.
- Date: 2026-12-19. Claude Code ≥ 2.1.328 is required (`mcp_tool` with `onFailure`). Tested on 2.1.353.

## Context
Spec §4 bets that hooks can call a tool on the session's already-running MCP server, the local agent process, so that nothing is spawned per tool call and no port has to be discovered. The fallback was command hooks plus a per-session socket.

## Evidence
- S-a: the `mcp_tool` round trip is p50 4 ms, p90 8 ms, max 8 ms (n=10). A command hook that spawns `node` is p50 61 ms.
- S-a: the output is parsed as hook JSON, and deny with a reason works. A timeout (2007 ms), a crash, or a server not yet connected all **fail open**. A crashed server is respawned on the next call.
- S-b and S-e: `mcp_tool` is **not available on SessionStart `startup` or `resume`**. It works on `clear` and `compact`, and on every other event we use.
- S-d: hooks can call a tool that `tools/list` omits.
- R4: the v2 SDK's `McpServer` refuses calls to disabled or unknown tools.

## Decision
1. Every hook except SessionStart(`startup|resume`) and the idle-wake waiter is `type: "mcp_tool"`, with `server: "plugin:agentroom:agentroom"` and `tool: "_hook"`. Inputs are passed with `${…}` substitution, and all values arrive as strings. Every hook sets an explicit short `timeout` (1–2 s), because the default is 600 s.
2. `_hook` is **not listed** in `tools/list`. The local process installs its own `tools/call` handler, which routes `_hook` to the hook dispatcher and everything else to `McpServer`'s handler. Its input is validated with zod; any malformed input returns `{}`, which fails open.
3. SessionStart(`startup|resume`) is a command hook, `dist/session-start.js`. It reads the snapshot the local process writes and makes no network or IPC calls.
4. MCP SDK: `@modelcontextprotocol/server` 2.6.x and `zod` 4.x, connected with `connect(new StdioServerTransport())` on revision 2025-11-25 so that channels stay possible. Logs go to stderr only.

## Consequences
- The lease check costs about 4 ms of transport plus the cache lookup, comfortably under p99 30 ms.
- We depend on two undocumented behaviors: the unlisted tool, and respawn on crash. A contract test in Phase 3 runs a real `claude -p` against the built plugin and checks both. Fallbacks: list `_hook` with a "never call" description, and keep state on disk.
- There's one extra process launch, about 60 ms, per Claude Code start, for the SessionStart shim.
