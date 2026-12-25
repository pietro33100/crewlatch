// SPDX-License-Identifier: Apache-2.0
// `crewlatch guard install` in every layout of hooks a repo may have, with real
// commits and pushes. The guard itself is a stand-in here that writes down how
// it was called; what the real one decides is in guard-hook.test.ts.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { guardInfo, PING, PONG, refreshGuard, writeGuard } from "../../local/src/guard-files.js";
import { findRepo, type RepoRoot } from "../../local/src/repo.js";
import { guardState } from "../src/guard/install.js";
import { Bench, git, RELAY } from "./support/bench.js";

const posix = process.platform !== "win32";
let b: Bench;
let log: string;
const STAND_IN = `
import { appendFileSync, readFileSync } from "node:fs";
if (process.env.${PING}) { console.log("${PONG}"); process.exit(3); }
const [hook, ...args] = process.argv.slice(2);
const input = hook === "pre-push" ? readFileSync(0, "utf8") : "";
appendFileSync(process.env.GUARD_LOG, JSON.stringify({ by: "guard", hook, args: args.length, input }) + "\\n");
process.exit(Number(process.env.GUARD_CODE ?? 0));
`;
beforeEach(async () => {
  b = new Bench();
  log = join(b.dir, "log");
  mkdirSync(join(b.plugin, "dist"));
  writeFileSync(join(b.plugin, "dist", "guard.js"), STAND_IN);
  git(b.dir, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(b.repo, "remote", "add", "origin", join(b.dir, "origin.git"));
  git(b.repo, "config", "core.autocrlf", "false");
  await b.run(["room", "create", "--relay", RELAY, "--name", "Ada"]);
});
afterEach(() => b.remove());

const clean = (more: Record<string, string>): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, GUARD_LOG: log, ...more };
  for (const k of ["CLAUDE_CODE_SESSION_ID", "GIT_DIR", "GIT_INDEX_FILE"]) delete env[k];
  return env;
};
/** Git with its hooks, as a person runs it. */
const run = (cwd: string, args: string[], more: Record<string, string> = {}) => {
  const who = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  const r = spawnSync("git", [...who, ...args], { cwd, encoding: "utf8", env: clean(more) });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};
interface Call {
  by: string;
  hook: string;
  args: number;
  input: string;
}
/** What was called since the last look. */
const calls = (): Call[] => {
  const text = existsSync(log) ? readFileSync(log, "utf8") : "";
  rmSync(log, { force: true });
  return text
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as Call);
};
const put = (path: string, text: string, mode = 0o755): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, mode);
};
/** A hook of the person's own, which also reads what git gives it. */
const own = (hook: string, first = "#!/bin/sh\n"): string =>
  `${first}input=$(cat | tr '\\n' '~')
printf '{"by":"own","hook":"${hook}","args":%s,"input":"%s"}\\n' "$#" "$input" >> "$GUARD_LOG"
`;
const HOOKS = ["pre-commit", "pre-push"] as const;

/** Each layout: where its hooks are, and how the repo came to be like that. */
const layouts: Record<string, { files: string[]; make: (repo: string) => void }> = {
  "no hooks at all": {
    files: [],
    make: (r) => rmSync(join(r, ".git", "hooks"), { recursive: true, force: true }),
  },
  "hooks in git's folder": {
    files: HOOKS.map((h) => `.git/hooks/${h}`),
    make: (r) => {
      for (const h of HOOKS) put(join(r, ".git", "hooks", h), own(h));
    },
  },
  "husky 9": {
    files: HOOKS.map((h) => `.husky/${h}`),
    make: (r) => {
      // The two files husky 9.1.7 writes, from its source.
      put(
        join(r, ".husky/_/h"),
        '#!/usr/bin/env sh\nn=$(basename "$0")\ns=$(dirname "$(dirname "$0")")/$n\n[ ! -f "$s" ] && exit 0\nexport PATH="node_modules/.bin:$PATH"\nsh -e "$s" "$@"\nc=$?\n[ $c != 0 ] && echo "husky - $n script failed (code $c)"\nexit $c\n',
      );
      for (const h of HOOKS) {
        put(join(r, ".husky/_", h), '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n');
        put(join(r, ".husky", h), own(h, ""), 0o644);
      }
      put(join(r, ".husky/_/.gitignore"), "*\n", 0o644);
      git(r, "config", "core.hooksPath", ".husky/_");
    },
  },
  "a hooks folder in the repo": {
    files: HOOKS.map((h) => `.githooks/${h}`),
    make: (r) => {
      for (const h of HOOKS) put(join(r, ".githooks", h), own(h, "#!/usr/bin/env bash\n"));
      git(r, "config", "core.hooksPath", ".githooks");
    },
  },
};

