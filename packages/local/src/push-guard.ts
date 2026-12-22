// SPDX-License-Identifier: Apache-2.0
// Looks for `git push` in a shell command and says whether it may run (DESIGN
// §8). It splits words and commands the way a shell does, honouring quotes,
// comments and heredocs, so text that merely mentions a push is left alone. It
// doesn't expand variables, aliases or nested shells: the pre-push git guard
// (Phase 6) is the backstop for those.

export interface GuardContext {
  /** The integration branch and the default branch. */
  protected: ReadonlySet<string>;
  /** Whether git would run in this room's repo there. `dirs` are the `cd` and `-C` steps so far. */
  inRepo(dirs: readonly string[]): boolean;
  /** The branch checked out there. */
  branch(dirs: readonly string[]): string | null;
  isBranch(name: string): boolean;
  /** Branches of the tasks this agent has claimed. */
  taskBranches: ReadonlySet<string>;
}

export type GuardResult =
  | { kind: "deny"; why: "protected" | "force" | "mirror" | "delete" }
  | { kind: "warn"; leaving: string }
  | null;

/** Splits a command line into simple commands, each a list of unquoted words. */
export const splitCommands = (line: string): string[][] => {
  const out: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  const heredocs: Array<{ end: string; tabs: boolean }> = [];
  const endWord = (): void => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endCommand = (): void => {
    endWord();
    if (words.length > 0) out.push(words);
    words = [];
  };
  let i = 0;
  while (i < line.length) {
    const c = line[i] as string;
    if (c === "\\") {
      const next = line[i + 1];
      if (next !== undefined && next !== "\n") {
        word += next;
        inWord = true;
      }
      i += 2;
    } else if (c === "'" || c === '"') {
      inWord = true;
      i += 1;
      while (i < line.length && line[i] !== c) {
        if (c === '"' && line[i] === "\\" && i + 1 < line.length) i += 1;
        word += line[i];
        i += 1;
      }
      i += 1;
    } else if (c === "#" && !inWord) {
      while (i < line.length && line[i] !== "\n") i += 1;
    } else if (c === "<" && line[i + 1] === "<" && line[i + 2] !== "<") {
      endWord();
      const m = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([\w.-]+))/.exec(
        line.slice(i, i + 200),
      );
      if (m !== null) {
        heredocs.push({ end: m[2] ?? m[3] ?? m[4] ?? "", tabs: m[1] === "-" });
        i += m[0].length;
      } else i += 2;
    } else if (c === "\n") {
      endCommand();
      i += 1;
      for (const h of heredocs.splice(0)) i = skipHeredoc(line, i, h);
    } else if (";&|()`{}".includes(c)) {
      // `{a,b}` and `${x}` inside a word are part of it.
      if ((c === "{" || c === "}") && inWord) word += c;
      else endCommand();
      i += 1;
    } else if (c === " " || c === "\t" || c === "\r") {
      endWord();
      i += 1;
    } else {
      word += c;
      inWord = true;
      i += 1;
    }
  }
  endCommand();
  return out;
};

const skipHeredoc = (line: string, from: number, h: { end: string; tabs: boolean }): number => {
  let i = from;
  while (i < line.length) {
    const nl = line.indexOf("\n", i);
    const stop = nl < 0 ? line.length : nl;
    const text = line.slice(i, stop);
    i = nl < 0 ? line.length : nl + 1;
    if ((h.tabs ? text.replace(/^\t+/, "") : text) === h.end) break;
  }
  return i;
};

const WRAPPERS: ReadonlySet<string> = new Set(["sudo", "env", "command", "exec", "time", "nohup"]);
const GIT_OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--exec-path",
]);

/** The git subcommand and its arguments, or null if these words don't run git. */
const parseGit = (words: string[]): { dirs: string[]; sub: string; args: string[] } | null => {
  let i = 0;
  while (i < words.length) {
    const w = words[i] as string;
    if (/^[A-Za-z_]\w*=/.test(w) || WRAPPERS.has(w)) i += 1;
    else break;
  }
  if (!/^(?:.*[\\/])?git(?:\.exe)?$/i.test(words[i] ?? "")) return null;
  i += 1;
  const dirs: string[] = [];
  while (i < words.length && (words[i] as string).startsWith("-")) {
    const w = words[i] as string;
    if (w === "-C") dirs.push(words[i + 1] ?? "");
    i += GIT_OPTIONS_WITH_VALUE.has(w) ? 2 : 1;
  }
  const sub = words[i];
  return sub === undefined ? null : { dirs, sub, args: words.slice(i + 1) };
};

