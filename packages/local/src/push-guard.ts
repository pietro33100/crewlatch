// SPDX-License-Identifier: Apache-2.0
// Looks for `git push` in a shell command and says whether it may run (DESIGN
// §8). It splits words and commands the way a shell does, honouring quotes,
// comments, heredocs, redirections and subshells, so text that merely mentions
// a push is left alone. It doesn't expand variables and aliases, or open
// scripts: the pre-push git guard (Phase 6) is the backstop there.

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

/** Where a subshell begins and ends, or one simple command as its unquoted words. */
type Step = string[] | "(" | ")";

/** Stands in a word for a `$(…)` or `…` whose output only the shell knows. */
const OUTPUT = "$()";
/** Deeper nesting than this is read as if it weren't nested. */
const MAX_DEPTH = 40;
/** What one level of `sh -c`, eval or backticks counts for: each means reading its text again. */
const REREAD = 8;
const HEREDOC = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([\w.-]+))/;
/** The rest of a word that means nothing to the shell, read in one go. A # inside a word is text. */
const PLAIN = /[^\\'"<>&\n();|`{}$ \t\r]*/y;
const REDIRECT = /^(?:&>>?|<<<|<>|[<>]&|>>|>\||[<>])/;

/** Splits a command line into simple commands, in the order the shell would run them. */
export const splitCommands = (line: string, depth = 0): Step[] => {
  const out: Step[] = [];
  let i = 0;
  /** Another command line inside this one. (Not `push(...steps)`: there may be 100,000 of them.) */
  const nested = (inner: string, level: number): void => {
    out.push("(");
    for (const s of splitCommands(inner, level + REREAD)) out.push(s);
    out.push(")");
  };

  /** Reads commands up to the end, or to the `)` that closes this level. */
  const commands = (level: number): void => {
    let words: string[] = [];
    let word = "";
    let inWord = false;
    /** The next word names a redirection's file, so it isn't an argument. */
    let toFile = false;
    const heredocs: Array<{ end: string; tabs: boolean }> = [];

    const add = (text: string): void => {
      word += text;
      inWord = true;
    };
    const endWord = (): void => {
      if (inWord && !toFile) words.push(word);
      if (inWord) toFile = false;
      word = "";
      inWord = false;
    };
    const endCommand = (): void => {
      endWord();
      toFile = false;
      const inner = level < MAX_DEPTH ? shellLine(unwrap(words)) : null;
      if (inner !== null) nested(inner, level);
      else if (words.length > 0) out.push(words);
      words = [];
    };
    const subshell = (): void => {
      out.push("(");
      commands(level + 1);
      out.push(")");
    };
    /** Reads a `$(…)` or `…` at `i`, inside or outside double quotes. */
    const substitution = (): boolean => {
      if (line[i] === "$" && line[i + 1] === "(" && level < MAX_DEPTH) {
        i += 2;
        subshell();
      } else if (line[i] === "`") {
        let end = i + 1;
        while (end < line.length && line[end] !== "`") end += line[end] === "\\" ? 2 : 1;
        if (end >= line.length || level >= MAX_DEPTH) return false;
        const inner = line.slice(i + 1, end).replace(/\\([\\`$])/g, "$1");
        nested(inner, level);
        i = end + 1;
      } else return false;
      add(OUTPUT);
      return true;
    };
    const doubleQuoted = (): void => {
      inWord = true;
      i += 1;
      while (i < line.length && line[i] !== '"') {
        if (substitution()) continue;
        // Before anything else the backslash is itself, as in "C:\bin".
        if (line[i] === "\\" && /[$`"\\\n]/.test(line[i + 1] ?? "")) i += 1;
        word += line[i];
        i += 1;
      }
      i += 1;
    };

    while (i < line.length) {
      const c = line[i] as string;
      if (substitution()) continue;
      if (c === "\\") {
        const next = line[i + 1];
        if (next !== undefined && next !== "\n") add(next);
        i += 2;
      } else if (c === "'") {
        const end = line.indexOf("'", i + 1);
        add(line.slice(i + 1, end < 0 ? line.length : end));
        i = end < 0 ? line.length : end + 1;
      } else if (c === '"') doubleQuoted();
      else if (c === "#" && !inWord) {
        while (i < line.length && line[i] !== "\n") i += 1;
      } else if (c === "<" || c === ">" || (c === "&" && line[i + 1] === ">")) {
        if (/^(?:\d+|\*)$/.test(word)) word = ""; // `2>`: the stream, not an argument
        inWord = word !== "";
        endWord();
        const here = HEREDOC.exec(line.slice(i, i + 200));
        if (here !== null) {
          heredocs.push({ end: here[2] ?? here[3] ?? here[4] ?? "", tabs: here[1] === "-" });
          i += here[0].length;
        } else {
          i += REDIRECT.exec(line.slice(i, i + 3))?.[0].length ?? 1;
          toFile = line[i] !== "("; // `<(…)` runs commands instead
        }
      } else if (c === "\n") {
        endCommand();
        i += 1;
        for (const h of heredocs.splice(0)) i = skipHeredoc(line, i, h);
      } else if (c === "(") {
        endCommand();
        i += 1;
        if (level < MAX_DEPTH) subshell();
      } else if (c === ")") {
        endCommand();
        i += 1;
        if (level > depth) return;
      } else if (";&|`{}".includes(c)) {
        // `{a,b}` and `${x}` inside a word are part of it.
        if ((c === "{" || c === "}") && inWord) word += c;
        else endCommand();
        i += 1;
      } else if (c === " " || c === "\t" || c === "\r") {
        endWord();
        i += 1;
      } else {
        PLAIN.lastIndex = i + 1;
        const rest = PLAIN.exec(line)?.[0] ?? "";
        add(c + rest);
        i += 1 + rest.length;
      }
    }
    endCommand();
  };
  commands(depth);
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

const KEYWORDS: ReadonlySet<string> = new Set([
  ...["if", "then", "elif", "else", "while", "until", "do", "!", "coproc"],
]);
/** Commands that run the one after them, and their short options that take a value. */
const WRAPPERS: ReadonlyMap<string, string> = new Map([
  ["sudo", "CDghpRrTtUu"],
  ["doas", "Cu"],
  ["env", "CSu"],
  ["command", ""],
  ["builtin", ""],
  ["exec", "a"],
  ["time", "fo"],
  ["nohup", ""],
  ["setsid", ""],
  ["nice", "n"],
  ["ionice", "cnp"],
  ["stdbuf", "eio"],
  ["timeout", "ks"],
  ["gtimeout", "ks"],
  ["caffeinate", "tw"],
  ["xargs", "aEdILnPs"],
]);

/** The command itself, without the keywords, assignments and wrappers before it. */
export const unwrap = (words: string[]): string[] => {
  let i = 0;
  while (i < words.length) {
    const w = words[i] as string;
    if ((w.includes("=") && /^[A-Za-z_]\w*\+?=/.test(w)) || KEYWORDS.has(w)) {
      i += 1;
      continue;
    }
    const name = w.includes("/") ? w.replace(/^.*\//, "") : w;
    const withValue = WRAPPERS.get(name);
    if (withValue === undefined) break;
    i += 1;
    while (words[i]?.startsWith("-") === true) {
      const o = words[i] as string;
      i += o.length === 2 && withValue.includes(o[1] as string) ? 2 : 1;
    }
    if (name === "timeout" || name === "gtimeout") i += 1; // how long
  }
  return i === 0 ? words : words.slice(i);
};

/**
 * The program a word names, without its folder and `.exe`. Every command in a
 * line is asked this several times, so it takes no regular expression.
 */
const program = (word = ""): string => {
  const at = Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\"));
  const name = (at < 0 ? word : word.slice(at + 1)).toLowerCase();
  return name.endsWith(".exe") ? name.slice(0, -4) : name;
};
const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const WINDOWS_SHELLS: ReadonlySet<string> = new Set(["pwsh", "powershell", "cmd"]);

/** The command line that `sh -c '…'` or `eval …` would run in turn, or null. */
const shellLine = (words: string[]): string | null => {
  if (words[0] === "eval") return words.slice(1).join(" ");
  const name = program(words[0]);
  // On Windows. Both take the rest of the line as the command.
  if (WINDOWS_SHELLS.has(name)) {
    const at = words.findIndex((w) => /^(?:-c|-command|\/c)$/i.test(w));
    return at < 0 ? null : words.slice(at + 1).join(" ");
  }
  if (!SHELLS.has(name)) return null;
  const c = words.findIndex((w) => /^-[a-z]*c$/.test(w));
  return c < 0 ? null : (words[c + 1] ?? null);
};

/** Where a cd goes: a directory, `-` for the one before, or null if it isn't a cd. */
const cdTarget = (words: string[]): string | null => {
  const [cmd] = words;
  if (cmd === "popd") return "-";
  if (cmd !== "cd" && cmd !== "pushd") return null;
  const to = words.slice(1).find((w) => !/^-(?:-|[A-Za-z@]+)$/.test(w));
  return to ?? (cmd === "cd" ? "~" : "-");
};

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
  if (program(words[0]) !== "git") return null;
  let i = 1;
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

/**
 * A ref only the shell knows: `$BRANCH` or `$(git branch --show-current)`. It is
 * nearly always the current branch, so it is taken for that.
 */
const UNKNOWN_REF = /^(?:refs\/heads\/)?\$(?:\(\)|\w+|env:\w+|\{[^{}]*\})$/;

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
  let tags = false;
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
    else if (a === "--tags") tags = true;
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
  const resolve = (ref: string): string | null =>
    ref === "HEAD" || ref === "@" || UNKNOWN_REF.test(ref) ? current() : ref;
  if (refspecs.length === 0) return !tags && targets(current()) ? deny("protected") : null;
  for (const spec of refspecs) {
    const colon = UNKNOWN_REF.test(spec) ? -1 : spec.indexOf(":"); // `${B:-x}` has one of its own
    const src = colon < 0 ? spec : spec.slice(0, colon);
    const dst = resolve(colon < 0 ? src : spec.slice(colon + 1));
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

/** More directory changes than this in one line are not followed. */
const MAX_DIRS = 100;

/** Checks every command in the line; a deny anywhere beats a warning. */
export const guardCommand = (line: string, ctx: GuardContext): GuardResult => {
  let warning: GuardResult = null;
  let at: readonly string[] = [];
  let before: readonly string[] = [];
  const outer: Array<[readonly string[], readonly string[]]> = [];
  for (const step of splitCommands(line)) {
    if (step === "(") outer.push([at, before]);
    else if (step === ")") [at, before] = outer.pop() ?? [at, before];
    if (typeof step === "string") continue;
    const words = unwrap(step);
    const to = cdTarget(words);
    if (to === "-") [at, before] = [before, at];
    else if (to !== null && at.length < MAX_DIRS) [at, before] = [[...at, to], at];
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
