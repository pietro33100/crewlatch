// Which process id does the server get? CLAUDE_PID, or only its parent pid?
import { runP, sandbox } from './lib.mjs';
import { startStub } from './stub.mjs';
const sb = sandbox('e-session-identity'); const stub = await startStub(() => [{ text: 'ok' }]);
const r = await runP(sb, stub, ['--output-format', 'json', 'go']);
const s = sb.server().find((e) => e.ev === 'start'); const h = sb.hooks().find((e) => e.ev === 'cmd_hook');
console.log(process.env.SPIKE_CLAUDE ?? 'claude', 'exit', r.code, '· server CLAUDE_PID', s?.claude_pid, 'ppid', s?.ppid, '· hook CLAUDE_PID', h?.claude_pid, '· client', JSON.stringify(sb.server().find((e) => e.ev === 'initialize')?.client));
await stub.close();
