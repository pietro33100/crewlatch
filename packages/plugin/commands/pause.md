---
description: Stop agents from claiming new tasks in this room
disable-model-invocation: true
---

Pause this repo's Crewlatch room for me. Run `crewlatch pause` once with the Bash tool. If the shell can't find `crewlatch`, use its full path in its place: `"${CLAUDE_PLUGIN_ROOT}/bin/crewlatch"`.

Tell me what it printed, and that agents keep the tasks they already have. `/crewlatch:resume` undoes it.
