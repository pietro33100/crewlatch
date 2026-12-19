#!/usr/bin/env bash
# Spike a: mcp_tool PreToolUse hook into the plugin's own MCP server.
# Usage: spikes/a-mcp-tool-hook/run.sh latency|command|slow|crash|late|formats|substitution
set -u
. "$(dirname "$0")/../_shared/env.sh" a-mcp-tool-hook
HT="node $SPIKES/_shared/hooktimes.mjs"
P=(-p --permission-mode acceptEdits --debug-file "$LOGS/debug.log")
TEN="Make 10 separate Edit tool calls to src/free.txt, strictly one call per turn step (never in parallel): each call appends one new line with the next number 1..10. Then reply 'done'."

case "${1:-}" in
latency) # mcp_tool hook, happy path, 10 edits + 1 deny
  spike_setup; ctl '{"deny_substr":"locked"}'
  cc "${P[@]}" "$TEN Finally try once to append 'y' to src/locked.txt with Edit and quote any error verbatim." < /dev/null
  $HT "$LOGS/debug.log" ;;
command) # same, but a command hook (node process per call) for comparison
  spike_setup; cp "$SPIKES/a-mcp-tool-hook/variants/command.json" "$PLUGIN/hooks/hooks.json"
  cc "${P[@]}" "$TEN" < /dev/null
  $HT "$LOGS/debug.log" ;;
slow) # server answers after 5 s; hook timeout is 2 s
  spike_setup; ctl '{"delay_ms":5000}'
  time cc "${P[@]}" "Append a line 'slow' to src/free.txt with one Edit call. Report the tool result verbatim." < /dev/null
  $HT "$LOGS/debug.log"; grep -n -i -E 'mcp_tool|timed out|timeout|cancel' "$LOGS/debug.log" | grep -v 'hooks module' | head; tail -2 "$PROJ/src/free.txt" ;;
crash) # server exits on the first hook call; then two more edits
  spike_setup; ctl '{"crash_on_hook":true}'
  cc "${P[@]}" "Make 3 separate Edit calls to src/free.txt, one at a time, appending lines a, b, c. Report each tool result verbatim." < /dev/null
  grep -n -i -E 'mcp_tool|spike.*(clos|exit|reconnect|fail|error)|not connected' "$LOGS/debug.log" | grep -v 'hooks module' | head -20
  grep -c '"ev":"start"' "$LOGS/server.jsonl"; cat "$PROJ/src/free.txt" ;;
late) # server takes 20 s to answer initialize
  spike_setup
  time SPIKE_INIT_DELAY_MS=20000 cc "${P[@]}" "Immediately append a line 'late' to src/free.txt with one Edit call. Report the tool result verbatim." < /dev/null
  grep -n -i -E 'mcp_tool|spike.*(connect|timeout|pending)|not connected' "$LOGS/debug.log" | grep -v 'hooks module' | head -20
  $HT "$LOGS/debug.log"; cat "$LOGS/server.jsonl" | cut -c1-160 ;;
formats) # non-JSON text, isError, and empty content
  for mode in plain error empty; do
    spike_setup; ctl "{\"return\":\"$mode\"}"
    echo "== $mode"; cc "${P[@]}" "Append a line '$mode' to src/free.txt with one Edit call. Report the tool result verbatim, including any hook messages." < /dev/null
    grep -n -E 'mcp_tool|Hook PreToolUse|hook JSON|plain text|non-blocking' "$LOGS/debug.log" | grep -v 'hooks module' | cut -c1-220 | head -8
    tail -1 "$PROJ/src/free.txt"
  done ;;
substitution) # ${...} edge cases: missing paths, booleans, interpolation, Stop
  spike_setup; cp "$SPIKES/a-mcp-tool-hook/variants/substitution.json" "$PLUGIN/hooks/hooks.json"
  cc -p "Append a line 'z' to src/free.txt with one Edit call. Reply done." --permission-mode acceptEdits < /dev/null
  jq -c 'select(.ev=="hook_recv") | .args' "$LOGS/server.jsonl" | sed "s|$HOME|~|g" ;;
*) echo "usage: $0 latency|command|slow|crash|late|formats|substitution  (interactive crash: crash-interactive.sh)"; exit 2 ;;
esac
