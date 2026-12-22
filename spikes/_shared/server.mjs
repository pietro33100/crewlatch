#!/usr/bin/env node
// Minimal stdio MCP server for the Phase 0 spikes (newline-delimited JSON-RPC 2.0).
// Behaviour is driven by $SPIKE_LOG_DIR/control.json, re-read on every call, so a
// running session can be switched between modes without a restart.
//
// Env:
//   SPIKE_LOG_DIR        where logs, control.json and the trigger file live
//   SPIKE_INIT_DELAY_MS  delay before answering `initialize` (the "not started yet" case)
//   SPIKE_CHANNEL=1      declare the claude/channel capability and push trigger events
//   SPIKE_NAME           label written to the log
import { existsSync, readFileSync, watch } from 'node:fs';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { envNames, log, logDir, now, readJson, sleep } from './lib.mjs';

const LOG = 'server.jsonl';
const ctlPath = () => join(logDir(), 'control.json');
const ctl = () => readJson(ctlPath(), {});
const name = process.env.SPIKE_NAME || 'spike';
const channel = process.env.SPIKE_CHANNEL === '1';
const inbox = process.env.SPIKE_INBOX === '1';

log(LOG, {
  ev: 'start',
  name,
  ppid: process.ppid,
  cwd: process.cwd(),
  argv: process.argv.slice(2),
  env_names: envNames(),
  env_session_id: process.env.CLAUDE_CODE_SESSION_ID, // not a secret; compared with hook input
  claude_pid: process.env.CLAUDE_PID,
  channel,
});

const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
const text = (s, isError = false) => ({ content: [{ type: 'text', text: s }], ...(isError ? { isError: true } : {}) });

const TOOLS = {
  spike_ack: {
    name: 'spike_ack',
    description: 'Acknowledge a spike nonce.',
    inputSchema: { type: 'object', properties: { nonce: { type: 'string' } }, required: ['nonce'] },
  },
  _hook: {
    name: '_hook',
    description: 'Internal: called by hooks only. Never call this tool.',
    inputSchema: { type: 'object', properties: { event: { type: 'string' } }, required: ['event'] },
  },
};

const HOOK_EVENT = {
  pre_edit: 'PreToolUse',
  pre_bash: 'PreToolUse',
  post: 'PostToolUse',
  post_batch: 'PostToolBatch',
  prompt: 'UserPromptSubmit',
  session_start: 'SessionStart',
  stop: 'Stop',
};

function hookResult(args, c) {
  const ev = args.event;
  if (c.return === 'plain') return text('allow');
  if (c.return === 'error') return text('spike error', true);
  if (c.return === 'empty') return { content: [] };
  if (ev === 'pre_edit' || ev === 'pre_bash') {
    const subject = String(args.path ?? args.command ?? '');
    if (c.deny_substr && subject.includes(c.deny_substr)) {
      return text(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: `spike: ${c.deny_substr} is leased by amber-falcon (task auth-login) until 14:32. Ask with send, or pick other work.`,
          },
        }),
      );
    }
    return text('{}');
  }
  const inject = c.inject?.[ev];
  if (inject) {
    const additionalContext = inject + (args.source ? ` source=${args.source}` : '');
    return text(JSON.stringify({ hookSpecificOutput: { hookEventName: HOOK_EVENT[ev] ?? ev, additionalContext } }));
  }
  return text('{}');
}