describe.each(Object.entries(layouts))("the guard with %s", (_, { files, make }) => {
  it("is run by git before the person's own hooks, and leaves no trace when it goes", () => {
    const { repo } = b;
    make(repo);
    git(repo, "add", "-A");
    git(repo, "-c", "core.hooksPath=/dev/null", "commit", "-q", "--allow-empty", "-m", "hooks");
    const before = files.map((f) => readFileSync(join(repo, f), "utf8"));
    const mine = files.length > 0;
    return (async () => {
      expect(await b.run(["guard", "install"]), b.out).toBe(0);
      expect(await b.run(["guard", "install"])).toBe(0);
      expect(b.out).toContain("already installed");
      const root = findRepo(repo) as RepoRoot;
      const io = { ...b.io(), env: clean({}) };
      expect(guardState(io, root)).toBe("ok");
      expect(calls()).toEqual([]); // asking whether it's there runs nothing else

      expect(run(repo, ["commit", "-q", "--allow-empty", "-m", "one"]).code).toBe(0);
      const commit = { hook: "pre-commit", args: 0, input: "" };
      expect(calls()).toEqual([
        { by: "guard", ...commit },
        ...(mine ? [{ by: "own", ...commit }] : []),
      ]);

      git(repo, "branch", "-f", "two");
      const sha = git(repo, "rev-parse", "HEAD");
      const pushed = run(repo, ["push", "-q", "origin", "HEAD:refs/heads/x", "two"]);
      expect(pushed.code, pushed.out).toBe(0);
      const [guard, theirs, ...more] = calls();
      const zero = "0".repeat(40);
      const refs = [
        `HEAD ${sha} refs/heads/x ${zero}`,
        `refs/heads/two ${sha} refs/heads/two ${zero}`,
      ];
      expect(guard).toEqual({
        by: "guard",
        hook: "pre-push",
        args: 2,
        input: refs.map((r) => `${r}\n`).join(""),
      });
      expect(theirs?.input).toBe(mine ? refs.map((r) => `${r}~`).join("") : undefined);
      expect(more).toEqual([]);

      // Its no is final: the person's own hooks aren't even started.
      const no = { GUARD_CODE: "3" };
      expect(run(repo, ["commit", "-q", "--allow-empty", "-m", "no"], no).code).not.toBe(0);
      expect(run(repo, ["push", "-q", "origin", "HEAD:refs/heads/y"], no).code).not.toBe(0);
      expect(calls().map((c) => c.by)).toEqual(["guard", "guard"]);

      // A linked worktree has the same guard.
      git(
        repo,
        "-c",
        "core.hooksPath=/dev/null",
        "commit",
        "-q",
        "-a",
        "--allow-empty",
        "-m",
        "in",
      );
      git(repo, "worktree", "add", "-q", join(b.dir, "linked"));
      if (existsSync(join(repo, ".husky", "_"))) {
        // Husky's own files aren't committed; `npm install` makes them there too.
        for (const n of readdirSync(join(repo, ".husky", "_"))) {
          const text = readFileSync(join(repo, ".husky/_", n), "utf8");
          put(join(b.dir, "linked", ".husky/_", n), text);
        }
      }
      expect(run(join(b.dir, "linked"), ["commit", "-q", "--allow-empty", "-m", "l"]).code).toBe(0);
      expect(calls().map((c) => c.by)).toEqual(mine ? ["guard", "own"] : ["guard"]);

      expect(await b.run(["guard", "uninstall"])).toBe(0);
      expect(files.map((f) => readFileSync(join(repo, f), "utf8"))).toEqual(before);
      if (!mine) expect(readdirSync(join(repo, ".git", "hooks"))).toEqual([]);
      expect(readdirSync(join(repo, ".git", "crewlatch"))).toEqual(["credentials.json"]);
      expect(guardState(io, root)).toBe("none");
      run(repo, ["commit", "-q", "--allow-empty", "-m", "after"]);
      expect(calls().map((c) => c.by)).toEqual(mine ? ["own"] : []);
    })();
  });
});

