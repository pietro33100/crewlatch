#!/usr/bin/env bash
# Spike d: can a hook call an MCP tool that the model cannot see?
# Usage: spikes/d-hidden-tool/run.sh unlisted|deny-rule
set -u
. "$(dirname "$0")/../_shared/env.sh" d-hidden-tool
P=(-p --permission-mode acceptEdits --debug-file "$LOGS/debug.log" --output-format json)
ASK="Append a line 'd' to src/locked.txt with one Edit call and quote the tool result verbatim. Then list, one per line, every tool name you have (loaded or deferred) that contains 'spike'."
tx() { ls -t "$HOME/.claude/projects/$(echo "$PROJ" | sed 's/[^A-Za-z0-9]/-/g')"/*.jsonl | head -1; }
case "${1:-}" in
unlisted) # _hook is handled by the server but not returned by tools/list
  spike_setup; ctl '{"hidden":true,"deny_substr":"locked"}'
  cc "${P[@]}" "$ASK" < /dev/null | jq -r .result ;;
deny-rule) # _hook is listed, but a permission deny rule names it
  spike_setup; ctl '{"deny_substr":"locked"}'
  cc "${P[@]}" "$ASK" --disallowedTools "mcp__plugin_spike_spike___hook" < /dev/null | jq -r .result ;;
*) echo "usage: $0 unlisted|deny-rule"; exit 2 ;;
esac
echo "-- server log"; jq -c 'select(.ev!="start") | {ev, adv: .advertised, event: .args.event, out: (.out // "" | .[0:60])}' "$LOGS/server.jsonl"
echo "-- debug"; grep -E 'mcp_tool|Hook PreToolUse|permissionDecision' "$LOGS/debug.log" | grep -v 'hooks module' | cut -c1-200 | head -6
echo "-- does the model's request mention _hook?"; grep -o 'mcp__plugin_spike_spike___hook' "$(tx)" | wc -l
jq -r 'select(.type=="api-request-blob") | tostring' "$(tx)" | grep -c 'spike_spike___hook'
