#!/usr/bin/env bash
# Spike c (extra): does an asyncRewake hook with timeout 3600 still wake the session after 660 s idle,
# past the 600 s default? Uses its own work dir so it can run beside other spikes.
set -u
. "$(dirname "$0")/../_shared/env.sh" c-idle-wake-long
spike_setup() { rm -rf "$WORK"; mkdir -p "$WORK"; cp -R "$SPIKES/c-idle-wake/plugin" "$PLUGIN"; mkdir -p "$PLUGIN/bin" "$LOGS"; cp "$SPIKES"/_shared/*.mjs "$PLUGIN/bin/";
  mkdir -p "$PROJ" && (cd "$PROJ" && git init -q && echo x > a.txt && git add -A && git -c user.email=s@example.invalid -c user.name=s commit -qm i); ctl '{}'; }
spike_setup
sed -e 's/"timeout": 600/"timeout": 3600/' -e 's/wake-wait.mjs\\" \\"${CLAUDE_PLUGIN_ROOT}\/logs\\" 590/wake-wait.mjs\\" \\"${CLAUDE_PLUGIN_ROOT}\/logs\\" 3500/' \
  "$SPIKES/c-idle-wake/variants/rewake/hooks.json" > "$PLUGIN/hooks/hooks.json"
grep -o '"timeout": 3600\|logs\\" 3500' "$PLUGIN/hooks/hooks.json"
isession --allowedTools mcp__plugin_spike_spike__spike_ack; sleep 6
s="$(screen 15)"; grep -q 'Trustthisfolder' <<<"$s" && { key down; key enter; sleep 4; }
say "When a message tells you to call spike_ack with a nonce, call it, then reply: acked. Now reply: ready"
sleep 660
node "$SPIKES/_shared/trigger.mjs" long660 >/dev/null; sleep 15
echo "waiter events:"; jq -c '{ev, t: (.t|floor)}' "$LOGS/wake.jsonl"
echo "acks: $(grep -c '"ev":"ack"' "$LOGS/server.jsonl")"
quit; sleep 3
