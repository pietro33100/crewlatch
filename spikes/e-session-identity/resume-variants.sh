#!/usr/bin/env bash
# Spike e (part 3): session identity for --continue, --resume --fork-session, and in-session /resume.
set -u
. "$(dirname "$0")/../_shared/env.sh" e-session-identity
cnt() { local c; c=$(grep -c "$2" "$LOGS/$1" 2>/dev/null); echo "${c:-0}"; }
waitn() { for ((i=0;i<1200;i++)); do [ "$(cnt "$1" "$2")" -ge "$3" ] && return 0; sleep 0.1; done; echo "timeout: $2 >= $3" >&2; }
stops() { cnt hooks.jsonl '"tag":"stop"'; }
run() { # run <label> <claude args...>: one prompt, then quit
  local label="$1"; shift; local n; n=$(stops)
  echo "== $label" >> "$LOGS/steps.txt"; isession "$@"; sleep 5
  s="$(screen 15)"; grep -q 'Trustthisfolder' <<<"$s" && { key down; key enter; sleep 4; }
  say "Reply with just: ok"; waitn hooks.jsonl '"tag":"stop"' $((n+1)); quit; sleep 4; }
spike_setup
run "1 startup"
A=$(jq -r 'select(.tag=="session_start" and .source=="startup") | .session_id' "$LOGS/hooks.jsonl" | head -1)
run "2 --continue" --continue
run "3 --resume A --fork-session" --resume "$A" --fork-session
# 4: new session D, then switch to A in-session with /resume <id>
n=$(stops); isession; sleep 5; say "Reply with just: ok"; waitn hooks.jsonl '"tag":"stop"' $((n+1))
say "/resume $A"; sleep 6; screen 6
say "Reply with just: ok"; waitn hooks.jsonl '"tag":"stop"' $((n+2)); quit; sleep 4
echo "-- command hooks (tag, source/reason, session, pid of hook, CLAUDE_PID-equivalent not logged)"
jq -r '[.tag, (.source // .reason // ""), .session_id[0:8], .env_session_id[0:8]] | @tsv' "$LOGS/hooks.jsonl" | grep -v '^prompt'
echo "-- server processes and mcp_tool SessionStart calls"
jq -r 'select(.ev=="start" or (.ev=="hook_recv" and .args.event=="session_start")) | [.ev, .pid, (.env_session_id // "")[0:8], (.args.source // ""), (.args.session // "")[0:8]] | @tsv' "$LOGS/server.jsonl"
grep -h 'mcp_tool hook skipped' "$LOGS"/debug*.log 2>/dev/null | head -3
echo "A=${A:0:8}"
