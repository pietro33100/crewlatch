# ADR 0006: Agent identity across `/clear`, compaction and resume

- Status: Accepted. Amendment A6 was approved on 2026-12-19.
- Date: 2026-12-19. Measured on Claude Code 2.1.353 (S-e).
- Updated 2026-12-22 (Phase 3, ADR 0011): one file per session instead of `sessions.json`; `/branch`; how an agent goes offline.

## Evidence (S-e)
- `session_id` is unchanged across compaction, `--resume` and `--continue`. It **changes on `/clear`**, where SessionEnd(`reason=clear`) runs just before SessionStart(`clear`), and on `--fork-session` (source `fork`, new process). In-session `/resume X` runs SessionEnd(`reason=resume`) and then SessionStart(`resume`, X) in the same process.
- In-session `/branch` (measured on 2.1.355) runs SessionEnd(`reason=resume`) and then SessionStart(`fork`, a new id), also in the same process. A `fork` is therefore not always a new process.
- There is one MCP server process per Claude Code process. It survives `/clear` and in-session `/resume`. A launch-time resume, continue or fork gets a new one. Its env `CLAUDE_CODE_SESSION_ID` is stale after `/clear`.
- Hooks pass `${session_id}` reliably. Subagent hooks carry `agent_id`/`agent_type` but share the `session_id`.

## Decision
- **The agent is one coordination identity.** The local process keeps `CLAUDE_PLUGIN_DATA/repos/<repo-key>/sessions/<session_id>.json` with `{agent, seen}`. One file per session, because worktrees share a repo key and their processes would overwrite each other's entries in a shared file. Rules:
  1. A known `session_id` maps to its agent. This covers resume, compaction and reconnects.
  2. An unknown `session_id` arriving through SessionStart(`clear`) **in a process that already served an agent** maps to that same agent. Its claims, leases and branch carry over.
  3. SessionStart(`resume`) in-session to a known `session_id` of **another** agent: the current agent goes offline, keeping its claims for abandonment, and that agent comes back. To an unknown id, the current agent continues.
  4. Any other unknown `session_id` gets a new agent at the next `hello`. That covers a fresh start, a new process, or a `fork`, whether from `--fork-session` or from `/branch`. A fork's context says it doesn't own the original agent's claims.
- The session id always comes from hook input, never from the server's environment.
- **SessionEnd:** `reason=clear` and `reason=resume` do nothing; the following SessionStart decides. At exit Claude Code skips our SessionEnd hook (F44), so nothing depends on it: the relay marks the agent offline when its socket closes. The same happens when a process switches agents. Claims are kept; abandonment after `abandon_grace_min` handles them (invariant 8).
- **`hello` carries `agent_id`**, checked against the token's member (ADR 0005). Credentials live under `$(git rev-parse --git-common-dir)/crewlatch/`, so linked worktrees share the member credentials while each Claude Code process is its own agent.
- Agent names (adjective-noun) are assigned by the relay, unique per room, and stable for the agent's life.
- Nothing that identifies the user leaves the machine. The relay sees an `agent_id` it issued itself, and a `machine_label` the human chose (default `machine-<4 hex>`, never the hostname). It never sees session ids, paths or usernames.

## Consequences
`/clear` is a cheap way for a human to reset Claude's context without losing their place in the room. Two `claude` processes in the same worktree are two agents. Their leases can conflict with each other, which is correct. Once one of them ends, its automatic leases give way to the other, or to that person's next session (A16, ADR 0009).