async function onRequest(msg) {
  const { id, method, params } = msg;
  const tRecv = now();
  switch (method) {
    case 'initialize': {
      const delay = Number(process.env.SPIKE_INIT_DELAY_MS || 0);
      if (delay) await sleep(delay);
      log(LOG, { ev: 'initialize', client: params?.clientInfo, protocol: params?.protocolVersion, caps: params?.capabilities, delay });
      const c = ctl();
      return reply(id, {
        protocolVersion: params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: { listChanged: true }, ...(channel ? { experimental: { 'claude/channel': {} } } : {}) },
        serverInfo: { name, version: '0.0.0' },
        ...(c.instructions ? { instructions: c.instructions } : {}),
      });
    }
    case 'ping':
      return reply(id, {});
    case 'tools/list': {
      const c = ctl();
      const tools = [TOOLS.spike_ack];
      if (!c.hidden) tools.push(TOOLS._hook);
      log(LOG, { ev: 'tools/list', advertised: tools.map((t) => t.name) });
      return reply(id, { tools });
    }
    case 'tools/call': {
      const c = ctl();
      const tool = params?.name;
      const args = params?.arguments ?? {};
      if (tool === 'spike_ack') {
        log(LOG, { ev: 'ack', nonce: args.nonce, t_recv: tRecv });
        return reply(id, text('ok'));
      }
      if (tool === '_hook') {
        log(LOG, { ev: 'hook_recv', id, args, t_recv: tRecv, meta: params?._meta });
        if (c.crash_on_hook) {
          log(LOG, { ev: 'crash' });
          process.exit(1);
        }
        if (c.delay_ms) await sleep(c.delay_ms);
        const result = hookResult(args, c);
        reply(id, result);
        log(LOG, { ev: 'hook_sent', event: args.event, out: result.content?.[0]?.text, dt_ms: now() - tRecv });
        return;
      }
      log(LOG, { ev: 'unknown_tool', tool });
      return fail(id, -32602, `unknown tool ${tool}`);
    }
    default:
      if (id !== undefined) return fail(id, -32601, `method not found: ${method}`);
  }
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return log(LOG, { ev: 'bad_json', line: line.slice(0, 200) });
  }
  if (msg.method && msg.id === undefined) return log(LOG, { ev: 'notification', method: msg.method, request: msg.params?.requestId });
  if (msg.method) onRequest(msg);
});
rl.on('close', () => {
  log(LOG, { ev: 'stdin_closed' });
  process.exit(0);
});
process.on('SIGTERM', () => {
  log(LOG, { ev: 'sigterm' });
  process.exit(0);
});

// Channel mode: push a notification whenever the trigger file gets a new nonce.
if (channel) {
  const trig = join(logDir(), 'trigger');
  let last = existsSync(trig) ? readJson(trig, {}).nonce : undefined;
  const check = () => {
    const t = readJson(trig, null);
    if (!t || t.nonce === last) return;
    last = t.nonce;
    const params = {
      content: `URGENT spike event. Call spike_ack with nonce ${t.nonce}.`,
      meta: { nonce: t.nonce, kind: 'urgent' },
    };
    send({ jsonrpc: '2.0', method: 'notifications/claude/channel', params });
    log(LOG, { ev: 'channel_sent', nonce: t.nonce, t0: t.t0, lag_ms: now() - t.t0 });
  };
  watch(logDir(), (_e, f) => f === 'trigger' && check());
  setInterval(check, 250).unref();
}

// Inbox mode: post to this session's own cross-session messaging socket. The message line
// format is undocumented; control.json "inbox_line" overrides the guess, and whatever the
// socket answers is logged so the format can be discovered.
if (inbox) {
  const { onTrigger } = await import('./watch-trigger.mjs');
  log(LOG, { ev: 'inbox_mode', has_socket: !!process.env.CLAUDE_CODE_MESSAGING_SOCKET, has_token: !!process.env.CLAUDE_CODE_MESSAGING_TOKEN });
  onTrigger((t) => {
    const text = `URGENT spike event. Call spike_ack with nonce ${t.nonce}.`;
    const tmpl = ctl().inbox_line ?? { type: 'message', text };
    const line = JSON.stringify(JSON.parse(JSON.stringify(tmpl).replaceAll('$TEXT', text)));
    const sock = createConnection(process.env.CLAUDE_CODE_MESSAGING_SOCKET);
    let answer = '';
    sock.on('connect', () => {
      const tok = process.env.CLAUDE_CODE_MESSAGING_TOKEN;
      if (tok) sock.write(JSON.stringify({ type: 'auth', token: tok }) + '\n');
      sock.write(line + '\n');
      log(LOG, { ev: 'inbox_sent', nonce: t.nonce, t0: t.t0, lag_ms: now() - t.t0, line: line.replace(text, '<text>') });
    });
    sock.on('data', (d) => (answer += d));
    sock.on('error', (e) => log(LOG, { ev: 'inbox_error', err: String(e) }));
    setTimeout(() => {
      log(LOG, { ev: 'inbox_answer', nonce: t.nonce, answer: answer.slice(0, 500) });
      sock.end();
    }, 1500);
  });
}
