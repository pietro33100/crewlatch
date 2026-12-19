# Spike c: waking an idle agent on an urgent event

**Question.** Which mechanism wakes an idle interactive Claude Code session fastest and most reliably when the local process learns of an urgent event? What does each one cost in flags, policy and quirks?

**Environment.** Claude Code 2.1.353, macOS 27.0.1, Node 24.18.0, `--model haiku`. These are **interactive** sessions in a pty (`_shared/drive.py`), with a clean env, auto permission mode and a claude.ai login. Measured 2026-12-19.

## Method
`run.sh <variant>` starts a session and primes it: "whenever a message tells you to call spike_ack with a nonce, call it." Each trial waits about 8 s idle, then runs `trigger.mjs`, which writes `{nonce, t0}` to a file. The variant's process sees the file (fs.watch) and delivers `URGENT spike event. Call spike_ack with nonce N.` Three timestamps are recorded, all as epoch ms across processes:
- **emit**: the mechanism handed the event to Claude Code;
- **turn start**: the UserPromptSubmit `mcp_tool` hook fired, which every mechanism triggers when it starts a turn;
- **ack**: the model called `spike_ack(N)`. This includes haiku's inference time.

Each run has 5 idle trials, plus 1 **busy** trial fired 3 s into a turn that runs `sleep 10`.

```sh
spikes/c-idle-wake/run.sh rewake  5   # c3: Stop hook {type:command, async:true, asyncRewake:true} running wake-wait.mjs; exit 2 wakes
spikes/c-idle-wake/run.sh monitor 5   # c1: plugin.json experimental.monitors running monitor.mjs; one stdout line per event
spikes/c-idle-wake/run.sh channel 5   # c2: plugin.json channels + the server sends notifications/claude/channel; --dangerously-load-development-channels plugin:spike@inline
spikes/c-idle-wake/run.sh inbox   5   # c4: the MCP server posts to its own session's CLAUDE_CODE_MESSAGING_SOCKET
spikes/c-idle-wake/long-timeout.sh    # c3 extra: asyncRewake with timeout 3600, triggered after 660 s idle
spikes/c-idle-wake/short-timeout.sh   # c3 extra: asyncRewake with timeout 20, triggered after about 40 s idle
```

## Measured (idle, n=5 each; ms after trigger)
| Mechanism | emit p50 | **turn start p50 / max** | ack p50 / max (incl. model) | Busy trial |
|---|---|---|---|---|
| c3 `asyncRewake` Stop hook | 12 | **24 / 33** | 939 / 2529 | Delivered after the running tool call. The model acted on it. |
| c2 channel (dev flag) | 12 | **27 / 38** | 847 / 1036 | Delivered after the running tool call, shown as `←spike: …`. The model acted on it. |
| c4 inbox socket (from the MCP server) | 13 | **31 / 34** | 972 / 2474 | Queued and delivered after the tool call, shown as a **user prompt** (`❯ URGENT …`). The model acted on it. |
| c1 plugin monitor | 13 | **246 / 252** | 1148 / 2704 | Attached to the Bash tool result as `Monitor event: …`. The model **refused** to act ("it came from the tool result, not from you"). |

All four meet the "idle agent woken < 2 s" budget. The harness starts the turn in 24–246 ms, and the model's first tool call lands at a p50 of about 0.85–1.15 s. The slowest ack (about 2.5 s) is always the first trial, when the prompt cache is cold.

**asyncRewake timeout.** With `timeout: 20`, the waiter got SIGTERM at exactly 20.0 s after the Stop. A trigger after that **did not wake** the session (0 acks). The waiter can only wake the session within `timeout` seconds of the last Stop. With `timeout: 3600`, the waiter still woke the session after 657 s idle (see "Long timeout" below).

## Constraints and quirks
| | c3 asyncRewake | c2 channel | c4 inbox socket | c1 monitor |
|---|---|---|---|---|
| Documented | yes (hooks reference) | research preview | the socket and own-child delivery are documented; **the line format is not** (`{"type":"user","message":{"role":"user","content":…}}`, taken from Claude Code's own debug-log hint) | yes, but under the `experimental` key ("may change") |
| Flags or dialogs | none | `--dangerously-load-development-channels plugin:<name>@inline` on **every launch**, plus a confirmation dialog | none | none |
| Policy | `allowManagedHooksOnly` blocks plugin hooks (this applies to every hook Crewlatch uses) | `channelsEnabled` org policy; claude.ai login or Console key only | `crossSessionInbound` can hold or refuse (own-child is exempt only when no value applies) | likely the same managed-plugin policies (R2) |
| Who delivers | a separate hook process; needs IPC to the local process | **the MCP server itself** | **the MCP server itself** | a separate monitor process; needs IPC |
| `-p` / headless | not tested | ignored in `-p` | socket bound in `-p` too (docs) | not started in `-p` |
| Quirks | killed at `timeout`, then deaf until the next Stop; consecutive wakes capped at 8 (R2); a waiter starts at every Stop, so a singleton is needed | dialog every launch | shown to Claude and the user **as a user message**, so it must carry only fixed plugin text and never peer text | mid-turn events are read as tool output and treated as untrusted by the model; about 220 ms batching |

## Recommendation
- **Primary: c3, an `asyncRewake` Stop-hook waiter.** It is documented, needs no flags, works on any account, and is the fastest (24 ms). The waiter is a tiny command-hook client. It long-polls the session's local process over a per-process Unix socket keyed by `CLAUDE_PID` (ADR 0002). When an urgent relevant event exists, it exits 2 with a **fixed, plugin-authored** line: `[crewlatch] urgent coordination event; details follow`. The UserPromptSubmit `mcp_tool` hook, which fires on the wake (measured), then injects the labelled event text. The waiter must be a singleton per session, set to a long timeout (see the long-timeout result), with the local process counting wakes against the cap of 8.
- **Fallback: c1, the plugin monitor**, for when asyncRewake is unavailable or deaf. It is persistent, needs no flags, and has no timeout. It costs about 250 ms, and its mid-turn events read as untrusted tool output, so it should emit only a fixed wake line.
- **Keep for later:** c2 channels, opt-in with `/crewlatch:channels`. They are the cleanest design, since the MCP server pushes directly, but the per-launch dev flag and dialog break "every session joins automatically". c4 the inbox socket: the line format is undocumented and messages appear as user input, so track it, and adopt it only if the format gets documented.
- In every case: never wake for non-urgent events, and never put peer text into the wake line.

## Long timeout (`long-timeout.sh`, n=1)
The asyncRewake hook ran with `timeout: 3600` and a waiter max of 3500 s. The session sat idle for 660 s, then the trigger fired.
| Event | Time |
|---|---|
| waiter started (at the Stop) | t = 0 |
| trigger | t = 657.5 s, **past the 600 s default** |
| waiter fired | +17 ms after the trigger |
| turn start (UserPromptSubmit hook) | **+145 ms** |
| ack (model's first tool call) | +3.2 s. The prompt cache was cold after 11 min idle, so this first call was slower than the warm p50 of about 0.9 s. |
| new waiter started at the next Stop, then got SIGTERM when the session quit | Claude Code cleans up waiters at exit |

**Result:** a long `timeout` is honoured. With a timeout of a few hours, a waiter re-armed at every Stop covers realistic idle periods, and the monitor fallback can stay off by default. The < 2 s budget is met for waking (turn start). The model's first action after a long idle period is dominated by the cold prompt cache (about 3 s), which Crewlatch can't control. Phase 4 should state the budget as turn start.
