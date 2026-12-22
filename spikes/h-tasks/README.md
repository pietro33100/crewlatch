# Spike h: the nudge, and commands a person types

**Questions (Phase 5).** Can our Stop hook keep a turn going, though it is an `mcp_tool` hook? How often? Do our hooks see a shell command that a person types with `!`?

**Environment.** Claude Code 2.1.356, macOS 27, Node 24.18.0. Measured 2026-12-22 with spike f's stub (no tokens, no login) and spike g's plugin with other hooks.

## Commands
```sh
node spikes/h-tasks/tasks.mjs print  # additionalContext from an mcp_tool Stop hook, in `claude -p`
node spikes/h-tasks/tasks.mjs tty    # the same in a session, and what the person sees
node spikes/h-tasks/tasks.mjs chain  # many in a row, with and without a tool call between them
node spikes/h-tasks/tasks.mjs bang   # `!command` typed at the prompt
```

## Measured
| Question | Result |
|---|---|
| `additionalContext` from an `mcp_tool` Stop hook | The turn goes on, in `-p` and in a session. The model gets `<system-reminder>Stop hook additional context: …`, and the person sees `Stop hook says: …` |
| UserPromptSubmit for the part that follows | Doesn't run: one prompt hook, two Stop hooks |
| `${stop_hook_active}` | `"false"` at the first Stop, `"true"` at every later one of the same turn, tool calls or not |
| In a row, with a tool call after each | 10 of 10 went on |
| In a row, without a tool call | 8 went on; at the ninth Stop the turn ended |
| `!echo …` typed at the prompt | The command runs with no PreToolUse and no UserPromptSubmit hook. Claude then answers its output in a turn of its own, which ends with a Stop hook |

**Verdict.** The nudge can be our Stop hook's `additionalContext`. `stop_hook_active` would allow only one per turn, so the front has to keep its own count. What belongs to a turn (who started it, how much it has sent, what the person typed) isn't reset by a prompt hook here, so the front does that when it nudges. A person can always run a personal `crewlatch` command with `!`: our Bash guard never sees it.
