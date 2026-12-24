// Phase 6's questions about git: which hooks run when, what they are given, and what a failed push looks like.
// Usage: node spikes/i-git-hooks/hooks.mjs commit|push|husky|lock   (scratch repos under spikes/.work)
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const which = process.argv[2];
const work = join(dirname(fileURLToPath(import.meta.url)), '..', '.work');
mkdirSync(work, { recursive: true });
const root = mkdtempSync(join(work, 'i-'));
const repo = join(root, 'r');
const log = join(root, 'log');
const who = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
const env = { ...process.env, ...who, GIT_CONFIG_GLOBAL: '/dev/null', GIT_EDITOR: 'true', LC_ALL: 'C' };
const run = (cmd, args, cwd = repo) => {
  const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8' });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? String(r.error) };
};
const git = (...a) => run('git', a);
const put = (f, text) => { mkdirSync(dirname(join(repo, f)), { recursive: true }); writeFileSync(join(repo, f), text); };
const say = (what, x) => console.log(`[${which}] ${what}\n${String(x).trim().replaceAll(root, 'ROOT').split('\n').map((l) => '    ' + l).join('\n')}`);
const seen = (what) => { say(what, existsSync(log) ? readFileSync(log, 'utf8') : '(no hook)'); writeFileSync(log, ''); };
const hook = (path, body) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); chmodSync(path, 0o755); };
const L = `'${log}'`;
const init = () => { mkdirSync(repo); git('init', '-q', '-b', 'main'); put('f', 'a\n'); git('add', '.'); git('commit', '-qm', 'base'); };

