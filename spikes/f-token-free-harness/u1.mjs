// U1 with no tokens: a hook reaches the unlisted _hook, its deny is applied, and no request names _hook.
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { runP, sandbox } from './lib.mjs';
import { startStub } from './stub.mjs';
const sb = sandbox('d-hidden-tool', { hidden: true, deny_substr: 'locked' });
const file = join(sb.proj, 'src/locked.txt'), free = join(sb.proj, 'src/free.txt');
const stub = await startStub((_b, i) =>
  i === 0 ? [{ tool: 'Read', input: { file_path: file } }, { tool: 'Read', input: { file_path: free } }]
  : i === 1 ? [{ tool: 'Edit', input: { file_path: file, old_string: 'two', new_string: 'TWO' } }]
  : i === 2 ? [{ tool: 'Edit', input: { file_path: free, old_string: 'one', new_string: 'ONE' } }]
  : [{ text: 'done' }]);
const r = await runP(sb, stub, ['--permission-mode', 'acceptEdits', '--output-format', 'json', 'go']);
console.log('exit', r.code, r.sig, `${r.ms} ms`); console.log('out', r.out.slice(0, 400)); console.log('err', r.err.slice(0, 400));
console.log('requests', stub.requests.length, stub.requests.map((q) => (q.main ? `main(${q.body.tools.length} tools)` : 'aux')).join(' '), 'other', stub.other);
console.log('server', JSON.stringify(sb.server().map((e) => [e.ev, e.advertised ?? e.args?.path ?? e.out?.slice(0, 60) ?? ''])));
console.log('_hook in requests:', stub.requests.filter((q) => JSON.stringify(q.body).includes('_hook')).length);
const last = stub.requests.filter((q) => q.main).at(-1)?.body.messages ?? [];
console.log('tool results:', JSON.stringify(last.flatMap((m) => Array.isArray(m.content) ? m.content.filter((c) => c.type === 'tool_result').map((c) => [c.is_error ?? false, JSON.stringify(c.content).slice(0, 220)]) : [])));
console.log('files', JSON.stringify([readFileSync(file, 'utf8'), readFileSync(free, 'utf8')]));
await stub.close();
