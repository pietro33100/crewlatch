#!/usr/bin/env node
// Summarize spike c logs: per nonce, t0 (trigger) → emit (mechanism) → prompt hook → ack.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
const read = (f) => {
  try {
    return readFileSync(join(dir, f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
const trig = read('trigger.jsonl');
const all = [...read('server.jsonl'), ...read('monitor.jsonl'), ...read('wake.jsonl'), ...read('hooks.jsonl')].sort((a, b) => a.t - b.t);
const rows = [];
for (const { nonce, t0 } of trig) {
  const emit = all.find((r) => r.nonce === nonce && /_sent|_emit|_fire/.test(r.ev));
  const ack = all.find((r) => r.ev === 'ack' && r.nonce === nonce);
  const prompt = all.find((r) => r.ev === 'hook_recv' && r.args?.event === 'prompt' && r.t > t0 && (!ack || r.t < ack.t));
  const f = (r) => (r ? Math.round(r.t - t0) : null);
  rows.push({ nonce, emit_ms: f(emit), prompt_hook_ms: f(prompt), ack_ms: f(ack) });
}
console.table(rows);
const idle = rows.filter((r) => !r.nonce.startsWith('busy') && r.ack_ms != null);
const stat = (k) => {
  const v = idle.map((r) => r[k]).filter((x) => x != null).sort((a, b) => a - b);
  return v.length ? `n=${v.length} p50=${v[Math.floor(v.length / 2)]} max=${v.at(-1)}` : 'n=0';
};
console.log(`idle: emit ${stat('emit_ms')} | prompt-hook ${stat('prompt_hook_ms')} | ack ${stat('ack_ms')}`);
const extra = all.filter((r) => /inbox_answer|inbox_error|inbox_mode|monitor_start|waiter_(start|timeout|sigterm)|channel/.test(r.ev ?? ''));
for (const r of extra.slice(0, 12)) console.log(JSON.stringify({ ev: r.ev, nonce: r.nonce, answer: r.answer, err: r.err, has_socket: r.has_socket }));
