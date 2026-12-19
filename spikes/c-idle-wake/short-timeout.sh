#!/usr/bin/env bash
# Spike c (extra): an asyncRewake waiter with hook timeout 20 s; trigger at ~40 s idle. Is it killed, and does the session stay asleep?
set -u
. "$(dirname "$0")/../_shared/env.sh" c-idle-wake
spike_setup
sed 's/"timeout": 600/"timeout": 20/' "$SPIKES/c-idle-wake/variants/rewake/hooks.json" > "$PLUGIN/hooks/hooks.json"
isession --allowedTools mcp__plugin_spike_spike__spike_ack; sleep 6
s="$(screen 15)"; grep -q 'Trustthisfolder' <<<"$s" && { key down; key enter; sleep 4; }
say "When a message tells you to call spike_ack with a nonce, call it, then reply: acked. Now reply: ready"; sleep 40
node "$SPIKES/_shared/trigger.mjs" short1 >/dev/null; sleep 8
echo "waiter events:"; jq -c '{ev, t: (.t|floor)}' "$LOGS/wake.jsonl"
echo "acks: $(grep -c '"ev":"ack"' "$LOGS/server.jsonl")"
quit; sleep 3