const cases = {
  commit() {
    init();
    for (const h of ['pre-commit', 'pre-merge-commit', 'pre-rebase', 'post-rewrite'])
      hook(join(repo, '.git/hooks', h), `#!/bin/sh\necho "${h} [$*] index=$GIT_INDEX_FILE gitdir=$GIT_DIR" >> ${L}\n`);
    git('switch', '-qc', 't'); put('f', 'b\n'); put('n', 'n\n'); git('add', 'n'); git('commit', '-qm', 'one', 'f'); seen('git commit <path>');
    git('commit', '-qm', 'n'); git('switch', '-q', 'main'); put('f', 'c\n'); git('commit', '-qam', 'm'); git('switch', '-q', 't'); seen('(between)');
    git('rebase', 'main'); put('f', 'd\n'); git('add', 'f'); seen('rebase, up to its conflict');
    say('rebase --continue exits', git('rebase', '--continue').code); seen('rebase --continue');
    git('switch', '-qc', 'x', 'main~1'); put('f', 'q\n'); git('commit', '-qam', 'x'); seen('(between)');
    git('merge', 'main'); put('f', 'y\n'); git('add', 'f'); git('commit', '-qm', 'y'); seen('a merge with a conflict, then git commit');
  },
  push() {
    init();
    run('git', ['init', '-q', '--bare', '-b', 'main', 'o.git'], root);
    git('remote', 'add', 'origin', join(root, 'o.git'));
    hook(join(repo, '.git/hooks/pre-push'), `#!/bin/sh\necho "pre-push [$*] token=$TOKEN" >> ${L}\ncat >> ${L}\n[ "$TOKEN" != no ]\n`);
    env.TOKEN = 'yes';
    const push = (...a) => { const r = git('push', '--porcelain', ...a); return `exit ${r.code}\n${r.out}\n${r.err}`; };
    say('new branch', push('origin', 'HEAD:refs/heads/hack/main')); seen('its hook');
    const old = git('rev-parse', 'HEAD').out.trim();
    put('f', 'b\n'); git('commit', '-qam', 'b');
    say('a commit by its id', push('origin', `${git('rev-parse', 'HEAD').out.trim()}:refs/heads/hack/main`)); seen('its hook');
    env.TOKEN = 'no'; put('f', 'c\n'); git('commit', '-qam', 'c'); say('refused by the hook', push('origin', 'HEAD:refs/heads/hack/main')); seen('its hook');
    env.TOKEN = 'yes'; git('switch', '-q', '--detach', old); put('f', 'z\n'); git('commit', '-qam', 'z');
    say('not a fast-forward', push('origin', 'HEAD:refs/heads/hack/main')); seen('its hook');
    say('forced', push('origin', '+HEAD:refs/heads/hack/main')); seen('its hook');
    hook(join(root, 'o.git/hooks/pre-receive'), '#!/bin/sh\necho protected >&2\nexit 1\n');
    put('f', 'zz\n'); git('commit', '-qam', 'zz'); say('refused by the server', push('origin', 'HEAD:refs/heads/hack/main')); seen('its hook');
    say('deletion', push('origin', ':refs/heads/hack/main')); seen('its hook');
  },
  // The files husky 9.1.7 writes (read from its source), and a block in front of a hook that reads stdin itself.
  husky() {
    init();
    hook(join(repo, '.husky/_/h'), '#!/usr/bin/env sh\nn=$(basename "$0")\ns=$(dirname "$(dirname "$0")")/$n\n[ ! -f "$s" ] && exit 0\nexport PATH="node_modules/.bin:$PATH"\nsh -e "$s" "$@"\nc=$?\n[ $c != 0 ] && echo "husky - $n script failed (code $c)"\nexit $c\n');
    for (const h of ['pre-commit', 'pre-push']) hook(join(repo, '.husky/_', h), '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n');
    git('config', 'core.hooksPath', '.husky/_');
    run('git', ['init', '-q', '--bare', '-b', 'main', 'o.git'], root); git('remote', 'add', 'origin', join(root, 'o.git'));
    hook(join(repo, '.git/crewlatch/hooks/pre-push'), `#!/bin/sh\necho "guard [$*]" >> ${L}\nsed 's/^/guard read: /' >> ${L}\n`);
    put('.husky/pre-push', `# >>> crewlatch guard >>>
crewlatch_guard="$(git rev-parse --git-common-dir)/crewlatch/hooks/pre-push"
if [ -x "$crewlatch_guard" ]; then
  crewlatch_refs=$(cat)
  printf '%s\\n' "$crewlatch_refs" | "$crewlatch_guard" "$@" || exit 1
  exec <<CREWLATCH_REFS
$crewlatch_refs
CREWLATCH_REFS
fi
# <<< crewlatch guard <<<
echo "own hook [$*]" >> ${L}
sed 's/^/own read: /' >> ${L}
`);
    say('push', `exit ${git('push', 'origin', 'HEAD:refs/heads/x').code}`); seen('both hooks');
  },
  // One lockfile, changed on both sides, regenerated from the merged package.json. No network: local packages only.
  lock() {
    for (const [pm, file, args] of [['pnpm', 'pnpm-lock.yaml', ['install', '--lockfile-only', '--ignore-scripts', '--no-frozen-lockfile']], ['npm', 'package-lock.json', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund']]]) {
      const at = join(root, pm); mkdirSync(at);
      const g = (...a) => run('git', a, at);
      const w = (f, x) => { mkdirSync(dirname(join(at, f)), { recursive: true }); writeFileSync(join(at, f), typeof x === 'string' ? x : JSON.stringify(x, null, 2) + '\n'); };
      const pkg = (deps) => w('package.json', { name: 'app', version: '1.0.0', private: true, dependencies: Object.fromEntries(deps.map((d) => [d, `file:libs/${d}`])) });
      const lock = () => { const r = run(pm, args, at); if (r.code !== 0) say(`${pm} failed`, r.out + r.err); return r.code; };
      g('init', '-q', '-b', 'main'); w('.gitignore', 'node_modules\n');
      for (const d of ['aa', 'mm', 'zz']) w(`libs/${d}/package.json`, { name: d, version: '1.0.0' });
      pkg(['mm']); lock(); g('add', '.'); g('commit', '-qm', 'base');
      g('switch', '-qc', 't'); pkg(['mm', 'zz']); lock(); g('commit', '-qam', 'zz');
      g('switch', '-q', 'main'); pkg(['aa', 'mm']); lock(); g('commit', '-qam', 'aa'); g('switch', '-q', 't');
      const r = g('rebase', 'main');
      say(`${pm}: rebase exits ${r.code}; unmerged`, g('diff', '--name-only', '--diff-filter=U').out);
      if (g('diff', '--name-only', '--diff-filter=U').out.includes('package.json')) { pkg(['aa', 'mm', 'zz']); g('add', 'package.json'); }
      g('checkout', '--ours', '--', file);
      say(`${pm} ${args.join(' ')} exits`, lock());
      say(`${pm}: the lockfile names`, ['aa', 'mm', 'zz'].map((d) => `${d}: ${readFileSync(join(at, file), 'utf8').includes(`libs/${d}`)}`).join(', ') + `; node_modules: ${existsSync(join(at, 'node_modules'))}`);
      g('add', file); say(`${pm}: rebase --continue exits`, g('rebase', '--continue').code);
    }
  },
};
cases[which]();
