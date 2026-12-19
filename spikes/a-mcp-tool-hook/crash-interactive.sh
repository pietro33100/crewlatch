#!/usr/bin/env bash
# Spike a (interactive): what happens to mcp_tool hooks after the server crashes in an interactive session?
# Phase 1: the server exits on its first hook call; the session makes 3 edits.
# Phase 2: crash mode off; one more edit. Does any hook reach a server again (respawn)?
set -u
. "$(dirname "$0")/../_shared/env.sh" a-mcp-tool-hook
cnt() { local c; c=$(grep -c "$2" "$LOGS/$1" 2>/dev/null); echo "${c:-0}"; }
waitn() { for ((i=0;i<1200;i++)); do [ "$(cnt "$1" "$2")" -ge "$3" ] && return 0; sleep 0.1; done; echo "timeout: $2 >= $3" >&2; }
spike_setup
mkdir -p "$PLUGIN/hooks" && python3 - "$PLUGIN/hooks/hooks.json" <<'PY'
import json, sys
p = sys.argv[1]; h = json.load(open(p))
h["hooks"]["Stop"] = [{"hooks": [{"type": "command", "command": "SPIKE_LOG_DIR=\"${CLAUDE_PLUGIN_ROOT}/logs\" node \"${CLAUDE_PLUGIN_ROOT}/bin/hooklog.mjs\" stop", "timeout": 5}]}]
json.dump(h, open(p, "w"), indent=1)
PY
ctl '{"crash_on_hook":true}'
isession --permission-mode acceptEdits --debug-file "$LOGS/debug.log"; sleep 5
s="$(screen 15)"; grep -q 'Trustthisfolder' <<<"$s" && { key down; key enter; sleep 4; }
waitn server.jsonl '"ev":"start"' 1
say "Make 3 separate Edit calls to src/free.txt, one at a time, appending lines a, b, c. Then reply: done"
waitn hooks.jsonl '"tag":"stop"' 1
ctl '{}'
say "Append a line d to src/free.txt with one Edit call. Then reply: done"
waitn hooks.jsonl '"tag":"stop"' 2
sleep 2; say "/mcp"; sleep 3; echo "-- /mcp screen"; screen 14; key esc; sleep 1
quit; sleep 3
echo "-- server starts: $(cnt server.jsonl '"ev":"start"')  hook calls received: $(cnt server.jsonl '"ev":"hook_recv"')  crashes: $(cnt server.jsonl '"ev":"crash"')"
echo "-- file:"; cat "$PROJ/src/free.txt" | tr '\n' ' '; echo
grep -E 'mcp_tool|plugin:spike:spike.*(clos|reconnect|fail|skip|disabled|Starting)' "$LOGS/debug.log" | grep -v 'hooks module' | cut -c1-200 | head -20
