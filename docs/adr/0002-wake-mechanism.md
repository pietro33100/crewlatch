# ADR 0002: Idle wake through an asyncRewake Stop-hook waiter, with a plugin monitor as fallback

- Status: Accepted. Amendment A4 was approved on 2026-12-19. It was declined first, then approved before Phase 1.
- The S-c long-timeout check passed: `timeout: 3600` woke the session after 657 s idle.
- Date: 2026-12-19. Tested on Claude Code 2.1.353, interactive, with a claude.ai login.
- Updated 2026-12-22 (Phase 3, ADR 0011): the socket has a random name, kept in the run file. Until Phase 4 the waiter only checks once per Stop that hooks reach the local process, with a 20 s timeout.
- Updated 2026-12-22 (Phase 4, ADR 0012): the long poll is built. The front answers `{"ok":1}` once this turn's own Stop hook has reached it, and later `{"wake":1}` or `{"bye":1}`. **The monitor fallback isn't built** (A18).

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
  - It connects to the address in `run/<CLAUDE_PID>.json` and sends `{"wait":"<session_id>"}`. The socket is in a fresh 0700 directory, and the path stays under macOS's 104-byte limit.
  - On Windows (§15 Q4), it uses a named pipe, `\\.\pipe\crewlatch-<random>`. The pipe's default access rights aren't verified yet.
  - The front replies only `{"wake":1}` or `{"bye":1}`, and the waiter prints its own constant line. Nothing read from the socket or pipe ever reaches Claude, so a squatted pipe can at worst cause a spurious wake, or none.
  - The local process answers only while the agent is idle, between Stop and the next UserPromptSubmit. On UserPromptSubmit it sends `bye`, so a wake can't duplicate mid-turn PostToolBatch delivery.
  - If the repo is configured but nothing answers on the socket, the waiter wakes Claude **once per process** with a fixed "Crewlatch server is not running; ask your user to reconnect it in /mcp" line (A11).
  - When the local process has an urgent, relevant event, the waiter exits 2 with the fixed line `[crewlatch] urgent coordination event; details follow.`
  - The UserPromptSubmit `mcp_tool` hook then injects the labelled event.
  - The newest waiter replaces older ones. Wakes are coalesced to at most one per 30 s. Claude Code's own cap of 8 consecutive rewakes is respected: once it is hit, urgent events wait for the next prompt and `room_status` shows it.
- **Fallback, not built (A18): a plugin monitor** (`experimental.monitors`, `when: "always"`) running `dist/waiter.js --monitor` on the same socket. It prints the same fixed line. It is **off by default**, because a long `timeout` is honoured (S-c). The waiter uses `timeout: 14400` (4 h) and re-arms at every Stop. The monitor process always runs, but it prints only when `CLAUDE_PLUGIN_DATA/wake-mode` contains `monitor`, which `crewlatch doctor --wake=monitor` writes. Use that if a future Claude Code version caps the timeout.
- **Not now:** channels become a later opt-in through `/crewlatch:channels`, once they're off the dev-flag path. The inbox socket is tracked but unused.

## Consequences
- No launch flags, works on any provider. The cost is one small background process per idle period.
- Peer text never travels in the wake line, so nothing peer-authored is presented as user input or as a hook's system reminder.
- One local IPC path is added, used only for wake. It is a filesystem socket, not a TCP port, so §12's HTTP rules don't apply.
- Measured in Phase 4 with the built plugin (2.1.355): about 60 ms from sending the message to the model's request. `/clear` and a new turn don't end a waiter, `claude -p` waits up to 30 s for one, and a typed prompt resets the cap of 8 (F56–F58). The front therefore ends waiters itself.
