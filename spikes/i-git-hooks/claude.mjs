// Phase 6's questions about Claude Code, against the token-free stub.
// Usage: node spikes/i-git-hooks/claude.mjs env|bang|slow|slowp
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { interactive, ready, runP, sandbox, sleep, until } from '../f-token-free-harness/lib.mjs';
import { startStub } from '../f-token-free-harness/stub.mjs';

const which = process.argv[2];
const sb = sandbox('g-delivery', { hidden: true });
const root = '${CLAUDE_PLUGIN_ROOT}';
writeFileSync(join(sb.plugin, 'hooks/hooks.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node', args: [`${root}/bin/glog.mjs`, `${root}/logs`, 'session_start'], timeout: 5 }] }] } }));
const say = (...a) => console.log(`[${which}]`, ...a);
const envFile = join(sb.proj, 'src/env.txt');
// Names only.
const DUMP = `env | cut -d= -f1 | grep -E '^(CLAUDE|AI_AGENT)' | sort > src/env.txt`;
const names = () => existsSync(envFile) ? readFileSync(envFile, 'utf8').trim().split('\n').join(' ') : '(nothing)';
const bash = (command, more = {}) => ({ tool: 'Bash', input: { command, description: 'x', ...more } });
const main = (stub) => stub.requests.filter((q) => q.main);
/** Everything the model has been told since it last spoke. */
const news = (body) => {
  const ms = body.messages; let i = ms.length - 1;
  while (i >= 0 && ms[i].role !== 'assistant') i -= 1;
  return JSON.stringify(ms.slice(i + 1)).replaceAll(sb.root, 'ROOT').slice(0, 1500);
};
const SLOW = [bash('echo begin; sleep 6; echo end', { timeout: 2000 })];

const cases = {
  async env() {
    const stub = await startStub((_b, i) => i === 0 ? [bash(DUMP)] : [{ text: 'ok' }]);
    await runP(sb, stub, ['--dangerously-skip-permissions', 'go']);
    say('Bash tool:', names());
    await stub.close();
  },
  async bang() {
    const stub = await startStub(() => [{ text: 'ok' }]);
    const s = interactive(sb, stub);
    await ready(sb, s);
    s.say(`!${DUMP}`);
    await until(() => existsSync(envFile), 'the file').catch(() => say('screen:\n' + s.screen(20)));
    await sleep(500);
    say('typed with !:', names());
    await s.quit(); await stub.close();
  },
  // A command that outlives its timeout, in a session: what is the model told, and when it ends?
  async slow() {
    const stub = await startStub((_b, i) => i === 0 ? SLOW : [{ text: `answer ${i}` }]);
    const s = interactive(sb, stub, ['--allowedTools', 'Bash']);
    await ready(sb, s);
    const t = Date.now();
    s.say('go');
    await until(() => main(stub).length >= 3, 'the request after it ended', 30_000).catch(() => say('no third request\n' + s.screen(20)));
    for (const q of main(stub).slice(1)) say(`+${q.t - t} ms:`, news(q.body));
    await s.quit(); await stub.close();
  },
  // The same in `claude -p`.
  async slowp() {
    const stub = await startStub((_b, i) => i === 0 ? SLOW : [{ text: `answer ${i}` }]);
    const r = await runP(sb, stub, ['--allowedTools', 'Bash', '--output-format', 'json', 'go']);
    const t = main(stub)[0].t;
    say('exit', r.code, 'in', r.ms, 'ms');
    for (const q of main(stub).slice(1)) say(`+${q.t - t} ms:`, news(q.body));
    await stub.close();
  },
};
await cases[which]();
process.exit(0);
