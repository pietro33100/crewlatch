// Phase 4's questions about Claude Code, one case per run, against the token-free stub.
// Usage: node spikes/g-delivery/delivery.mjs ids|timeout|wake|cap|clear|turns|esc|pend|command
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { count, interactive, ready, runP, sandbox, sleep, until } from '../f-token-free-harness/lib.mjs';
import { startStub } from '../f-token-free-harness/stub.mjs';

const which = process.argv[2];
const sb = sandbox('g-delivery', { hidden: true });
const read = (f) => (existsSync(join(sb.logs, f)) ? readFileSync(join(sb.logs, f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const waits = () => read('wait.jsonl');
const tag = (t) => sb.hooks().filter((h) => h.tag === t);
const go = () => writeFileSync(join(sb.logs, 'go'), String(Date.now()));
const file = (n) => join(sb.proj, 'src', n);
const say = (...a) => console.log(`[${which}]`, ...a);
const edit = (n, a, b) => ({ tool: 'Edit', input: { file_path: file(n), old_string: a, new_string: b } });
const mcp = (ev) => sb.server().filter((e) => e.ev === 'hook_recv' && e.args.event === ev);

const cases = {
  // Substitutions, and who a subagent's hooks say they are.
  async ids() {
    let main = 0, sub = 0;
    const stub = await startStub((b) => {
      if (JSON.stringify(b.messages[0]).includes('SUBAGENT-JOB')) {
        return [[{ tool: 'Read', input: { file_path: file('free.txt') } }], [edit('free.txt', 'uno', 'due')], [{ text: 'sub done' }]][sub++] ?? [{ text: 'sub done' }];
      }
      const agent = b.tools.find((t) => t.name === 'Agent' || t.name === 'Task')?.name;
      return [
        [{ tool: 'Read', input: { file_path: file('free.txt') } }, { tool: 'Read', input: { file_path: file('locked.txt') } }],
        [edit('free.txt', 'one', 'uno'), edit('locked.txt', 'two', 'deux')],
        [{ tool: agent, input: { description: 'job', prompt: 'SUBAGENT-JOB', subagent_type: 'general-purpose' } }],
      ][main++] ?? [{ text: 'done' }];
    });
    const r = await runP(sb, stub, ['--permission-mode', 'acceptEdits', 'go'], 40_000);
    say('exit', r.code, 'in', r.ms, 'ms; main', main, 'sub', sub);
    for (const e of ['pre_edit', 'post', 'post_batch']) for (const h of mcp(e)) say(e, JSON.stringify(h.args).slice(0, 420));
    for (const h of tag('post_batch')) say('cmd post_batch', JSON.stringify({ calls: h.calls, agent_id: h.agent_id }));
    await stub.close();
  },
  // The gate answers after its hook's limit: what reaches the server, and what PostToolUse sees.
  async timeout() {
    sb.setCtl({ hidden: true, delay_ms: 1600, deny_substr: 'free' });
    const stub = await startStub((_b, i) => [[{ tool: 'Read', input: { file_path: file('free.txt') } }], [edit('free.txt', 'one', 'uno')]][i] ?? [{ text: 'done' }]);
    const r = await runP(sb, stub, ['--permission-mode', 'acceptEdits', 'go'], 40_000);
    say('exit', r.code, 'file:', readFileSync(file('free.txt'), 'utf8').trim());
    const t0 = mcp('pre_edit')[0]?.t;
    for (const e of sb.server()) if (['hook_recv', 'hook_sent', 'notification', 'stdin_closed'].includes(e.ev)) say(Math.round(e.t - t0), e.ev, e.method ?? e.event ?? e.args?.event, e.id ?? e.request ?? '');
    await stub.close();
  },
  // What the prompt hook gets when the waiter wakes the session, next to a typed prompt.
  async wake() {
    sb.setCtl({ hidden: true, wait_mode: 'trigger', inject: { prompt: 'NONCE-DETAILS' } });
    const stub = await startStub(() => [{ text: 'ok' }]);
    const s = interactive(sb, stub);
    await ready(sb, s);
    s.say('typed one');
    await until(() => waits().length >= 1, 'the waiter');
    await sleep(1500);
    const n = stub.requests.length, t = Date.now();
    go();
    await until(() => stub.requests.length > n, 'the wake', 10_000);
    say('woke: request', stub.requests[n].t - t, 'ms after the event; prompt hook', Math.round((tag('prompt').at(-1)?.t ?? 0) - t), 'ms');
    await sleep(700);
    for (const h of tag('prompt')) say('prompt hook:', JSON.stringify({ prompt: h.prompt, keys: h.keys }));
    for (const h of mcp('prompt')) say('mcp prompt:', JSON.stringify(h.args.text));
    say('the woken request ends with:', JSON.stringify(stub.requests[n].body.messages.at(-1)).slice(-900));
    await s.quit();
    await stub.close();
  },
  // How many wakes in a row, and what gives them back.
  async cap() {
    sb.setCtl({ hidden: true, wait_mode: 'now' });
    const stub = await startStub(() => [{ text: 'ok' }]);
    const s = interactive(sb, stub);
    await ready(sb, s);
    const settle = async () => { let n = -1; while (n !== tag('stop').length) { n = tag('stop').length; await sleep(2500); } return n; };
    s.say('typed one');
    const a = await settle();
    say('stops after one typed prompt:', a, 'waiters fired:', count(waits(), (w) => w.how === 'fired'));
    s.say('typed two');
    const b = await settle();
    say('more stops after a second typed prompt:', b - a);
    s.say('typed three');
    say('and after a third:', (await settle()) - b);
    await s.quit();
    await stub.close();
  },
  // The waiter across /clear: killed, or able to wake the new session?
  async clear() {
    sb.setCtl({ hidden: true, wait_mode: 'trigger' });
    const stub = await startStub(() => [{ text: 'ok' }]);
    const s = interactive(sb, stub);
    await ready(sb, s);
    s.say('typed one');
    await until(() => waits().length >= 1, 'the waiter');
    await sleep(500);
    s.say('/clear');
    await until(() => tag('session_start').length >= 2, '/clear');
    await sleep(1500);
    say('waiter after /clear:', JSON.stringify(waits().map((w) => [w.ev, w.how])));
    const n = stub.requests.length;
    go();
    await sleep(3000);
    say('requests after the event:', stub.requests.length - n, 'prompt hooks:', JSON.stringify(tag('prompt').map((p) => [p.session_id.slice(0, 4), p.prompt?.slice(0, 40)])));
    say('sessions:', JSON.stringify(tag('session_start').map((p) => [p.session_id.slice(0, 4), p.source])), JSON.stringify(waits().map((w) => [w.ev, w.how])));
    await s.quit();
    say('at the end:', JSON.stringify(waits().map((w) => [w.ev, w.how, w.after])));
    await stub.close();
  },
  // Two turns: does the second end the first one's waiter? And quitting?
  async turns() {
    sb.setCtl({ hidden: true, wait_mode: 'trigger' });
    const stub = await startStub(() => [{ text: 'ok' }]);
    const s = interactive(sb, stub);
    await ready(sb, s);
    s.say('typed one');
    await until(() => waits().length >= 1, 'waiter 1');
    await sleep(400);
    s.say('typed two');
    await until(() => count(waits(), (w) => w.ev === 'start') >= 2, 'waiter 2');
    await sleep(800);
    say('two turns:', JSON.stringify(waits().map((w) => [w.ev, w.how])));
    const n = stub.requests.length;
    go();
    await sleep(3000);
    say('both fired: turns started', stub.requests.length - n, JSON.stringify(tag('prompt').slice(2).map((p) => p.prompt)));
    const t = Date.now();
    await s.quit();
    say('quit took', Date.now() - t, 'ms;', JSON.stringify(waits().map((w) => [w.ev, w.how, w.after])));
    await stub.close();
  },
  // Esc in the middle of a turn: which hooks run?
  async esc() {
    sb.setCtl({ hidden: true, wait_mode: 'trigger' });
    const stub = await startStub(async (_b, i) => { if (i === 1) await sleep(6000); return [{ text: 'ok' }]; });
    const s = interactive(sb, stub);
    await ready(sb, s);
    s.say('typed one');
    await until(() => waits().length >= 1, 'waiter 1');
    await sleep(400);
    s.say('typed two');
    await until(() => tag('prompt').length >= 2, 'prompt 2');
    await sleep(1200);
    s.key('esc');
    await sleep(2500);
    say('stops:', tag('stop').length, 'interrupts:', JSON.stringify(tag('interrupt').map((i) => [i.source, i.reason, i.via])), 'waiters:', JSON.stringify(waits().map((w) => [w.ev, w.how])));
    const n = stub.requests.length;
    go();
    await sleep(2500);
    say('the first turn’s waiter still wakes it:', stub.requests.length - n > 0, JSON.stringify(waits().map((w) => [w.ev, w.how])));
    await s.quit();
    await stub.close();
  },
  // A plugin command that a person types: what the prompt hook and the model get.
  async command() {
    mkdirSync(join(sb.plugin, 'commands'), { recursive: true });
    writeFileSync(join(sb.plugin, 'commands/say.md'), '---\ndescription: x\ndisable-model-invocation: true\n---\nTell everyone: $ARGUMENTS\n');
    const stub = await startStub(() => [{ text: 'ok' }]);
    const s = interactive(sb, stub);
    await ready(sb, s);
    s.say('/spike:say hello "all" $HOME');
    await until(() => tag('stop').length >= 1, 'the turn');
    say('prompt hook:', JSON.stringify(mcp('prompt').map((h) => h.args.text)));
    say('model:', JSON.stringify(stub.requests.find((r) => r.main)?.body.messages.at(-1)).slice(0, 600));
    await s.quit();
    await stub.close();
  },
  // `claude -p` with a waiter that never ends by itself.
  async pend() {
    sb.setCtl({ hidden: true, wait_mode: 'hold' });
    const stub = await startStub(() => [{ text: 'ok' }]);
    const r = await runP(sb, stub, ['go'], 40_000);
    say('exit', r.code, r.sig, 'in', r.ms, 'ms', JSON.stringify(waits()));
    const t0 = waits()[0]?.t;
    say('server closed', Math.round((sb.server().find((e) => e.ev === 'stdin_closed')?.t ?? Number.NaN) - t0), 'ms after the waiter started');
    await sleep(500);
    say('later:', JSON.stringify(waits().map((w) => [w.ev, w.how, w.after])));
    await stub.close();
  },
};
await cases[which]();
process.exit(0);
