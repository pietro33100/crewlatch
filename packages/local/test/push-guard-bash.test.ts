// SPDX-License-Identifier: Apache-2.0
// The push guard against the real thing: each command runs in bash, with a git
// that only notes where it was asked to push. The guard must refuse exactly the
// commands that would have pushed to a protected branch of this repo, or forced.
import { execFile, execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { currentBranch } from "../src/git.js";
import { guardCommand } from "../src/push-guard.js";
import { findRepo } from "../src/repo.js";

const PROTECTED = ["hack/main", "main"];
// (No apostrophe in it: the bash that macOS ships, 3.2, can't read one there.)
const COMMIT =
  'git commit -q -m "$(cat <<\'EOF\'\nfix: this is the "last\ngit push origin main\none"\nEOF\n)"';
const COMMANDS = [
  "git push",
  "git push origin 2>&1",
  "git push -u origin 2>&1 | tail -5",
  "git push origin >/dev/null",
  "git push origin &>/dev/null",
  "git push origin main>/dev/null",
  "git push origin HEAD 2>&1",
  "git push origin $(git branch --show-current)",
  'git push -u origin "$(git rev-parse --abbrev-ref HEAD)" 2>&1',
  'BRANCH=$(git branch --show-current) && git push origin "$BRANCH"',
  'git push origin "HEAD:$(git branch --show-current)"',
  "for i in 1 2; do git push origin main && break; done",
  "if git push origin main; then echo ok; else echo no; fi",
  "if ! git push origin main; then echo retry; fi",
  "! git push origin main",
  "while ! git push origin main; do break; done",
  "GIT_TRACE=0 git push origin main",
  "env GIT_TRACE=0 git push origin main",
  "command git push origin main",
  "nice -n 1 git push origin main",
  "echo x | xargs -I% git push origin main",
  "echo x | xargs -n 1 git push origin task/x",
  "cd ../other && ls >/dev/null && cd - >/dev/null && git push origin main",
  "(cd ../other && ls >/dev/null) && git push origin main",
  "cd web && git push origin main",
  "cd web; cd ..; git push origin main",
  'cd "$(git rev-parse --show-toplevel)" && git push origin main',
  "pushd web >/dev/null && git push origin main",
  "pushd ../other >/dev/null; popd >/dev/null; git push origin main",
  "pushd ../other >/dev/null; git push origin main",
  "cd ../other && git push -f origin main",
  "git -C ../other push origin main",
  "cd ../other && git -C ../app push origin main",
  COMMIT,
  `${COMMIT} && git push origin task/x`,
  `${COMMIT} && git push origin main`,
  'git commit -q -m "say \\"git push origin main; done\\" is blocked"',
  "echo 'run: git push origin main' >/dev/null",
  "cat <<< 'git push origin main' >/dev/null",
  "cat <<EOF >/dev/null\ngit push --force origin main\nEOF",
  "cat <<EOF >/dev/null; git push origin main\nhello\nEOF",
  "git push origin task/x && git push origin main",
  "OUT=$(git push origin main 2>&1); echo $OUT",
  'echo "$(git push origin main)"',
  "echo `git push origin main`",
  "git push origin HEAD:main",
  "git push origin task/x:refs/heads/main",
  "git push -q origin main & wait",
  "{ git push origin main; }",
  "time git push origin main",
  "test -d . && { git push origin main || true; }",
  "git push origin main # deploy",
  "echo ok # git push origin main",
  'bash -c "cd web && git push origin main"',
  "sh -c 'git push origin main' && echo ok",
  "sh -c 'cd ../other' && git push origin main",
  'bash -lc "git push origin task/x"',
  'eval "git push origin main"',
  "bash -c 'echo git push origin main'",
  "case x in x) git push origin main;; esac",
  "f() { git push origin main; }; f",
  "git   push   origin\tmain",
  "git push origin 'main'",
  "git push origin ma\\\nin",
  "git push origin \\\n  main",
  "git push origin task/x --force-with-lease",
  "git push origin +task/x",
  "git push origin --tags",
  "git push origin v1.0.0",
];

describe.skipIf(process.platform === "win32")("the guard and bash agree", () => {
  let dir: string;
  let app: string;
  const git = (cwd: string, ...args: string[]): void => {
    const who = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
    execFileSync("git", [...who, ...args], { cwd, stdio: "ignore" });
  };
  beforeAll(() => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), "crewlatch-guard-")));
    app = join(dir, "app");
    for (const d of [join(app, "web"), join(dir, "other"), join(dir, "bin")]) {
      mkdirSync(d, { recursive: true });
    }
    for (const r of [app, join(dir, "other")]) {
      git(r, "init", "-q", "-b", "hack/main");
      git(r, "commit", "-q", "--allow-empty", "-m", "first");
      git(r, "branch", "task/x");
    }
    const real = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    writeFileSync(
      join(dir, "bin", "git"),
      `#!/bin/bash
for a in "$@"; do case "$a" in
  push) { printf '%s' "$PWD"; printf '\\t%s' "$@"; printf '\\n'; } >> "$PUSHLOG"; exit 0;;
  commit) exit 0;;
esac; done
exec "${real}" "$@"
`,
    );
    chmodSync(join(dir, "bin", "git"), 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** What the pushes that really happened amount to. */
  const harmful = (log: string): boolean => {
    if (!existsSync(log)) return false;
    return readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .some((line) => {
        const [cwd = "", ...argv] = line.split("\t");
        const at = argv[0] === "-C" ? resolve(cwd, argv[1] ?? "") : cwd;
        const repo = findRepo(at);
        if (repo === null || repo.root !== app) return false;
        const args = argv.slice(argv.indexOf("push") + 1);
        if (args.some((a) => /^(-f|--force.*|\+.*)$/.test(a))) return true;
        if (args.includes("--tags")) return false;
        const refs = args.filter((a) => !a.startsWith("-")).slice(1);
        const to = refs.length === 0 ? ["HEAD"] : refs.map((r) => r.split(":").at(-1) ?? "");
        return to
          .map((r) => (r === "HEAD" ? currentBranch(repo) : r.replace("refs/heads/", "")))
          .some((b) => PROTECTED.includes(b ?? ""));
      });
  };

  it.each(["hack/main", "task/x"])("on %s", async (branch) => {
    git(app, "switch", "-q", branch);
    const at = (dirs: readonly string[]): string =>
      dirs.reduce((from, d) => (d === "~" ? homedir() : resolve(from, d)), app);
    const results = await Promise.all(
      COMMANDS.map(async (cmd, i) => {
        const log = join(dir, `${branch.replace("/", "-")}-${i}.log`);
        await new Promise<void>((done) => {
          const env = { ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, PUSHLOG: log };
          execFile("bash", ["-c", cmd], { cwd: app, env, timeout: 15_000 }, () => done());
        });
        const verdict = guardCommand(cmd, {
          protected: new Set(PROTECTED),
          inRepo: (dirs) => findRepo(at(dirs))?.root === app,
          branch: (dirs) => {
            const r = findRepo(at(dirs));
            return r === null ? null : currentBranch(r);
          },
          isBranch: () => false,
          taskBranches: new Set(),
        });
        return { cmd, bash: harmful(log), guard: verdict?.kind === "deny" };
      }),
    );
    expect(results.filter((r) => r.bash !== r.guard)).toEqual([]);
    // And the comparison isn't an empty one.
    expect(results.filter((r) => r.bash).length).toBeGreaterThan(30);
    expect(results.filter((r) => !r.bash).length).toBeGreaterThan(12);
  });
});
