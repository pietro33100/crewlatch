#!/usr/bin/env node
// Parse a Claude Code --debug-file log and print hook latencies.
// mcp_tool: from "Hooks: mcp_tool calling <server>/<tool>" to the next hook result line.
// command:  the "(NNms)" Claude Code itself reports in "finished with status".
// Usage: hooktimes.mjs <debug.log> [--json]
import { readFileSync } from 'node:fs';

const lines = readFileSync(process.argv[2], 'utf8').split('\n');
const ts = (l) => Date.parse(l.slice(0, 24));
const out = [];
let pending = null;
for (const l of lines) {
  let m;
  if ((m = l.match(/Hooks: mcp_tool calling (\S+)/))) {
    pending = { kind: 'mcp_tool', target: m[1], t: ts(l) };
  } else if (pending && /Successfully parsed and validated hook JSON output|Hook .* (success|error|failed|timed out|cancel)/i.test(l)) {
    out.push({ ...pending, ms: ts(l) - pending.t, end: l.slice(31, 140) });
    pending = null;
  } else if ((m = l.match(/Hooks: (\S+) \[.*\] .* finished with status (\d+) \((\d+)ms\)/))) {
    out.push({ kind: 'command', target: m[1], status: Number(m[2]), ms: Number(m[3]) });
  }
}
if (process.argv.includes('--json')) {
  console.log(JSON.stringify(out));
} else {
  const by = {};
  for (const r of out) (by[r.kind] ??= []).push(r.ms);
  for (const [k, v] of Object.entries(by)) {
    const s = [...v].sort((a, b) => a - b);
    const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
    console.log(`${k}: n=${s.length} p50=${q(0.5)}ms p90=${q(0.9)}ms max=${s.at(-1)}ms all=[${v.join(',')}]`);
  }
}
