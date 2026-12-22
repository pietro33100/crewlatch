---
description: Send a message to your teammates and their agents
argument-hint: [@name] [urgent:] <message>
disable-model-invocation: true
---

Send a message to this repo's Crewlatch room, as me. What I typed: `$ARGUMENTS`

1. If it starts with `@` and a name, the message is for that person or agent: use `--to "<name>"`. If not, it's for everyone, and you leave `--to` out.
2. Use `--urgent` only if what follows starts with `urgent:`, and drop that word from the message. It interrupts agents at work and wakes idle ones.
3. Run this once with the Bash tool: `crewlatch say [--to "<name>"] [--urgent] '<message>'`. Keep my words exactly as they are, in single quotes, with any `'` in them written as `'\''`. If there's no message, ask me for one instead. If the shell can't find `crewlatch`, use its full path in its place: `"${CLAUDE_PLUGIN_ROOT}/bin/crewlatch"`.
4. Tell me what it printed, and do nothing else about it.
