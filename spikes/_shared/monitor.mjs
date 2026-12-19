#!/usr/bin/env node
// Plugin background monitor for spike c1: prints one stdout line per trigger.
// Usage: monitor.mjs <logDir>
import { log, now } from './lib.mjs';
import { onTrigger } from './watch-trigger.mjs';

if (process.argv[2]) process.env.SPIKE_LOG_DIR = process.argv[2];
log('monitor.jsonl', { ev: 'monitor_start', cwd: process.cwd(), ppid: process.ppid });
onTrigger((t) => {
  process.stdout.write(`URGENT spike event. Call spike_ack with nonce ${t.nonce}.\n`);
  log('monitor.jsonl', { ev: 'monitor_emit', nonce: t.nonce, t0: t.t0, lag_ms: now() - t.t0 });
});
process.on('SIGTERM', () => {
  log('monitor.jsonl', { ev: 'monitor_sigterm' });
  process.exit(0);
});
