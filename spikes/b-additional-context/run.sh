#!/usr/bin/env bash
# Spike b: additionalContext from mcp_tool hooks (UserPromptSubmit, PostToolUse, PostToolBatch,
# SessionStart per source) compared with a command hook on SessionStart.
# Usage: spikes/b-additional-context/run.sh
set -u
. "$(dirname "$0")/../_shared/env.sh" b-additional-context
spike_setup
ctl '{"inject":{"prompt":"NONCE-UPS-4K1","post":"NONCE-POST-9X3","post_batch":"NONCE-BATCH-2M8","session_start":"NONCE-SS-MCP-5T6"}}'
ASK="List every string that starts with NONCE- anywhere in your context (system reminders included), one per line, each with where it appeared. Output nothing else."
D=(--debug-file "$LOGS/debug.log")

echo "== 1. startup: Read a file, then list nonces"
cc -p "Read src/free.txt with the Read tool. Then: $ASK" --output-format json "${D[@]}" < /dev/null > "$LOGS/r1.json"
SID=$(jq -r .session_id "$LOGS/r1.json"); jq -r .result "$LOGS/r1.json"

echo "== 2. resume"
cc -p --resume "$SID" "$ASK Only those that arrived since my previous message." --output-format json "${D[@]}" < /dev/null | jq -r .result

echo "== 3. compact, then ask"
cc -p --resume "$SID" "/compact" "${D[@]}" < /dev/null | tail -3
cc -p --resume "$SID" "$ASK" --output-format json "${D[@]}" < /dev/null | jq -r .result

echo "== which hooks ran (server: mcp_tool; hooks.jsonl: command)"
jq -c 'select(.ev=="hook_recv") | {event: .args.event, source: .args.source}' "$LOGS/server.jsonl" | sort | uniq -c
jq -c '{tag, src: .source, reason}' "$LOGS/hooks.jsonl" | sort | uniq -c
grep -E 'mcp_tool .*(skip|SessionStart)|SessionStart.*mcp' "$LOGS/debug.log" | cut -c1-200 | sort | uniq | head
echo "session=$SID"
