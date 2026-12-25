// Can the built plugin be installed from an npm source without publishing it?
// Usage: node spikes/j-npm-install/install.mjs [local]   (after `pnpm --filter @crewlatch/plugin build`)
// With `local` the plugin is installed for the one repo, instead of for the user.
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { startStub } from '../f-token-free-harness/stub.mjs';
import { startRegistry } from './registry.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = join(HERE, '..', '..', 'packages', 'plugin');
mkdirSync(join(HERE, '..', '.work'), { recursive: true });
const root = realpathSync(mkdtempSync(join(HERE, '..', '.work', 'j-')));
const at = (...p) => join(root, ...p);
for (const d of ['config', 'home', 'market/.claude-plugin', 'proj', 'pack']) mkdirSync(at(d), { recursive: true });
const claude = process.env.SPIKE_CLAUDE ?? 'claude';
const say = (what, ...a) => console.log(`${what}:`, ...a.map((x) => typeof x === 'string' ? x.replaceAll(root, 'ROOT') : JSON.stringify(x)));

const registry = await startRegistry('crewlatch');
const stub = await startStub((_b, i) => i % 2 === 0
  ? [{ tool: 'Bash', input: { command: 'command -v crewlatch; crewlatch --version', description: 'x' } }]
  : [{ text: 'ok' }]);
// Nothing of this machine's Claude Code or npm: no login, no ~/.npmrc, an empty npm cache.
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC|MCP_|AWS_|GOOGLE_|OTEL_|npm_)/i.test(k))),
  CLAUDE_CONFIG_DIR: at('config'), ANTHROPIC_BASE_URL: stub.url, ANTHROPIC_AUTH_TOKEN: 'crewlatch-stub',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
  npm_config_registry: registry.url, npm_config_cache: at('npm-cache'), npm_config_userconfig: at('npmrc'), npm_config_update_notifier: 'false',
};
const run = (cmd, args, cwd = at('proj')) => new Promise((resolve) => {
  const c = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  c.stdout.on('data', (d) => (out += d)); c.stderr.on('data', (d) => (err += d));
  const k = setTimeout(() => c.kill('SIGKILL'), 90_000);
  c.on('close', (code) => { clearTimeout(k); resolve({ code, out: out.trim(), err: err.trim() }); });
});

/** Packs the built plugin as it is, plus a package.json and a start file for npm. */
const pack = (version) => {
  const dir = at('pack', version);
  for (const p of ['.claude-plugin', '.mcp.json', 'hooks', 'skills', 'commands', 'bin', 'compat.json']) cpSync(join(PLUGIN, p), join(dir, p), { recursive: true });
  mkdirSync(join(dir, 'dist'));
  for (const f of readdirSync(join(PLUGIN, 'dist'))) if (!f.startsWith('demo')) cpSync(join(PLUGIN, 'dist', f), join(dir, 'dist', f));
  const mf = join(dir, '.claude-plugin', 'plugin.json');
  writeFileSync(mf, JSON.stringify({ ...JSON.parse(readFileSync(mf, 'utf8')), version }, null, 2));
  writeFileSync(join(dir, 'bin', 'npm.mjs'), "#!/usr/bin/env node\nawait import('../dist/cli.js');\n", { mode: 0o755 });
  const manifest = { name: 'crewlatch', version, type: 'module', bin: { crewlatch: 'bin/npm.mjs' } };
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest));
  const tgz = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', at('pack')], { cwd: dir, env, encoding: 'utf8' }));
  const one = Array.isArray(tgz) ? tgz[0] : Object.values(tgz)[0];
  registry.add(manifest, at('pack', one.filename));
  return one;
};
const market = (version) => writeFileSync(at('market', '.claude-plugin', 'marketplace.json'), JSON.stringify({
  name: 'crewlatch', owner: { name: 'spike' },
  plugins: [{ name: 'crewlatch', source: { source: 'npm', package: 'crewlatch', version } }],
}));
const installed = async () => JSON.parse((await run(claude, ['plugin', 'list', '--json'])).out || '[]');

