# ADR 0006: Agent identity across `/clear`, compaction and resume

- Status: Proposed. The SessionEnd part waits on amendment A6.
- Date: 2026-12-19. Measured on Claude Code 2.1.353 (S-e).

## Evidence (S-e)
- `session_id` is unchanged across compaction and `--resume`. It **changes on `/clear`**, and SessionEnd(`reason=clear`) runs just before SessionStart(`clear`).
- There is one MCP server process per Claude Code process. It survives `/clear`, and resume gets a new one. Its env `CLAUDE_CODE_SESSION_ID` is stale after `/clear`.
- Hooks pass `${session_id}` reliably. Subagent hooks carry `agent_id`/`agent_type` but share the `session_id`.

## Decision
- **The agent is one coordination identity.** The local process keeps `CLAUDE_PLUGIN_DATA/<repo-key>/sessions.json` with `{session_id → agent_id, last_seen}`. Rules:
  1. A known `session_id` maps to its agent. This covers resume, compaction and reconnects.
  2. An unknown `session_id` arriving through SessionStart(`clear`) **in a process that already served an agent** maps to that same agent. Its claims, leases and branch carry over.
  3. Any other unknown `session_id` gets a new agent at the next `hello`.
- The session id always comes from hook input, never from the server's environment.
- **SessionEnd:** `reason=clear` does nothing. Any other reason sends one `agent_offline` frame. Claims are kept; abandonment after `abandon_grace_min` handles them (invariant 8).
- Agent names (adjective-noun) are assigned by the relay, unique per room, and stable for the agent's life.
- Nothing that identifies the user leaves the machine. The relay sees an opaque `session_ref`, a hash of the session id salted with a per-install secret, and a user-chosen `machine_label`. It never sees paths or usernames.

## Consequences
`/clear` is a cheap way for a human to reset Claude's context without losing their place in the room. Two `claude` processes in the same worktree are two agents. Their leases can conflict with each other, which is correct.
