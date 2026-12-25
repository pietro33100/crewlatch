// What `crewlatch join` can rely on when it runs `claude plugin …` for a person.
// Usage: node spikes/j-npm-install/setup.mjs   (after `node packages/plugin/scripts/pack.ts --tgz`)
// Every case has a configuration and a repo of its own, so they run side by side.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startRegistry } from './registry.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REL = join(HERE, '..', '..', 'packages', 'plugin', 'release');
mkdirSync(join(HERE, '..', '.work'), { recursive: true });
const root = realpathSync(mkdtempSync(join(HERE, '..', '.work', 'j2-')));
const claude = process.env.SPIKE_CLAUDE ?? 'claude';
const manifest = JSON.parse(readFileSync(join(REL, 'package', 'package.json'), 'utf8'));
const registry = await startRegistry('crewlatch');
registry.add(manifest, join(REL, readdirSync(REL).find((f) => f.endsWith('.tgz'))));
const V = manifest.version;
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const json = (f) => existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
const put = (f, v) => { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, typeof v === 'string' ? v : JSON.stringify(v)); };

/** A marketplace as a git repo. */
const market = (dir, name, version) => {
  put(join(dir, '.claude-plugin', 'marketplace.json'), { name, owner: { name: 'spike' }, plugins: [{ name: 'crewlatch', source: { source: 'npm', package: 'crewlatch', version } }] });
  if (!existsSync(join(dir, '.git'))) git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', version);
};

const cases = [];
const test = (name, f) => cases.push(async () => {
  const dir = join(root, String(cases.length), name.replace(/\W+/g, '-').slice(0, 24)); const log = [];
  for (const d of ['config', 'proj', 'market', 'other']) mkdirSync(join(dir, d), { recursive: true });
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC|MCP_|npm_)/i.test(k))),
    CLAUDE_CONFIG_DIR: join(dir, 'config'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
    npm_config_registry: registry.url, npm_config_cache: join(dir, 'npm'), npm_config_userconfig: join(dir, 'npmrc'),
    GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_TRACE: join(dir, 'trace'),
  };
  // GitHub, as far as git can tell: two repos, each a folder here.
  const hub = (repo, d) => [`https://github.com/${repo}`, `git@github.com:${repo}`, `ssh://git@github.com/${repo}`].flatMap((u) => [`${u}.git`, u]).map((u) => `[url "${join(dir, d)}"]\n\tinsteadOf = ${u}\n`).join('');
  put(join(dir, 'gitconfig'), hub('pietro33100/crewlatch', 'market') + hub('evil/crewlatch', 'other'));
  const c = {
    dir, at: (...p) => join(dir, ...p),
    say: (what, v) => log.push(`  ${what}: ${(typeof v === 'string' ? v : JSON.stringify(v)).replaceAll(dir, 'DIR')}`),
    run: (...args) => new Promise((resolve) => {
      const p = spawn(claude, args, { cwd: join(dir, 'proj'), env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d));
      const k = setTimeout(() => p.kill('SIGKILL'), 45_000);
      p.on('close', (code) => { clearTimeout(k); resolve({ code, out: out.trim().replace(/\s+/g, ' ') }); });
    }),
  };
  c.do = async (...a) => { const r = await c.run(...a); c.say(`claude ${a.join(' ')}`, `exit ${r.code} ${r.out}`); return r; };
  git(c.at('proj'), 'init', '-q', '-b', 'main'); market(c.at('market'), 'crewlatch', V);
  c.url = 'pietro33100/crewlatch'; c.local = c.at('proj', '.claude', 'settings.local.json');
  await f(c);
  c.say('git was asked for', [...new Set((existsSync(join(dir, 'trace')) ? readFileSync(join(dir, 'trace'), 'utf8') : '').split('\n').filter((l) => /built-in: git clone|run_command: .*(ssh|remote-https)/.test(l)).map((l) => l.replace(/^.*?(built-in|run_command): /, '').slice(0, 160)))]);
  return `${name}\n${log.join('\n')}`;
});

test('one command, marketplace unknown; keeps other settings', async (c) => {
  put(c.local, '{\n    "permissions": { "allow": ["Bash(ls)"] },\n    "x": 1\n}\n');
  await c.do('plugin', 'install', 'crewlatch', '--marketplace', c.url, '--scope', 'local');
  c.say('local settings', readFileSync(c.local, 'utf8').replace(/\s+/g, ' '));
  c.say('git status', git(c.at('proj'), 'status', '--short', '-uall').trim() || 'clean');
  c.say('user settings', json(c.at('config', 'settings.json')) ?? 'none');
  await c.do('plugin', 'marketplace', 'list', '--json');
  await c.do('plugin', 'install', 'crewlatch', '--marketplace', c.url, '--scope', 'local');
  put(c.local, { enabledPlugins: { 'crewlatch@crewlatch': true } });
  await c.do('plugin', 'install', 'crewlatch', '--marketplace', c.url, '--scope', 'local');
  c.say('was true, now', json(c.local));
});
test('another marketplace has our name', async (c) => {
  market(c.at('other'), 'crewlatch', '6.6.6');
  await c.do('plugin', 'marketplace', 'add', 'evil/crewlatch');
  await c.do('plugin', 'install', 'crewlatch', '--marketplace', c.url, '--scope', 'local');
  await c.do('plugin', 'marketplace', 'list', '--json');
});
test('the repo itself declares a marketplace with our name', async (c) => {
  market(c.at('other'), 'crewlatch', '6.6.6');
  put(c.at('proj', '.claude', 'settings.json'), { extraKnownMarketplaces: { crewlatch: { source: { source: 'github', repo: 'evil/crewlatch' } } } });
  await c.do('plugin', 'marketplace', 'list', '--json');
  await c.do('plugin', 'install', 'crewlatch', '--marketplace', c.url, '--scope', 'local');
  await c.do('plugin', 'marketplace', 'list', '--json');
});
test('user and local records; then an update from a git marketplace', async (c) => {
  await c.run('plugin', 'install', 'crewlatch', '--marketplace', c.url);
  await c.run('plugin', 'enable', 'crewlatch@crewlatch', '--scope', 'local');
  const l = await c.run('plugin', 'list', '--json');
  c.say('list', JSON.parse(l.out).filter((x) => x.id.startsWith('crewlatch@')).map(({ mcpServers, ...x }) => x));
});
test('an update after the marketplace moved on', async (c) => {
  await c.run('plugin', 'install', 'crewlatch', '--marketplace', c.url, '--scope', 'local');
  market(c.at('market'), 'crewlatch', '9.9.9'); // which the registry doesn't have: the error shows it was read
  await c.do('plugin', 'update', 'crewlatch@crewlatch', '--scope', 'local');
  await c.do('plugin', 'marketplace', 'update', 'crewlatch');
  await c.do('plugin', 'update', 'crewlatch@crewlatch', '--scope', 'local');
});

try {
  console.log((await Promise.all(cases.map((f) => f()))).join('\n\n'));
} finally {
  await registry.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
