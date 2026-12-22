// The server exits on a hook call. Usage: crash.mjs p|interactive. Is the call retried? Is the server restarted?
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { count, interactive, ready, runP, sandbox, sleep, until } from './lib.mjs';
import { startStub } from './stub.mjs';
const mode = process.argv[2], once = process.argv[3] === 'once';
const sb = sandbox('a-mcp-tool-hook', { crash_on_hook: true });
const hp = join(sb.plugin, 'hooks/hooks.json'), h = JSON.parse(readFileSync(hp, 'utf8'));
const cmd = (tag) => [{ hooks: [{ type: 'command', command: `SPIKE_LOG_DIR="\${CLAUDE_PLUGIN_ROOT}/logs" node "\${CLAUDE_PLUGIN_ROOT}/bin/hooklog.mjs" ${tag}`, timeout: 5 }] }];
h.hooks.Stop = cmd('stop'); h.hooks.SessionStart = cmd('session_start'); writeFileSync(hp, JSON.stringify(h));
const free = join(sb.proj, 'src/free.txt');
let edits = 0;
const crashes = () => count(sb.server(), (e) => e.ev === 'crash');
const stub = await startStub((b, i) => {
  if (once && crashes() > 0) sb.setCtl({});
  const last = JSON.stringify(b.messages.at(-1));
  if (i === 0) return [{ tool: 'Read', input: { file_path: free } }];
  if (edits < 3 || (last.includes('one more') && edits < 4)) { const k = edits++; return [{ tool: 'Edit', input: { file_path: free, old_string: k === 0 ? 'one' : `v${k - 1}`, new_string: `v${k}` } }]; }
  return [{ text: 'done' }];
});
const t0 = Date.now();
if (mode === 'p') await runP(sb, stub, ['--permission-mode', 'acceptEdits', 'go']);
else {
  const s = interactive(sb, stub, ['--permission-mode', 'acceptEdits']); await ready(sb, s);
  const stops = () => count(sb.hooks(), (x) => x.tag === 'stop');
  s.say('go'); await until(() => stops() >= 1, 'turn 1'); sb.setCtl({}); await sleep(500);
  s.say('one more'); await until(() => stops() >= 2, 'turn 2'); await s.quit();
}
const sv = sb.server();
console.log(mode, once ? 'once' : '', 'starts', count(sv, (e) => e.ev === 'start'), 'hook calls', count(sv, (e) => e.ev === 'hook_recv'), 'crashes', crashes(), 'edits asked', edits, 'file', readFileSync(free, 'utf8').trim());
console.log(readFileSync(join(sb.logs, 'debug.log'), 'utf8').split('\n').filter((l) => /mcp_tool/.test(l) && !/hooks module/.test(l)).map((l) => l.slice(0, 230)).slice(0, 14).join('\n'));
await stub.close(); console.log(`${Date.now() - t0} ms`);
