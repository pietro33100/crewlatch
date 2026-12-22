# Spike g: delivery, wakes and dropped hook answers

**Questions (Phase 4).** Can a finished edit be matched with its check? What does our server see when a hook times out? Can a wake be told from a typed prompt? What happens to a long-polling waiter across turns, `/clear`, Esc and `claude -p`? What resets the cap on wakes?

**Environment.** Claude Code 2.1.355, macOS 27, Node 24.18.0. Measured 2026-12-22 with spike f's stub: no tokens, no login.

## Commands
```sh
node spikes/g-delivery/delivery.mjs ids      # substitutions; who a subagent's hooks say they are
node spikes/g-delivery/delivery.mjs timeout  # an answer that comes after the hook's limit
node spikes/g-delivery/delivery.mjs wake     # what the prompt hook gets on a wake
node spikes/g-delivery/delivery.mjs cap      # wakes in a row, and what resets the count
node spikes/g-delivery/delivery.mjs clear    # the waiter across /clear
node spikes/g-delivery/delivery.mjs turns    # two turns, two waiters
node spikes/g-delivery/delivery.mjs esc      # Esc in the middle of a turn
node spikes/g-delivery/delivery.mjs pend     # `claude -p` with a waiter that never ends (30 s)
node spikes/g-delivery/delivery.mjs command  # what the prompt hook gets for a typed plugin command
```

## Measured
| Question | Result |
|---|---|
| `${tool_use_id}` | Works on PreToolUse and PostToolUse, with the same value in both |
| `${tool_calls.0.tool_use_id}` on PostToolBatch | Works. `${tool_calls[0].tool_use_id}` doesn't: it arrives as written |
| `${tool_calls}` | The whole array as JSON text, tool results included |
| `${agent_id}` | `""` in the main conversation, the subagent's id in a subagent, on all three tool events. PostToolBatch runs for a subagent's batches too |
| A hook answered after its `timeout` (1 s) | At 1,006 ms the server gets `notifications/cancelled` for that request. The edit goes through, and PostToolUse arrives 4 ms later |
| UserPromptSubmit's `prompt` on a wake | `<task-notification>\n<summary>Stop hook feedback</summary>…`, containing the waiter's stderr. A typed prompt is just its text. There is no other field that tells them apart |
| UserPromptSubmit's `prompt` for a typed plugin command | As typed: `/spike:say hello "all" $HOME` |
| Wake to request | 91 ms, with the prompt hook at 40 ms and its context in that request |
| Wakes in a row | 8, then the waiter's exit 2 does nothing. Each typed prompt gives 8 more |
| A second turn | Doesn't end the first turn's waiter: with both waiting, one event started 2 turns |
| `/clear` | Doesn't end the waiter, and its exit 2 wakes the new session |
| Quitting | SIGTERM to the waiter |
| Esc in a turn | No Stop hook. `Interrupt` runs (`user`, `stop`, `terminal`) |
| `claude -p` with a waiter that never ends | The run takes **30 s** longer: the server is closed when the answer is out, and the waiter gets SIGTERM 30 s later |

**Verdict.** The design holds. The front must allow one waiter per session and end the others, and the waiter must leave as soon as the server says goodbye. The server learns by itself that an answer was dropped, so PostToolUse is needed only to speak up in time.
