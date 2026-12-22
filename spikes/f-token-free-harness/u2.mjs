// U2: in-session /resume <id> runs the mcp_tool SessionStart hook in the same server process; its context is in the next request.
// Control: at launch with --resume it doesn't run. U3: CLAUDE_PID in the server equals the hooks'.
import { count, interactive, ready, runP, sandbox, sleep, until } from './lib.mjs';
import { startStub } from './stub.mjs';
const sb = sandbox('e-session-identity', { inject: { session_start: 'NONCE-MCP-SS' } });
const stub = await startStub(() => [{ text: 'stub reply' }]);
const t0 = Date.now();
const a = JSON.parse((await runP(sb, stub, ['--output-format', 'json', 'first'])).out).session_id;
const ss = () => sb.server().filter((e) => e.ev === 'hook_recv' && e.args.event === 'session_start');
const stops = () => count(sb.hooks(), (h) => h.tag === 'stop');
const s = interactive(sb, stub); await ready(sb, s);
let n = stops(); s.say('hello from D'); await until(() => stops() > n, 'turn in D');
s.say(`/resume ${a}`); await until(() => ss().length > 0 || count(sb.hooks(), (h) => h.source === 'resume') > 0, 'resume'); await sleep(800);
n = stops(); s.say('hello after resume'); await until(() => stops() > n, 'turn after resume');
const starts = sb.server().filter((e) => e.ev === 'start');
console.log('A', a.slice(0, 8), 'mcp session_start', JSON.stringify(ss().map((e) => [e.args.source, e.args.session.slice(0, 8), e.pid === starts.at(-1).pid])));
const last = JSON.stringify(stub.requests.filter((r) => r.main).at(-1).body);
console.log('context in next request:', last.includes('NONCE-MCP-SS source=resume'), '· resumed history present:', last.includes('first'));
await s.quit();
const before = ss().length, startsBefore = starts.length;
const s2 = interactive(sb, stub, ['--resume', a]); await ready(sb, s2);
n = stops(); s2.say('launched with resume'); await until(() => stops() > n, 'turn after launch resume');
console.log('control: mcp session_start calls at launch --resume:', ss().length - before, '· new server:', count(sb.server(), (e) => e.ev === 'start') - startsBefore);
await s2.quit();
const pids = (rows) => [...new Set(rows.map((r) => r.claude_pid))];
console.log('U3 server CLAUDE_PID', pids(sb.server().filter((e) => e.ev === 'start')), 'hooks', pids(sb.hooks().filter((h) => h.ev === 'cmd_hook')), 'server ppid', sb.server().filter((e) => e.ev === 'start').map((e) => e.ppid));
await stub.close(); console.log(`${Date.now() - t0} ms`);