const PUSH_OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set([
  "-o",
  "--push-option",
  "--receive-pack",
  "--exec",
]);

const guardPush = (args: string[], dirs: string[], ctx: GuardContext): GuardResult => {
  const deny = (why: "protected" | "force" | "mirror" | "delete"): GuardResult => ({
    kind: "deny",
    why,
  });
  const operands: string[] = [];
  let force = false;
  let mirror = false;
  let all = false;
  let del = false;
  let remoteGiven = false;
  let literal = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (literal || !a.startsWith("-") || a === "-") operands.push(a);
    else if (a === "--") literal = true;
    else if (a === "--dry-run") return null;
    else if (a === "--force" || /^--force-with-lease(?:=|$)/.test(a)) force = true;
    else if (a === "--mirror" || a === "--prune") mirror = true;
    else if (a === "--all" || a === "--branches") all = true;
    else if (a === "--delete") del = true;
    else if (a === "--repo") {
      remoteGiven = true;
      i += 1;
    } else if (a.startsWith("--repo=")) remoteGiven = true;
    else if (PUSH_OPTIONS_WITH_VALUE.has(a)) i += 1;
    else if (/^-[A-Za-z0-9]+$/.test(a)) {
      if (a.includes("n")) return null; // -n: a dry run
      if (a.includes("f")) force = true;
      if (a.includes("d")) del = true;
    }
  }
  // Without --repo, the first operand is the remote. With it, git still takes
  // the first operand as the remote if there is one, so check every operand.
  const refspecs = remoteGiven ? operands : operands.slice(1);
  if (mirror) return deny("mirror");
  if (force || refspecs.some((r) => r.startsWith("+"))) return deny("force");
  if (all) return deny("protected");

  const current = (): string | null => ctx.branch(dirs);
  const targets = (name: string | null): boolean => {
    if (name === null) return false;
    const short = name.replace(/^refs\/heads\//, "").replace(/^heads\//, "");
    if (!short.includes("*")) return ctx.protected.has(short);
    const [pre = "", post = ""] = short.split("*");
    return [...ctx.protected].some((b) => b.startsWith(pre) && b.endsWith(post));
  };
  const resolve = (ref: string): string | null => (ref === "HEAD" || ref === "@" ? current() : ref);
  if (refspecs.length === 0) return targets(current()) ? deny("protected") : null;
  for (const spec of refspecs) {
    const colon = spec.indexOf(":");
    const src = colon < 0 ? spec : spec.slice(0, colon);
    const dst = colon < 0 ? resolve(src) : spec.slice(colon + 1);
    if (targets(dst)) return deny(del || (colon >= 0 && src === "") ? "delete" : "protected");
  }
  return null;
};

const guardSwitch = (
  sub: string,
  args: string[],
  dirs: string[],
  ctx: GuardContext,
): GuardResult => {
  const from = ctx.branch(dirs);
  if (from === null || !ctx.taskBranches.has(from)) return null;
  const creates = args.some((a) => /^-[cCbB]$|^--(?:create|force-create|orphan)$/.test(a));
  const operands = args.filter((a) => !a.startsWith("-"));
  const to = operands[0];
  // `git checkout main -- file` and `git checkout file` restore files.
  const files = sub === "checkout" && (args.includes("--") || operands.length !== 1);
  if (!creates && (to === undefined || files || !ctx.isBranch(to))) return null;
  return to === from ? null : { kind: "warn", leaving: from };
};

/** Checks every command in the line; a deny anywhere beats a warning. */
export const guardCommand = (line: string, ctx: GuardContext): GuardResult => {
  let warning: GuardResult = null;
  const at: string[] = [];
  for (const words of splitCommands(line)) {
    if (words[0] === "cd" && words[1] !== undefined && !words[1].startsWith("-")) at.push(words[1]);
    const git = parseGit(words);
    if (git === null) continue;
    const dirs = [...at, ...git.dirs];
    if (git.sub === "push") {
      const r = guardPush(git.args, dirs, ctx);
      if (r !== null && ctx.inRepo(dirs)) return r;
    } else if ((git.sub === "switch" || git.sub === "checkout") && ctx.inRepo(dirs)) {
      warning ??= guardSwitch(git.sub, git.args, dirs, ctx);
    }
  }
  return warning;
};
