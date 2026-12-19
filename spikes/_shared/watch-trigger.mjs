// Wait for a trigger written after this process started.
import { readFileSync, watch } from 'node:fs';
import { join } from 'node:path';
import { logDir, now } from './lib.mjs';

export function onTrigger(cb, { once = false } = {}) {
  const started = now();
  const trig = join(logDir(), 'trigger');
  let last;
  const check = () => {
    let t;
    try {
      t = JSON.parse(readFileSync(trig, 'utf8'));
    } catch {
      return;
    }
    if (t.t0 < started || t.nonce === last) return;
    last = t.nonce;
    cb(t);
    if (once) {
      w.close();
      clearInterval(iv);
    }
  };
  const w = watch(logDir(), (_e, f) => f === 'trigger' && check());
  const iv = setInterval(check, 250);
  return () => {
    w.close();
    clearInterval(iv);
  };
}
