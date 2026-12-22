// Phase 5's questions about Claude Code, one case per run, against the token-free stub.
// Usage: node spikes/h-tasks/tasks.mjs print|tty|chain|bang
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { interactive, ready, runP, sandbox, sleep, until } from '../f-token-free-harness/lib.mjs';
import { startStub } from '../f-token-free-harness/stub.mjs';

const which = process.argv[2];
const NUDGE = 'NUDGE-NONCE claim the next task';
const sb = sandbox('g-delivery', { hidden: true, inject: { stop: NUDGE } });
const root = '${CLAUDE_PLUGIN_ROOT}';
const log = (tag) => ({ type: 'command', command: 'node', args: [`${root}/bin/glog.mjs`, `${root}/logs`, tag], timeout: 5 });
const tool = (event, input) => ({ type: 'mcp_tool', server: 'plugin:spike:spike', tool: '_hook', input: { event, ...input }, timeout: 2 });
writeFileSync(join(sb.plugin, 'hooks/hooks.json'), JSON.stringify({
  hooks: {
    SessionStart: [{ hooks: [log('session_start')] }],
    PreToolUse: [{ matcher: 'Bash|PowerShell', hooks: [log('pre_bash'), tool('pre_bash', { command: '${tool_input.command}' })] }],
    UserPromptSubmit: [{ hooks: [log('prompt'), tool('prompt', { text: '${prompt}' })] }],
    Stop: [{ hooks: [log('stop'), tool('stop', { active: '${stop_hook_active}' })] }],
  },
}));
const say = (...a) => console.log(`[${which}]`, ...a);
const mcp = (ev) => sb.server().filter((e) => e.ev === 'hook_recv' && e.args.event === ev);
const quiet = () => sb.setCtl({ hidden: true });
const read = { tool: 'Read', input: { file_path: join(sb.proj, 'src/free.txt') } };
const tail = (r) => JSON.stringify(r?.body.messages.at(-1)).slice(0, 500);

const cases = {
  // Does an mcp_tool Stop hook's additionalContext keep a `claude -p` turn going, and how does it reach the model?
  async print() {
    const stub = await startStub((_b, i) => { if (i === 1) quiet(); return [{ text: `answer ${i}` }]; });
    const r = await runP(sb, stub, ['--output-format', 'json', 'go'], 40_000);
    const main = stub.requests.filter((q) => q.main);
    say('exit', r.code, 'in', r.ms, 'ms; requests', main.length, '; result:', JSON.parse(r.out).result);
    say('stop hooks (active):', JSON.stringify(mcp('stop').map((h) => h.args.active)));
    say('second request ends with:', tail(main[1]));
    await stub.close();
  },
  // The same in a session, and what the person sees. Does the prompt hook run for it?
  async tty() {
    const stub = await startStub((_b, i) => { if (i === 1) quiet(); return [{ text: `answer ${i}` }]; });
    const s = interactive(sb, stub);
    await ready(sb, s);
    s.say('typed one');
    await until(() => mcp('stop').length >= 2, 'the second Stop');
    await sleep(1500);
    say('requests', stub.requests.filter((q) => q.main).length, 'prompt hooks', mcp('prompt').length, 'stops', JSON.stringify(mcp('stop').map((h) => h.args.active)));
    say('screen:\n' + s.screen(25));
    await s.quit();
    await stub.close();
  },
  // Ten nudges in one go with a tool call after each: past the cap of 8 in a row?
  async chain() {
    const stub = await startStub((_b, i) => { if (i >= 20) quiet(); return i % 2 === 1 ? [read] : [{ text: `answer ${i}` }]; });
    const r = await runP(sb, stub, ['--permission-mode', 'acceptEdits', 'go'], 90_000);
    say('with a tool call each: exit', r.code, 'stops', mcp('stop').length, JSON.stringify(mcp('stop').map((h) => h.args.active)));
    await stub.close();
    const before = mcp('stop').length;
    sb.setCtl({ hidden: true, inject: { stop: NUDGE } });
    const bare = await startStub((_b, i) => [{ text: `answer ${i}` }]);
    await runP(sb, bare, ['go'], 90_000);
    say('without tool calls: stops', mcp('stop').length - before, 'requests', bare.requests.filter((q) => q.main).length);
    await bare.close();
  },
  // A shell command that a person types with `!`: does PreToolUse run for it?
  async bang() {
    quiet();
    const stub = await startStub(() => [{ text: 'ok' }]);
    const s = interactive(sb, stub);
    await ready(sb, s);
    s.say('!echo typed-by-hand > src/bang.txt; cat src/bang.txt');
    await sleep(4000);
    say('PreToolUse hooks:', mcp('pre_bash').length, 'prompt hooks:', JSON.stringify(mcp('prompt').map((h) => h.args.text)));
    say('screen:\n' + s.screen(20));
    await s.quit();
    await stub.close();
  },
};
await cases[which]();
process.exit(0);
