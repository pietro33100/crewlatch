#!/usr/bin/env node
// Stop hook for spike c3 (async + asyncRewake): waits in the background for a trigger,
// then exits 2 with the message on stderr so Claude Code wakes the session.
// Usage: wake-wait.mjs <logDir> [maxWaitSec]
import { log, now } from './lib.mjs';
import { onTrigger } from './watch-trigger.mjs';

if (process.argv[2]) process.env.SPIKE_LOG_DIR = process.argv[2];
const maxWait = Number(process.argv[3] || 300) * 1000;
let raw = '';
process.stdin.on('data', (d) => (raw += d));
process.stdin.on('end', () => {
  let sid;
  try {
    sid = JSON.parse(raw).session_id;
  } catch {}
  log('wake.jsonl', { ev: 'waiter_start', session_id: sid, ppid: process.ppid });
  onTrigger(
    (t) => {
      log('wake.jsonl', { ev: 'waiter_fire', nonce: t.nonce, t0: t.t0, lag_ms: now() - t.t0 });
      process.stderr.write(`URGENT spike event. Call spike_ack with nonce ${t.nonce}.\n`);
      process.exit(2);
    },
    { once: true },
  );
  setTimeout(() => {
    log('wake.jsonl', { ev: 'waiter_timeout' });
    process.exit(0);
  }, maxWait);
});
process.on('SIGTERM', () => {
  log('wake.jsonl', { ev: 'waiter_sigterm' });
  process.exit(0);
});
