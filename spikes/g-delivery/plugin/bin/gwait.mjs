// The asyncRewake waiter: control.json's wait_mode decides. now = exit 2 at once; trigger = exit 2 when <logDir>/go is
// touched after it started; hold = stay. Logs how it ends. Usage: gwait.mjs <logDir>
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { log } from './lib.mjs';
const dir = (process.env.SPIKE_LOG_DIR = process.argv[2]);
const t0 = Date.now();
let raw = '';
const end = (how, code) => { log('wait.jsonl', { ev: 'end', how, after: Date.now() - t0 }); if (code === 2) process.stderr.write('[spike] urgent event; details follow.\n'); process.exitCode = code; process.exit(code); };
for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => end(s, 0));
process.stdin.on('data', (d) => (raw += d));
process.stdin.on('end', () => {
  const mode = JSON.parse(readFileSync(join(dir, 'control.json'), 'utf8')).wait_mode ?? 'hold';
  log('wait.jsonl', { ev: 'start', mode, session_id: JSON.parse(raw).session_id });
  if (mode === 'now') return setTimeout(() => end('fired', 2), 50);
  setInterval(() => { const go = join(dir, 'go'); if (existsSync(go) && statSync(go).mtimeMs > t0) end('fired', 2); }, 25);
});
