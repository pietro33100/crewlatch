---
description: Join this repo's Crewlatch room with an invite code
argument-hint: <invite> [your name]
disable-model-invocation: true
---

Join this repo's Crewlatch room for me. What I typed: `$ARGUMENTS`

1. The first word is the invite code. Anything after it is the display name to use. If I gave no name, ask me for one; teammates will see it. Don't take a name from my system or git settings.
2. Show me the relay address in `.crewlatch.json`, and stop if that file is missing.
3. Run this with the Bash tool: `crewlatch join <invite> --name "<name>"`. If the shell can't find `crewlatch`, use its full path in its place: `"${CLAUDE_PLUGIN_ROOT}/bin/crewlatch"`.
4. Tell me what it printed. Don't repeat the invite code.