/** One `claude -p` turn: which of our tools it is offered, and what its Bash finds. */
const session = async (label) => {
  const from = stub.requests.length;
  const r = await run(claude, ['-p', '--dangerously-skip-permissions', 'go']);
  const mine = stub.requests.slice(from).filter((q) => q.main);
  const last = mine.at(-1)?.body;
  const ours = JSON.stringify(last ?? {}).includes('mcp__plugin_crewlatch_crewlatch');
  const results = (last?.messages ?? []).flatMap((m) => Array.isArray(m.content) ? m.content : []).filter((c) => c.type === 'tool_result').map((c) => c.content);
  say(label, `exit ${r.code} · our tools offered: ${ours} · Bash says`, results.at(-1) ?? r.err.slice(0, 300));
};

try {
  const git = (...a) => execFileSync('git', a, { cwd: at('proj'), stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  writeFileSync(at('proj', '.crewlatch.json'), JSON.stringify({ relay: 'ws://127.0.0.1:1', room: 'r_spike' }));
  mkdirSync(at('proj', '.git', 'crewlatch'));
  writeFileSync(at('proj', '.git', 'crewlatch', 'credentials.json'), JSON.stringify({ relay_url: 'ws://127.0.0.1:1', room: 'r_spike', member_id: 'm_spike', token: 'spike', machine_label: 'spike' }), { mode: 0o600 });

  const p = pack('0.0.1');
  say('packed', `${p.filename}, ${Math.round(p.size / 1024)} KiB, ${p.files.length} files`);
  market('0.0.1');
  say('claude', (await run(claude, ['--version'])).out);
  const scope = process.argv.includes('local') ? ['--scope', 'local'] : [];
  let r = await run(claude, ['plugin', 'marketplace', 'add', at('market')]);
  say('marketplace add', `exit ${r.code}`, r.out || r.err);
  r = await run(claude, ['plugin', 'install', 'crewlatch@crewlatch', ...scope]);
  say('install', `exit ${r.code}`, r.out, r.err);
  if (r.code !== 0) throw new Error('the install failed');
  say('user settings', JSON.parse(readFileSync(at('config', 'settings.json'), 'utf8')));
  const local = at('proj', '.claude', 'settings.local.json');
  say('local settings', existsSync(local) ? JSON.parse(readFileSync(local, 'utf8')) : 'none');
  say('list', (await installed()).filter((x) => /crewlatch/.test(x.id ?? x.name)));
  await session('installed, not enabled here');
  mkdirSync(at('proj', '.claude'), { recursive: true });
  writeFileSync(at('proj', '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'crewlatch@crewlatch': true } }));
  await session('enabled in settings.local.json');

  // Which copy does a session load after an update, by the update's scope and folder?
  const record = () => say('  on record', Object.values(JSON.parse(readFileSync(at('config', 'plugins', 'installed_plugins.json'), 'utf8')).plugins).flat().map((x) => `${x.scope} ${x.version}`));
  record();
  pack('0.0.2'); market('0.0.2');
  for (const [label, args, cwd] of [
    ['update, in the repo', [], at('proj')],
    ['update --scope user, in the repo', ['--scope', 'user'], at('proj')],
    ['update, outside the repo', [], at('home')],
  ]) {
    r = await run(claude, ['plugin', 'update', 'crewlatch@crewlatch', ...args], cwd);
    say(label, `exit ${r.code}`, r.out, r.err);
    record();
    await session('  then a session');
  }
  say('data folders', existsSync(at('config', 'plugins', 'data')) ? readdirSync(at('config', 'plugins', 'data')) : 'none');

  r = await run('npx', ['--yes', 'crewlatch', '--version']);
  say('npx crewlatch --version', `exit ${r.code}`, r.out, r.err.slice(0, 300));
  r = await run('npx', ['--yes', 'crewlatch@0.0.1', '--version']);
  say('npx crewlatch@0.0.1 --version', `exit ${r.code}`, r.out, r.err.slice(0, 300));
  say('the registry was asked for', [...new Set(registry.asked)]);
} finally {
  await registry.close(); await stub.close();
  if (!process.argv.includes('--keep')) rmSync(root, { recursive: true, force: true });
}
