#!/usr/bin/env node
// Command hook for the spikes: logs a summary of the hook input (never file contents
// or env values) and optionally prints an additionalContext JSON object.
//
// Usage: hooklog.mjs <tag> [--inject <text>] [--event <HookEventName>]
import { basename } from 'node:path';
import { envNames, log, now } from './lib.mjs';

const t0 = now();
const [tag = 'hook', ...rest] = process.argv.slice(2);
const opt = (k) => {
  const i = rest.indexOf(k);
  return i >= 0 ? rest[i + 1] : undefined;
};

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (raw += d));
process.stdin.on('end', () => {
  let input = {};
  try {
    input = JSON.parse(raw);
  } catch {}
  const ti = input.tool_input ?? {};
  log('hooks.jsonl', {
    ev: 'cmd_hook',
    tag,
    t_start: t0,
    hook_event_name: input.hook_event_name,
    session_id: input.session_id,
    source: input.source,
    reason: input.reason,
    cwd: input.cwd,
    proc_cwd: process.cwd(),
    transcript: input.transcript_path ? basename(input.transcript_path) : undefined,
    tool_name: input.tool_name,
    tool_input_keys: Object.keys(ti),
    file_path: ti.file_path ?? ti.notebook_path,
    agent_id: input.agent_id,
    input_keys: Object.keys(input),
    env_names: envNames(),
    env_session_id: process.env.CLAUDE_CODE_SESSION_ID,
    claude_pid: process.env.CLAUDE_PID,
  });
  // {rand} in --inject becomes a fresh token, so the model can't guess it from earlier context.
  const inject = opt('--inject')?.replace('{rand}', Math.random().toString(36).slice(2, 7).toUpperCase());
  if (inject) {
    const ev = opt('--event') ?? input.hook_event_name;
    const additionalContext = inject + (input.source ? ` source=${input.source}` : '');
    log('hooks.jsonl', { ev: 'injected', tag, additionalContext });
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: ev, additionalContext } }));
  }
});