describe("the guard", () => {
  const root = (): RepoRoot => findRepo(b.repo) as RepoRoot;

  it("changes nothing in a hooks folder that other repos may use, and prints the lines", async () => {
    const elsewhere = join(b.dir, "my-hooks");
    put(join(elsewhere, "pre-commit"), own("pre-commit"));
    git(b.repo, "config", "core.hooksPath", elsewhere);
    expect(await b.run(["guard", "install"])).toBe(1);
    expect(b.out).toContain(
      "from a folder outside it (core.hooksPath), so nothing there was changed",
    );
    expect(readdirSync(elsewhere)).toEqual(["pre-commit"]);
    expect(guardState({ ...b.io(), env: clean({}) }, root())).toBe("not run");
    // With the lines it printed, it runs.
    const at = b.out.indexOf("At the top of pre-push");
    const lines = (s: string) =>
      s
        .split("\n")
        .filter((l) => l.startsWith("    "))
        .map((l) => l.slice(4))
        .join("\n");
    put(
      join(elsewhere, "pre-commit"),
      `#!/bin/sh\n${lines(b.out.slice(0, at))}\n${own("pre-commit", "")}`,
    );
    put(join(elsewhere, "pre-push"), `#!/bin/sh\n${lines(b.out.slice(at))}\n`);
    expect(run(b.repo, ["commit", "-q", "--allow-empty", "-m", "one"]).code).toBe(0);
    expect(calls().map((c) => c.by)).toEqual(["guard", "own"]);
    expect(guardState({ ...b.io(), env: clean({}) }, root())).toBe("ok");
  });

  it("doesn't write shell into a hook in another language", async () => {
    const python = "#!/usr/bin/env python3\nprint('hello')\n";
    put(join(b.repo, ".githooks", "pre-commit"), python);
    git(b.repo, "config", "core.hooksPath", ".githooks");
    expect(await b.run(["guard", "install"])).toBe(1);
    expect(b.out).toContain("These aren't shell scripts");
    expect(readFileSync(join(b.repo, ".githooks", "pre-commit"), "utf8")).toBe(python);
    expect(readFileSync(join(b.repo, ".githooks", "pre-push"), "utf8")).toContain("crewlatch");
  });

  it.runIf(posix)("keeps an old hook that is a link, and refuses to lose one", async () => {
    put(join(b.repo, "scripts", "check"), own("pre-commit"));
    const hooks = join(b.repo, ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    symlinkSync("../../scripts/check", join(hooks, "pre-commit"));
    expect(await b.run(["guard", "install"])).toBe(0);
    expect(b.out).toContain("Your own pre-commit still runs, after it.");
    run(b.repo, ["commit", "-q", "--allow-empty", "-m", "one"]);
    expect(calls().map((c) => c.by)).toEqual(["guard", "own"]);
    // Another tool puts its own hook in place of ours.
    put(join(hooks, "pre-commit"), own("pre-commit"));
    expect(await b.run(["guard", "install"])).toBe(1);
    expect(b.out).toContain("both pre-commit and before-crewlatch/pre-commit");
  });

  it("leaves hooks their own name and the files beside them", async () => {
    const hooks = join(b.repo, ".git", "hooks");
    // As husky 4 does it: which hook this is, from the name, with a file from beside it.
    put(
      join(hooks, "common.sh"),
      'n=$(basename "$0")\nprintf \'{"by":"own","hook":"%s","args":%s,"input":""}\\n\' "$n" "$#" >> "$GUARD_LOG"\n[ "$n" != pre-commit ] || [ ! -f no-commits ]\n',
    );
    // In a language that isn't the shell, and with a byte that isn't UTF-8.
    const latin = Buffer.from('#!/bin/sh\n# caf\xe9\n. "$(dirname "$0")/common.sh"\n', "latin1");
    writeFileSync(join(hooks, "pre-commit"), latin, { mode: 0o755 });
    const node = `#!/usr/bin/env node\nconst { basename } = require("node:path");\nrequire("node:fs").appendFileSync(process.env.GUARD_LOG, JSON.stringify({ by: "own", hook: basename(process.argv[1]), args: process.argv.length - 2, input: "" }) + "\\n");\n`;
    put(join(hooks, "pre-push"), node);
    expect(await b.run(["guard", "install"]), b.out).toBe(0);
    expect(b.out).toContain("Your own pre-commit and pre-push still run, after it.");
    expect(await b.run(["guard", "install"])).toBe(0);
    expect(b.out).toContain("already installed");
    const commit = () => run(b.repo, ["commit", "-q", "--allow-empty", "-m", "one"]);
    expect(commit().code).toBe(0);
    expect(calls().map((c) => [c.by, c.hook])).toEqual([
      ["guard", "pre-commit"],
      ["own", "pre-commit"],
    ]);
    writeFileSync(join(b.repo, "no-commits"), "");
    expect(commit().code).not.toBe(0); // the hook's own no still counts
    calls();
    expect(run(b.repo, ["push", "-q", "origin", "HEAD:refs/heads/x"]).code).toBe(0);
    expect(calls().map((c) => [c.by, c.hook])).toEqual([
      ["guard", "pre-push"],
      ["own", "pre-push"],
    ]);
    expect(await b.run(["guard", "uninstall"])).toBe(0);
    expect(readFileSync(join(hooks, "pre-commit")).equals(latin)).toBe(true);
    expect(readFileSync(join(hooks, "pre-push"), "utf8")).toBe(node);
    expect(existsSync(join(hooks, "before-crewlatch"))).toBe(false);
  });

  it.runIf(posix)("doesn't start a hook that was switched off", async () => {
    const hooks = join(b.repo, ".git", "hooks");
    put(join(hooks, "pre-commit"), own("pre-commit"), 0o644);
    expect(await b.run(["guard", "install"])).toBe(0);
    expect(b.out).not.toContain("Your own");
    run(b.repo, ["commit", "-q", "--allow-empty", "-m", "one"]);
    expect(calls().map((c) => c.by)).toEqual(["guard"]);
    expect(await b.run(["guard", "uninstall"])).toBe(0);
    expect(statSync(join(hooks, "pre-commit")).mode & 0o777).toBe(0o644);
  });

  it.runIf(posix)("changes nothing in a shared folder that .git/hooks is a link to", async () => {
    const shared = join(b.dir, "shared-hooks");
    put(join(shared, "pre-commit"), own("pre-commit"));
    const hooks = join(b.repo, ".git", "hooks");
    rmSync(hooks, { recursive: true, force: true });
    symlinkSync(shared, hooks);
    expect(await b.run(["guard", "install"])).toBe(1);
    expect(b.out).toContain("from a folder outside it (its .git/hooks is a link), so nothing");
    expect(readdirSync(shared)).toEqual(["pre-commit"]);
    expect(readFileSync(join(shared, "pre-commit"), "utf8")).toBe(own("pre-commit"));
  });

  it("isn't fooled by a push whose source has spaces in it, even when it is broken", async () => {
    expect(await b.run(["guard", "install"])).toBe(0);
    run(b.repo, ["commit", "-q", "--allow-empty", "-m", "an old one"]);
    writeFileSync(join(b.repo, ".git", "crewlatch", "guard.mjs"), "nonsense(");
    for (const from of ["HEAD^{/an old one}", "HEAD@{1 day ago}", "HEAD"]) {
      const p = run(b.repo, ["push", "-q", "--force", "origin", `${from}:refs/heads/hack/main`]);
      expect(p.code, from).not.toBe(0);
      expect(p.out).toContain("nothing can be pushed to refs/heads/hack/main");
    }
    expect(git(join(b.dir, "origin.git"), "for-each-ref")).toBe("");
  });

  it("lets commits through when it is broken or gone, and keeps protected branches closed", async () => {
    expect(await b.run(["guard", "install"])).toBe(0);
    const bundle = join(b.repo, ".git", "crewlatch", "guard.mjs");
    const commit = () => run(b.repo, ["commit", "-q", "--allow-empty", "-m", "one"]);
    const push = (to: string) => run(b.repo, ["push", "-q", "origin", `HEAD:refs/heads/${to}`]);
    for (const spoil of [() => writeFileSync(bundle, "nonsense("), () => rmSync(bundle)]) {
      spoil();
      const c = commit();
      expect(c.code).toBe(0);
      expect(c.out).toContain("the git guard can't run, so this commit wasn't checked");
      expect(push("feature").code).toBe(0);
      for (const closed of ["hack/main", "main"]) {
        const p = push(closed);
        expect(p.code).not.toBe(0);
        expect(p.out).toContain(`nothing can be pushed to refs/heads/${closed}`);
      }
      expect(guardState({ ...b.io(), env: clean({}) }, root())).toBe("not run");
    }
  });

  // `crewlatch doctor` asks, and is what someone runs when the guard is broken.
  it.each(["#!/bin/sh\n", "#!/usr/bin/env python3\n"])(
    "never starts the person's own hooks to see whether it runs (%j)",
    async (first) => {
      const at = join(b.repo, ".git", "crewlatch");
      for (const h of HOOKS) put(join(b.repo, ".git", "hooks", h), own(h, first));
      expect(await b.run(["guard", "install"])).toBe(0);
      const state = () => guardState({ ...b.io(), env: clean({}) }, root());
      expect(state()).toBe("ok");
      const started = join(b.dir, "started");
      for (const h of HOOKS) {
        // Whatever language it says it is in, it leaves a trace if it is started.
        const aside = join(b.repo, ".git", "hooks", "before-crewlatch", h);
        if (existsSync(aside)) put(aside, `#!/bin/sh\necho ${h} >> "${started}"\n`);
      }
      for (const spoil of [
        () => writeFileSync(join(at, "guard.mjs"), "nonsense("),
        () => rmSync(join(at, "guard.mjs")),
        () => rmSync(join(at, "hooks"), { recursive: true }),
      ]) {
        spoil();
        expect(state()).toBe("not run");
        expect(calls()).toEqual([]);
        expect(existsSync(started)).toBe(false);
      }
    },
  );

  it("isn't asked through lines from another version, which may not know the question", async () => {
    const path = join(b.repo, ".git", "hooks", "pre-commit");
    put(path, own("pre-commit"));
    expect(await b.run(["guard", "install"])).toBe(0);
    const text = readFileSync(path, "utf8");
    writeFileSync(path, text.replace("# Does nothing in clones without it.", "# Another text."));
    rmSync(join(b.repo, ".git", "crewlatch", "hooks"), { recursive: true });
    expect(guardState({ ...b.io(), env: clean({}) }, root())).toBe("old");
    expect(calls()).toEqual([]);
    expect(await b.run(["guard", "install"])).toBe(0);
    expect(guardState({ ...b.io(), env: clean({}) }, root())).toBe("ok");
  });

  it("is brought up to date by a newer plugin, never by an older one, and never by itself", async () => {
    const bundle = join(b.dir, "new.js");
    writeFileSync(bundle, `${STAND_IN}// newer\n`);
    const from = { bundle, version: "0.2.0", node: process.execPath };
    expect(refreshGuard(root(), from, "hack/main")).toBe(false);
    expect(guardInfo(root().commonDir)).toBeNull();
    expect(await b.run(["guard", "install"])).toBe(0);
    expect(refreshGuard(root(), from, "hack/main")).toBe(true);
    expect(refreshGuard(root(), from, "hack/main")).toBe(false);
    expect(guardInfo(root().commonDir)).toMatchObject({ version: "0.2.0" });
    expect(guardState({ ...b.io(), env: clean({}) }, root())).toBe("old"); // this plugin has another
    const older = { ...from, bundle: join(b.plugin, "dist", "guard.js"), version: "0.1.9" };
    expect(refreshGuard(root(), older, "hack/main")).toBe(false);
    // The Node that installed it may be gone after an upgrade.
    writeGuard(root(), { ...from, version: "0.10.0", node: join(b.dir, "no-node") }, "hack/main");
    expect(run(b.repo, ["commit", "-q", "--allow-empty", "-m", "one"]).out).toBe("");
    expect(calls()).toHaveLength(1);
    expect(refreshGuard(root(), from, "hack/main")).toBe(false); // 0.10 is newer than 0.2
    expect(refreshGuard(root(), { ...from, version: "0.10.0" }, "hack/main")).toBe(true);
    // A release takes over from its own candidate.
    writeGuard(root(), { ...older, version: "0.11.0-rc.1" }, "hack/main");
    expect(refreshGuard(root(), { ...from, version: "0.11.0" }, "hack/main")).toBe(true);
    expect(refreshGuard(root(), { ...older, version: "0.11.0-rc.2" }, "hack/main")).toBe(false);
    expect(guardInfo(root().commonDir)?.node).toBe(process.execPath);
  });

  it("can be taken out only by a person", async () => {
    expect(await b.run(["guard", "install"])).toBe(0);
    b.env.CLAUDE_CODE_SESSION_ID = "s-1";
    expect(await b.run(["guard", "uninstall"])).toBe(1);
    expect(b.out).toContain("only a person can run `crewlatch guard uninstall`");
    expect(guardState({ ...b.io(), env: clean({}) }, root())).toBe("ok");
    expect(await b.run(["guard"])).toBe(64);
  });
});
