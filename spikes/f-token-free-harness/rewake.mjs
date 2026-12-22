// The crash warning's transport: an asyncRewake Stop hook exiting 2 starts a turn and its stderr reaches the model. Usage: rewake.mjs p|interactive
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { count, interactive, ready, runP, sandbox, sleep, until } from './lib.mjs';
import { startStub } from './stub.mjs';
const mode = process.argv[2];
const sb = sandbox('e-session-identity'); const stub = await startStub(() => [{ text: 'ok' }]);
writeFileSync(join(sb.plugin, 'bin/w.mjs'), `import{existsSync,writeFileSync}from'node:fs';const f=${JSON.stringify(join(sb.logs, 'told'))};if(existsSync(f))process.exit(0);writeFileSync(f,'');setTimeout(()=>{console.error('NONCE-REWAKE-LINE');process.exit(2)},300);`);
const hp = join(sb.plugin, 'hooks/hooks.json'); const h = JSON.parse(readFileSync(hp, 'utf8'));
h.hooks.Stop[0].hooks.push({ type: 'command', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/bin/w.mjs'], async: true, asyncRewake: true, timeout: 14400 }); writeFileSync(hp, JSON.stringify(h));
const seen = () => stub.requests.filter((r) => JSON.stringify(r.body).includes('NONCE-REWAKE-LINE')).length;
if (mode === 'p') await runP(sb, stub, ['go']);
else { const s = interactive(sb, stub); await ready(sb, s); s.say('go'); await until(() => count(sb.hooks(), (x) => x.tag === 'stop') >= 1, 'stop'); const t = Date.now(); try { await until(() => seen() > 0, 'rewake', 8000); console.log('woke', Date.now() - t, 'ms after Stop (300 ms of it is the hook)'); } catch (e) { console.log(String(e)); } await sleep(500); await s.quit(); }
console.log(mode, 'requests with the line:', seen(), 'of', stub.requests.length, '· prompts fired:', count(sb.hooks(), (x) => x.tag === 'prompt'));
const b = stub.requests.find((r) => JSON.stringify(r.body).includes('NONCE-REWAKE-LINE')); if (b) { const j = JSON.stringify(b.body.messages.at(-1)); const i = j.indexOf('NONCE'); console.log('as seen by the model: …' + j.slice(Math.max(0, i - 260), i + 60)); }
await stub.close();
