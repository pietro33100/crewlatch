#!/usr/bin/env bash
# Spike e: session identity across startup, /compact, /clear and --resume (interactive, pty-driven).
# Usage: spikes/e-session-identity/run.sh   (first run in a new folder: answers the trust dialog)
set -u
. "$(dirname "$0")/../_shared/env.sh" e-session-identity
cnt() { grep -c "$2" "$LOGS/$1" 2>/dev/null || true; }
waitn() { for ((i=0;i<1200;i++)); do [ "$(cnt "$1" "$2")" -ge "$3" ] && return 0; sleep 0.1; done; echo "timeout: $2 >= $3" >&2; }
spike_setup
isession --debug-file "$LOGS/debug.log"
sleep 5; screen 12 | grep -q 'Trust this folder\|Trustthisfolder' && { key down; key enter; }
waitn server.jsonl '"ev":"start"' 1; sleep 2
say "Reply with just: ok";  waitn hooks.jsonl '"tag":"stop"' 1
say "/compact";             waitn hooks.jsonl '"src":"compact"' 1; sleep 2
say "Reply with just: ok2"; waitn hooks.jsonl '"tag":"stop"' 2
say "/clear";               waitn hooks.jsonl '"source":"clear"' 1; sleep 2
say "Reply with just: ok3"; waitn hooks.jsonl '"tag":"stop"' 3
quit; sleep 4
A=$(jq -r 'select(.tag=="session_start" and .source=="startup") | .session_id' "$LOGS/hooks.jsonl" | head -1)
isession --resume "$A" --debug-file "$LOGS/debug-resume.log"
waitn server.jsonl '"ev":"start"' 2; sleep 3
say "Quote verbatim every string in your context starting with NONCE-SS-CMD-E, with its source= suffix, one per line."
waitn hooks.jsonl '"tag":"stop"' 4; sleep 1; screen 6
quit; sleep 4
echo "-- hook inputs (command hooks) and the server process"
jq -c '{tag, source, reason, session_id, env_session_id, pid}' "$LOGS/hooks.jsonl"
jq -c 'select(.ev=="start" or .ev=="hook_recv" or .ev=="stdin_closed" or .ev=="sigterm") | {ev, pid, env_session_id, args}' "$LOGS/server.jsonl"
