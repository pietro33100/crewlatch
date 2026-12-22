// SPDX-License-Identifier: Apache-2.0
// The Bash push guard (DESIGN §8). It must stop the obvious ways to push over
// everyone's integration branch, and must not get in the way of anything else.
import { describe, expect, it } from "vitest";
import { type GuardContext, guardCommand } from "../src/push-guard.js";

const ctx = (extra: Partial<GuardContext> = {}): GuardContext => ({
  protected: new Set(["hack/main", "main"]),
  inRepo: () => true,
  branch: () => "task/login",
  isBranch: (n) => ["main", "hack/main", "task/login", "other"].includes(n),
  taskBranches: new Set(["task/login"]),
  ...extra,
});
const on = (branch: string | null) => ctx({ branch: () => branch });

describe("denied pushes", () => {
  it.each([
    "git push origin hack/main",
    "git push origin main",
    "git push origin task/login:hack/main",
    "git push origin HEAD:main",
    "git push origin HEAD:refs/heads/main",
    "git push origin refs/heads/main",
    "git push origin task/login main",
    "git push --all origin",
    "git push --branches",
    "git push origin 'refs/heads/*:refs/heads/*'",
    "git -C ../wt push origin main",
    "git -c user.name=x --no-pager push origin main",
    "git --git-dir=.git push origin main",
    "/usr/bin/git push origin main",
    "FOO=bar git push origin main",
    "sudo env A=b git push origin main",
    "git push -u origin main",
    "git push -o ci.skip origin main",
    "git push --repo origin main",
    'git push origin "main"',
    "git push origin ma\\in",
    "pnpm test && git push origin main",
    "false || git push origin main; echo done",
    "echo hi\ngit push origin main",
    "(git push origin main)",
    "true & git push origin main",
    "git add . | git push origin main",
    "git push origin \\\n  main",
    "git push origin main 2>&1 | tail -3",
    "git push origin main>push.log",
    "git push 2>/dev/null origin main",
    "for i in 1 2; do git push origin main && break; done",
    "if git push origin main; then echo ok; fi",
    "if ! git push origin main; then echo no; fi",
    "while ! git push origin main; do sleep 1; done",
    "! git push origin main",
    "timeout 60 git push origin main",
    "timeout -k 5 60 git push origin main",
    "sudo -u bob git push origin main",
    "nice -n 5 nohup git push origin main",
    "echo main | xargs -n 1 git push origin main",
    "OUT=$(git push origin main 2>&1); echo $OUT",
    'echo "$(git push origin main)"',
    "echo `git push origin main`",
    "git commit -m \"$(cat <<'EOF'\nit's \"done\nEOF\n)\" && git push origin main",
    'git push origin "$BRANCH:main"',
    'bash -c "sh -c \'eval \\"git push origin main\\"\'"',
  ])("protected branch: %s", (cmd) => {
    expect(guardCommand(cmd, ctx())).toMatchObject({ kind: "deny", why: "protected" });
  });

  it.each([
    "git push --force",
    "git push -f origin task/login",
    "git push -uf origin task/login",
    "git push origin task/login --force",
    "git push --force-with-lease origin task/login",
    "git push --force-with-lease=task/login:abc123 origin task/login",
    "git push origin +task/login",
    "git push origin +HEAD:other",
    "timeout 60 git push --force",
    "git push --force 2>&1",
  ])("forced: %s", (cmd) => {
    expect(guardCommand(cmd, ctx())).toMatchObject({ kind: "deny", why: "force" });
  });

  it("mirrors, and deletions of protected branches", () => {
    for (const c of ["git push --mirror", "git push --prune origin 'refs/heads/*'"]) {
      expect(guardCommand(c, ctx())).toMatchObject({ kind: "deny", why: "mirror" });
    }
    for (const c of [
      "git push origin --delete main",
      "git push -d origin hack/main",
      "git push origin :main",
    ]) {
      expect(guardCommand(c, ctx())).toMatchObject({ kind: "deny", why: "delete" });
    }
  });

  it("a bare push while on a protected branch, wherever -C points", () => {
    for (const c of [
      "git push",
      "git push origin",
      "git push origin HEAD",
      "git push -u origin @",
      "git push origin 2>&1",
      "git push -u origin 2>&1 | tail -5",
      "git push origin &>/dev/null",
      "git push origin >/dev/null 2>&1 </dev/null",
      "git push 2> err.log",
      "git push origin $(git branch --show-current)",
      'git push -u origin "$(git rev-parse --abbrev-ref HEAD)" 2>&1',
      'BRANCH=$(git branch --show-current) && git push origin "$BRANCH"',
      "git push origin refs/heads/$" + "{BRANCH:-x}",
      "git push origin HEAD:$BRANCH",
      "git push origin `git branch --show-current`",
    ]) {
      expect(guardCommand(c, on("hack/main"))).toMatchObject({ why: "protected" });
      expect(guardCommand(c, on("task/login"))).toBeNull();
      expect(guardCommand(c, on(null))).toBeNull();
    }
    const seen: Array<readonly string[]> = [];
    const spy = ctx({
      branch: (dirs) => {
        seen.push(dirs);
        return "main";
      },
    });
    expect(guardCommand("git -C ../wt push", spy)).toMatchObject({ why: "protected" });
    expect(guardCommand("cd a && cd b; git -C c push", spy)).toMatchObject({ why: "protected" });
    expect(seen).toEqual([["../wt"], ["a", "b", "c"]]);
  });

  it("follows cd the way a shell does", () => {
    const where = (cmd: string): readonly string[] | undefined => {
      let at: readonly string[] | undefined;
      const c = ctx({
        inRepo: (dirs) => {
          at = dirs;
          return true;
        },
      });
      guardCommand(cmd, c);
      return at;
    };
    const push = "git push origin main";
    expect(where(`cd a && cd /tmp && cd - && ${push}`)).toEqual(["a"]);
    expect(where(`(cd /tmp && ls) && ${push}`)).toEqual([]);
    expect(where(`(cd a; (cd b); ${push})`)).toEqual(["a"]);
    expect(where(`x=$(cd /tmp && pwd); ${push}`)).toEqual([]);
    expect(where(`pushd a >/dev/null && ${push}`)).toEqual(["a"]);
    expect(where(`pushd a; popd; ${push}`)).toEqual([]);
    expect(where(`cd -P -- a; ${push}`)).toEqual(["a"]);
    expect(where(`cd; ${push}`)).toEqual(["~"]);
    expect(where(`if cd a; then ${push}; fi`)).toEqual(["a"]);
  });
});

