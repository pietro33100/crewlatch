#!/usr/bin/env bash
# Spike e (part 2): does SessionStart(resume) additionalContext from a command hook reach the model?
# The hook injects NONCE-SS-CMD-E-<random> source=<source>; the model can only quote the random part if it saw it.
set -u
. "$(dirname "$0")/../_shared/env.sh" e-session-identity
cnt() { grep -c "$2" "$LOGS/$1" 2>/dev/null || true; }
waitn() { for ((i=0;i<1200;i++)); do [ "$(cnt "$1" "$2")" -ge "$3" ] && return 0; sleep 0.1; done; echo "timeout: $2 >= $3" >&2; }
spike_setup
isession; sleep 5
say "Reply with just: ok"; waitn hooks.jsonl '"tag":"stop"' 1; quit; sleep 4
A=$(jq -r 'select(.tag=="session_start" and .source=="startup") | .session_id' "$LOGS/hooks.jsonl" | head -1)
isession --resume "$A"; waitn server.jsonl '"ev":"start"' 2; sleep 3
say "Quote verbatim every string in your context that starts with NONCE-SS-CMD-E-, one per line, nothing else."
waitn hooks.jsonl '"tag":"stop"' 2; sleep 1
echo "-- injected:"; jq -r 'select(.ev=="injected") | .additionalContext' "$LOGS/hooks.jsonl"
echo "-- model reply:"; screen 12 | grep -E 'NONCE|⏺' | tail -4
quit; sleep 3
