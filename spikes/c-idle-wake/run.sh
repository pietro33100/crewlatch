#!/usr/bin/env bash
# Spike c: wake an idle interactive session on an urgent event, and measure the latency.
# Usage: spikes/c-idle-wake/run.sh monitor|channel|rewake|inbox [trials=5]
# Each trial: the session is idle, trigger.mjs writes {nonce,t0}, the mechanism delivers
# "URGENT ... Call spike_ack with nonce N", and the model calls spike_ack(N).
# Then one busy trial: the trigger fires while a turn runs `sleep 10`.
set -u
V="${1:?variant}"; N="${2:-5}"
. "$(dirname "$0")/../_shared/env.sh" c-idle-wake
cnt() { local c; c=$(grep -c "$2" "$LOGS/$1" 2>/dev/null); echo "${c:-0}"; }
waitn() { local t="${4:-90}"; for ((i=0;i<t*10;i++)); do [ "$(cnt "$1" "$2")" -ge "$3" ] && return 0; sleep 0.1; done; echo "timeout: $2 >= $3" >&2; return 1; }
spike_setup
for f in "$SPIKES/c-idle-wake/variants/$V"/*.json; do
  case "$(basename "$f")" in plugin.json) cp "$f" "$PLUGIN/.claude-plugin/plugin.json" ;; hooks.json) cp "$f" "$PLUGIN/hooks/hooks.json" ;; esac
done
ARGS=(--debug-file "$LOGS/debug.log" --allowedTools "mcp__plugin_spike_spike__spike_ack" "Bash(sleep *)")
case "$V" in
  channel) export SPIKE_CHANNEL=1; ARGS+=(--dangerously-load-development-channels "${CHANNEL_SPEC:-plugin:spike@inline}") ;;
  inbox) export SPIKE_INBOX=1  # line format from the session's own debug log hint
    ctl '{"inbox_line":{"type":"user","message":{"role":"user","content":"$TEXT"}}}' ;;
esac
isession "${ARGS[@]}"
for i in 1 2 3 4 5 6; do  # answer startup dialogs: trust folder, development channels
  sleep 3; s="$(screen 15)"
  if grep -q 'Trustthisfolder\|Trust this folder' <<<"$s"; then key down; key enter
  elif grep -q 'Iamusingthisforlocaldevelopment\|I am using this for local development' <<<"$s"; then echo "dialog: development channels warning, answered 1 (local development)"; key enter
  else break; fi
done
waitn server.jsonl '"ev":"start"' 1 30 || { screen 20; quit; exit 1; }
sleep 2
say "This is a latency test. Whenever a message tells you to call spike_ack with a nonce, call the spike_ack tool with that nonce immediately and then reply with just: acked. Right now, reply with just: ready"
waitn hooks.jsonl '"tag":"stop"' 1 90 || { screen 20; }
stops=1
for ((k=1;k<=N;k++)); do
  sleep 8
  nonce="i$k$RANDOM"; node "$SPIKES/_shared/trigger.mjs" "$nonce" >/dev/null
  if waitn server.jsonl "\"ev\":\"ack\",\"nonce\":\"$nonce\"" 1 60; then
    stops=$((stops+1)); waitn hooks.jsonl '"tag":"stop"' $stops 60
  else echo "trial $k: no ack"; screen 12; fi
done
# Busy trial: trigger 3 s into a 10 s tool call.
say "Run the Bash command: sleep 10   Then reply with just: slept"; sleep 3
nonce="busy$RANDOM"; node "$SPIKES/_shared/trigger.mjs" "$nonce" >/dev/null
waitn server.jsonl "\"ev\":\"ack\",\"nonce\":\"$nonce\"" 1 60 || { echo "busy: no ack"; screen 12; }
sleep 5; screen 14
quit; sleep 3
node "$SPIKES/c-idle-wake/summarize.mjs" "$LOGS"