describe("allowed commands", () => {
  it.each([
    "git push origin task/login",
    "git push -u origin HEAD",
    "git push origin --delete task/old",
    "git push origin --tags",
    "git push --dry-run origin main",
    "git push -n origin main",
    "git push origin mainline",
    "git push origin feature/main",
    "git push --no-force origin task/login",
    "git status",
    "git log --grep push main",
    "git stash push main",
    "echo git push origin main",
    'git commit -m "docs: never git push --force; use merge"',
    "git commit -m 'a\ngit push origin main\n'",
    "cat > notes.md <<'EOF'\ngit push --force origin main\nEOF",
    "cat <<-END | tee x\n\tgit push origin main\n\tEND\necho ok",
    "# git push origin main",
    "ls # && git push origin main",
    "rg 'git push' docs",
    "",
    "'unterminated git push origin main",
    // How Claude Code writes commit messages.
    'git commit -m "$(cat <<\'EOF\'\ndocs: the "never\ngit push origin main\nyourself" rule\n\nEOF\n)"',
    "git commit -m \"$(cat <<'EOF'\nit's here; (don't\ngit push --force\nEOF\n)\" && git push origin task/login",
    'git commit -m "say \\"git push origin main; done\\" is blocked"',
    "git push origin task/login > main",
    "git push origin task/login 2>&1 | tee main",
    "git push origin $BRANCH",
    "echo then git push origin main",
    "timeout 60 echo git push origin main",
    "cat <<< 'git push origin main'",
    "cat <(echo git push origin main) x",
  ])("%s", (cmd) => {
    expect(guardCommand(cmd, ctx())).toBeNull();
  });

  it("knows git by its Windows path", () => {
    for (const c of [
      '& "C:\\Program Files\\Git\\cmd\\git.exe" push origin main',
      'powershell -Command "git push origin main"',
      "cmd.exe /c git push origin main",
      '& "C:\\Program Files\\Git\\bin\\bash.exe" -c "git push origin main"',
    ]) {
      expect(guardCommand(c, ctx()), c).toMatchObject({ kind: "deny" });
    }
  });

  it("leaves other repos alone", () => {
    const elsewhere = ctx({ inRepo: (dirs) => !dirs.includes("../other") });
    for (const c of [
      "git -C ../other push -f origin main",
      "cd ../other && git push origin main",
    ]) {
      expect(guardCommand(c, elsewhere)).toBeNull();
      expect(guardCommand(`${c}; cd /; git push origin main`, ctx())).toMatchObject({
        kind: "deny",
      });
    }
  });

  it("still sees a push after a heredoc ends", () => {
    const cmd = "cat <<EOF > x\nhello\nEOF\ngit push origin main";
    expect(guardCommand(cmd, ctx())).toMatchObject({ kind: "deny" });
  });
});

describe("leaving the claimed branch", () => {
  it.each(["git switch main", "git checkout other", "git switch -c new", "git checkout -b new"])(
    "warns: %s",
    (cmd) => {
      expect(guardCommand(cmd, ctx())).toEqual({ kind: "warn", leaving: "task/login" });
    },
  );

  it.each([
    "git checkout -- src/a.ts",
    "git checkout src/a.ts",
    "git checkout main -- src/a.ts",
    "git switch task/login",
    "git checkout",
  ])("doesn't warn: %s", (cmd) => {
    expect(guardCommand(cmd, ctx())).toBeNull();
  });

  it("doesn't warn when not on a claimed branch, and a deny later in the line still wins", () => {
    expect(guardCommand("git switch main", on("other"))).toBeNull();
    expect(guardCommand("git switch main && git push origin main", ctx())).toMatchObject({
      kind: "deny",
    });
  });
});

it("copes with long and hostile input quickly", () => {
  // The hook has 1 s for a command, and a real one is never this long. In CPU time: on a
  // busy machine the clock on the wall says how long we waited for our turn.
  const quick = (command: string, ms = 900): ReturnType<typeof guardCommand> => {
    const t = process.cpuUsage();
    const r = guardCommand(command, ctx());
    const { user, system } = process.cpuUsage(t);
    expect((user + system) / 1_000, command.slice(0, 20)).toBeLessThan(ms);
    return r;
  };
  for (const s of [
    ...["git push ", "'", "\\", "$(", "<<A\n", "a=b ", "| ", '"$(', "`", "(", "\\`", "> ", "cd a;"],
    ...["env -", "if ! ", "<(", "$((1)) ", "eval ", "sh -c '"],
  ]) {
    quick(s.repeat(50_000));
  }
  const long = (n: number): string => `echo \`${"true;".repeat(n)}\`; git push origin main`;
  expect(quick(long(50_000))).toMatchObject({ kind: "deny" });
  // 1 MB. Four times as long may take four times the time, and no more than that.
  expect(quick(long(200_000), 3_600)).toMatchObject({ kind: "deny" });
});
