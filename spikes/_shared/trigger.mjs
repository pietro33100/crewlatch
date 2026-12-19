#!/usr/bin/env node
// Fire one urgent spike event: write {nonce, t0} to $SPIKE_LOG_DIR/trigger.
// Usage: SPIKE_LOG_DIR=... trigger.mjs [nonce]
import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { log, logDir, now } from './lib.mjs';

const nonce = process.argv[2] || 'n' + Math.random().toString(36).slice(2, 8);
const t0 = now();
const tmp = join(logDir(), 'trigger.tmp');
writeFileSync(tmp, JSON.stringify({ nonce, t0 }));
renameSync(tmp, join(logDir(), 'trigger')); // atomic replace
log('trigger.jsonl', { ev: 'trigger', nonce, t0 });
process.stdout.write(nonce + '\n');
