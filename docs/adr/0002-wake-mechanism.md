# ADR 0002: Idle wake through an asyncRewake Stop-hook waiter, with a plugin monitor as fallback

- Status: **Reopened.** Amendment A4 was declined on 2026-12-19, so the per-process socket, the monitor fallback and the budget rewording are out. The spec's rule stands: idle wake is one of its three candidates, chosen by spike. The spike's pick is the asyncRewake Stop hook, 24 ms to turn start. How the waiter learns about events without a socket is settled in the Phase 4 plan; the candidate is a per-agent wake file in `CLAUDE_PLUGIN_DATA`. The decision text below is the declined proposal, kept for the record.
- The S-c long-timeout check passed: `timeout: 3600` woke the session after 657 s idle.
- Date: 2026-12-19. Tested on Claude Code 2.1.353, interactive, with a claude.ai login.

## Context
Urgent, relevant events must wake an idle agent in under 2 s (spec §3). Non-urgent events must never wake one. `mcp_tool` hooks can't be async, so the local process can't wake the session through them.

## Evidence (S-c, n=5 idle trials each, ms from trigger to turn start)
| Mechanism | p50 / max | Main constraint |
|---|---|---|
| asyncRewake Stop hook | 24 / 33 | SIGTERM at its `timeout`, after which it can't wake the session until the next Stop. Consecutive wakes are capped at 8. |
| Channel | 27 / 38 | `--dangerously-load-development-channels` and a confirmation dialog on every launch. Interactive only. Org policy applies. |
| Inbox socket | 31 / 34 | The line format is undocumented, and the message appears as a **user** prompt. |
| Plugin monitor | 246 / 252 | Experimental manifest key. Mid-turn events read as untrusted tool output. |

All four fire UserPromptSubmit when they start a turn. The model's first tool call lands at p50 0.85–1.15 s.

## Decision
- **Primary: `waiter.js`,** a `Stop` command hook with `async: true`, `asyncRewake: true` and a long `timeout`.
  - It connects to `$TMPDIR/agentroom-<uid>/<CLAUDE_PID>.sock` and sends `{"wait":"<session_id>"}`. The directory is 0700 and the path stays under macOS's 104-byte limit. A stale socket is unlinked on start.
  - The local process answers only while the agent is idle, between Stop and the next UserPromptSubmit. On UserPromptSubmit it sends `bye`, so a wake can't duplicate mid-turn PostToolBatch delivery.
  - If the repo is configured but nothing answers on the socket, the waiter wakes Claude **once per process** with a fixed "AgentRoom server is not running; ask your user to reconnect it in /mcp" line (A11).
  - When the local process has an urgent, relevant event, it exits 2 with the fixed line `[agentroom] urgent coordination event; details follow.`
  - The UserPromptSubmit `mcp_tool` hook then injects the labelled event.
  - The newest waiter replaces older ones. Wakes are coalesced to at most one per 30 s. Claude Code's own cap of 8 consecutive rewakes is respected: once it is hit, urgent events wait for the next prompt and `room_status` shows it.
- **Fallback: a plugin monitor** (`experimental.monitors`, `when: "always"`) running `dist/waiter.js --monitor` on the same socket. It prints the same fixed line. It is **off by default**, because a long `timeout` is honoured (S-c). The waiter uses `timeout: 14400` (4 h) and re-arms at every Stop. The monitor process always runs, but it prints only when `CLAUDE_PLUGIN_DATA/wake-mode` contains `monitor`, which `agentroom doctor --wake=monitor` writes. Use that if a future Claude Code version caps the timeout.
- **Not now:** channels become a later opt-in through `/agentroom:channels`, once they're off the dev-flag path. The inbox socket is tracked but unused.

## Consequences
- No launch flags, works on any provider. The cost is one small background process per idle period.
- Peer text never travels in the wake line, so nothing peer-authored is presented as user input or as a hook's system reminder.
- One local IPC path is added, used only for wake. It is a filesystem socket, not a TCP port, so §12's HTTP rules don't apply.
- To re-measure in Phase 4: the real waiter's latency, the behavior across `/clear` and resume, the `-p` behavior (not tested), and the wake cap.
