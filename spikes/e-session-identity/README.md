# Spike e: session identity and the MCP server's lifetime

**Question.** Does `session_id` reach our process through hook input, and what happens to it and to the MCP server process across startup, `/compact`, `/clear` and `--resume`? What are the server's cwd and environment?

**Environment.** Claude Code 2.1.353, macOS 27.0.1, Node 24.18.0, `--model haiku`. These are **interactive** sessions in a pty (`_shared/drive.py`), started from a clean environment with every inherited `CLAUDE*` variable removed. Measured 2026-12-19.

## Commands
```sh
spikes/e-session-identity/run.sh      # startup → prompt → /compact → prompt → /clear → prompt → quit → --resume <first id> → prompt
spikes/e-session-identity/resume.sh   # does SessionStart(resume) context from a command hook reach the model? (random-token test)
```
Command hooks log `session_id`, `source`/`reason`, the process's `CLAUDE_CODE_SESSION_ID` and their pid. The MCP server logs its pid and `CLAUDE_CODE_SESSION_ID` at start. `mcp_tool` hooks pass `${session_id}`.

## Measured (one run; session ids shortened)
| Step | Hook `session_id` | Command hook env `CLAUDE_CODE_SESSION_ID` | MCP server process | Server env `CLAUDE_CODE_SESSION_ID` |
|---|---|---|---|---|
| startup | `079d…` (A) | A | pid 88960 started | A |
| `/compact` (SessionStart `compact`) | A (unchanged) | A | same pid | A |
| `/clear`: SessionEnd `reason=clear`, then SessionStart `clear` | End: A, Start: **`5a60…` (B, new)** | B | **same pid** (not restarted) | **still A** (stale) |
| quit: SessionEnd `reason=prompt_input_exit` | B | B | exits | – |
| `--resume A` (SessionStart `resume`) | **A** (resumed id kept) | A | **new pid 92954** | A |

The resume check injected `NONCE-SS-CMD-E-ESQVW source=resume`, with the random part generated at hook time. The model quoted `ESQVW`, so SessionStart(resume) context from a command hook does reach it, although haiku then muddled its own answer.

## Findings
1. **`session_id` is in every hook input** and can be passed to `mcp_tool` hooks as `${session_id}`. It is stable across compaction and resume, and **changes on `/clear`**.
2. **The MCP server lives for the Claude Code process, not for the conversation.** It survives `/clear`, and a resume starts a new one. Its env `CLAUDE_CODE_SESSION_ID` is fixed at spawn, so it is stale after `/clear`. The local process must take the session id from every hook call, never from its environment.
3. **Identity mapping design.** `CLAUDE_PLUGIN_DATA/sessions.json` maps `session_id → agent_id`. On SessionStart(`clear`), the new id inherits the agent of the previous id that the same process last saw: in-process state, and SessionEnd(`clear`) just before it. A `/clear` keeps the same agent, its claims and leases. A resume of A looks A up and gets its agent back. A new `claude` process with a new id gets a new agent. (ADR 0006)
4. **The server's working directory is the project directory** (the `cwd` where `claude` started), and `CLAUDE_PROJECT_DIR` is exported to it. Env var names seen in the server from a clean launch: `CLAUDE_PROJECT_DIR`, `CLAUDE_PLUGIN_ROOT`, `CLAUDE_PLUGIN_DATA`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_PID`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS` and others (names only were logged).
5. **SessionEnd fires on `/clear` (`reason=clear`)**, not only on exit, so "mark agent offline" must check the reason. On `clear`, the agent stays online.
6. Subagents: hooks from subagents carry `agent_id` and `agent_type` (R1). They share the session's `session_id`, so they act as the same AgentRoom agent, as the spec wants. Not separately spiked.
