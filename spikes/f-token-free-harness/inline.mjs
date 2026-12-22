// With defaultEnabled:false, does enabledPlugins["<name>@inline"] turn a --plugin-dir plugin on, and from which settings file?
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { count, runP, sandbox } from './lib.mjs';
import { startStub } from './stub.mjs';
const where = process.argv[2];
const sb = sandbox('e-session-identity'); const stub = await startStub(() => [{ text: 'ok' }]);
const mf = join(sb.plugin, '.claude-plugin/plugin.json'); const m = JSON.parse(readFileSync(mf, 'utf8'));
writeFileSync(mf, JSON.stringify({ ...m, defaultEnabled: false }));
const s = JSON.stringify({ enabledPlugins: { 'spike@inline': true } });
if (where !== 'flag') { mkdirSync(join(sb.proj, '.claude')); writeFileSync(join(sb.proj, '.claude', where), s); }
await runP(sb, stub, where === 'flag' ? ['--settings', s, 'go'] : ['go']);
console.log(where, '→ started:', count(sb.server(), (e) => e.ev === 'start') === 1);
await stub.close();
