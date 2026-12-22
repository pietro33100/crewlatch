// Sets up an isolated Claude Code: temp config dir, temp repo, a spike plugin, no inherited CLAUDE*/ANTHROPIC* env.
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync, appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SPIKES = join(dirname(fileURLToPath(import.meta.url)), '..');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function sandbox(pluginFrom, ctl = {}) {
  mkdirSync(join(SPIKES, '.work'), { recursive: true });
  const root = realpathSync(mkdtempSync(join(SPIKES, '.work', 'f-')));
  const plugin = join(root, 'plugin'), proj = join(root, 'proj'), config = join(root, 'config'), logs = join(plugin, 'logs');
  cpSync(join(SPIKES, pluginFrom, 'plugin'), plugin, { recursive: true });
  mkdirSync(join(plugin, 'bin'), { recursive: true });
  mkdirSync(logs, { recursive: true });
  mkdirSync(config, { recursive: true });
  for (const f of readdirSync(join(SPIKES, '_shared'))) if (f.endsWith('.mjs')) cpSync(join(SPIKES, '_shared', f), join(plugin, 'bin', f));
  mkdirSync(join(proj, 'src'), { recursive: true });
  writeFileSync(join(proj, 'src/free.txt'), 'one\n');
  writeFileSync(join(proj, 'src/locked.txt'), 'two\n');
  const git = (...a) => execFileSync('git', ['-c', 'user.email=spike@example.invalid', '-c', 'user.name=spike', ...a], { cwd: proj, stdio: 'ignore' });
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'init');
  const setCtl = (c) => writeFileSync(join(logs, 'control.json'), JSON.stringify(c));
  setCtl(ctl);
  const read = (f) => existsSync(join(logs, f)) ? readFileSync(join(logs, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { root, plugin, proj, config, logs, setCtl, server: () => read('server.jsonl'), hooks: () => read('hooks.jsonl') };
}

export function cleanEnv(sb, stub, extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC|MCP_|AWS_|GOOGLE_|OTEL_)/.test(k)));
  return {
    ...env,
    CLAUDE_CONFIG_DIR: sb.config,
    ANTHROPIC_BASE_URL: stub.url,
    ANTHROPIC_AUTH_TOKEN: 'crewlatch-stub',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    ...extra,
  };
}

export function runP(sb, stub, args, ms = 60_000, extra = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const c = spawn(process.env.SPIKE_CLAUDE ?? 'claude', ['-p', '--plugin-dir', sb.plugin, '--debug-file', join(sb.logs, 'debug.log'), ...args], { cwd: sb.proj, env: cleanEnv(sb, stub, extra), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (err += d));
    const k = setTimeout(() => c.kill('SIGKILL'), ms);
    c.on('exit', (code, sig) => { clearTimeout(k); resolve({ code, sig, out, err, ms: Date.now() - t0 }); });
  });
}

/** An interactive session under the pty driver. */
export function interactive(sb, stub, args = [], extra = {}) {
  const cmds = join(sb.root, `cmds-${Date.now()}`), pty = join(sb.logs, `pty-${Date.now()}.log`);
  writeFileSync(cmds, '');
  const c = spawn('python3', [join(SPIKES, '_shared/drive.py'), cmds, pty, process.env.SPIKE_CLAUDE ?? 'claude', '--plugin-dir', sb.plugin, '--debug-file', join(sb.logs, 'debug.log'), ...args], { cwd: sb.proj, env: cleanEnv(sb, stub, extra), stdio: 'ignore' });
  const exited = new Promise((r) => c.once('exit', r));
  const screen = (n = 25) => {
    const raw = existsSync(pty) ? readFileSync(pty, 'utf8') : '';
    return raw.replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, '').replace(/\x1b[\]P^_][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b[()][A-Z0-9]/g, '').replace(/\x1b./g, '').replace(/\r/g, '\n').split('\n').filter((l) => l.trim()).slice(-n).join('\n');
  };
  return {
    say: (t) => appendFileSync(cmds, `TEXT ${t}\n`),
    key: (k) => appendFileSync(cmds, `KEY ${k}\n`),
    quit: async () => { appendFileSync(cmds, 'QUIT\n'); await Promise.race([exited, sleep(8000)]); if (c.exitCode === null) c.kill('SIGKILL'); },
    screen, exited,
  };
}

/** Answers the first-run dialogs as they appear; resolves once SessionStart has fired. */
export async function ready(sb, s, ms = 30_000) {
  const before = sb.hooks().filter((h) => h.tag === 'session_start').length;
  const done = new Set(), end = Date.now() + ms;
  const dialogs = [['theme', /Choosethetextstyle/, ['enter']], ['notes', /PressEntertocontinue/, ['enter']], ['trust', /Trustthisfolder\?/, ['down', 'enter']]];
  while (sb.hooks().filter((h) => h.tag === 'session_start').length === before) {
    if (Date.now() > end) throw new Error('not ready:\n' + s.screen(15));
    const text = s.screen(400).replace(/\s/g, '');
    for (const [n, re, keys] of dialogs) if (!done.has(n) && re.test(text)) { done.add(n); await sleep(300); keys.forEach(s.key); }
    await sleep(100);
  }
  await sleep(700);
}
export const count = (rows, f) => rows.filter(f).length;

export async function until(cond, what, ms = 30_000) {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(50); }
}
