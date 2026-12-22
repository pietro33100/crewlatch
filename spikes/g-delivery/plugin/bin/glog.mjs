// Command hook: logs the fields spike g asks about. Usage: glog.mjs <logDir> <tag>
import { log } from './lib.mjs';
process.env.SPIKE_LOG_DIR = process.argv[2];
let raw = '';
process.stdin.on('data', (d) => (raw += d));
process.stdin.on('end', () => {
  const i = JSON.parse(raw);
  log('hooks.jsonl', { tag: process.argv[3], session_id: i.session_id, source: i.source, reason: i.reason, via: i.via, prompt: i.prompt, agent_id: i.agent_id, tool_use_id: i.tool_use_id, stop_hook_active: i.stop_hook_active, keys: Object.keys(i), calls: i.tool_calls?.map((c) => c.tool_use_id) });
});
