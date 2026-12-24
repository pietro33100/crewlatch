// SPDX-License-Identifier: Apache-2.0
// `crewlatch guard install` and `uninstall` (spec §9, ADR 0014). Whatever hooks
// a repo has go on running, after ours and with the same arguments and input:
//  - a shell script gets a marked block at its top, so that it still finds its
//    own name and the files beside it. In a hooks folder inside the repo, such as
//    husky's, that is committed, and does nothing in other clones;
//  - in git's own hooks folder, anything else is moved to a folder of its own
//    there, under its own name, and ours runs it;
//  - in a folder elsewhere, which other repos may use too, nothing is changed.
import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  guardInfo,
  guardIsCurrent,
  HOOKS,
  type HookName,
  PING,
  PONG,
  writeGuard,
} from "../../../local/src/guard-files.js";
import { type RepoRoot, realTarget } from "../../../local/src/repo.js";
import { sessionOf } from "../../../local/src/who.js";
import { git } from "../files.js";
import { Fail, type Io } from "../io.js";
import { joinedRepo } from "../rooms.js";

declare const __CREWLATCH_VERSION__: string | undefined;

const BEGIN = "# >>> crewlatch guard >>>";
const END = "# <<< crewlatch guard <<<";
/** Where hooks that can't take our block go, inside git's own hooks folder. */
const ASIDE = "before-crewlatch";

const block = (h: HookName): string => {
  const call = '"$crewlatch_guard" "$@" || exit 1';
  const body =
    h === "pre-commit"
      ? `  ${call}`
      : `  crewlatch_refs=$(cat)
  printf '%s\\n' "$crewlatch_refs" | ${call}
  if [ -n "$crewlatch_refs" ]; then exec <<CREWLATCH_REFS
$crewlatch_refs
CREWLATCH_REFS
  else exec </dev/null; fi`;
  return `${BEGIN}
# Does nothing in clones without it. To take it out: crewlatch guard uninstall
crewlatch_guard="$(git rev-parse --git-common-dir)/crewlatch/hooks/${h}"
if [ -x "$crewlatch_guard" ]; then
${body}
fi
[ -z "\${${PING}-}" ] || exit 1
${END}
`;
};
const wrapper = (h: HookName): string => `#!/bin/sh
${block(h)}crewlatch_before="$(dirname -- "$0")/${ASIDE}/${h}"
if [ -x "$crewlatch_before" ]; then exec "$crewlatch_before" "$@"; fi
`;

type Place =
  | { kind: "own"; dir: string }
  /** Committed files. `dir` is where the person's hooks are, not husky's own folder. */
  | { kind: "repo"; dir: string }
  /** `how`: what leads there. */
  | { kind: "outside"; dir: string; how: string };

const inside = (dir: string, of: string): boolean => {
  const r = relative(of, dir);
  return r === "" || (!r.startsWith("..") && resolve(of, r) === dir);
};
const placeOf = (repo: RepoRoot): Place => {
  const set = git(repo.root, "config", "--type=path", "--get", "core.hooksPath");
  const usual = set === null || set === "";
  const path = usual ? join(repo.commonDir, "hooks") : resolve(repo.root, set);
  const dir = realTarget(path) ?? path;
  if (inside(dir, repo.commonDir)) return { kind: "own", dir };
  if (!inside(dir, repo.root)) {
    return { kind: "outside", dir, how: usual ? "its .git/hooks is a link" : "core.hooksPath" };
  }
  // Husky 9 points git at `_`, which it writes again on every install, and runs the files above it.
  return { kind: "repo", dir: basename(dir) === "_" ? dirname(dir) : dir };
};

/** One character per byte, so that a hook in any encoding is written back as it was. */
const read = (path: string): string | null => {
  try {
    return readFileSync(path, "latin1");
  } catch {
    return null;
  }
};
/** There at all, even as a link that leads nowhere. */
const there = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
/** Without a first line that says otherwise it is one too, unless it is a program. */
const isShell = (text: string): boolean =>
  text.startsWith("#!") ? /^#!.*\b(?:sh|bash|dash|ksh|zsh)\b/.test(text) : !text.includes("\0");
/** The file without our block, or null if there is none. */
const without = (text: string): string | null => {
  const [a, b] = [text.indexOf(BEGIN), text.indexOf(END)];
  return a < 0 || b < a
    ? null
    : text.slice(0, a) + text.slice(b + END.length).replace(/^\r?\n/, "");
};

type Done = "installed" | "already" | "by hand";

/** Whether git runs it. On Windows, git goes by what is in the file. */
const runs = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};
/** Whether our block can go into it: not through a link, and not into what isn't in use. */
const editable = (path: string, text: string): boolean => {
  try {
    accessSync(path, constants.W_OK);
    return lstatSync(path).isFile() && runs(path) && isShell(text);
  } catch {
    return false;
  }
};
/** Moves a hook to a folder beside or above. A link goes on leading to the same place. */
const move = (from: string, to: string): void => {
  mkdirSync(dirname(to), { recursive: true });
  const link = lstatSync(from).isSymbolicLink() ? readlinkSync(from) : null;
  if (link === null || isAbsolute(link)) renameSync(from, to);
  else {
    symlinkSync(relative(dirname(to), resolve(dirname(from), link)), to);
    rmSync(from);
  }
};

const intoOwn = (dir: string, h: HookName): Done => {
  const path = join(dir, h);
  const now = read(path);
  if (now?.includes(block(h)) === true) return "already";
  const kept = join(dir, ASIDE, h);
  if (now !== null && without(now) !== null) return prepend(path, now, h);
  if (there(path)) {
    if (there(kept)) {
      throw new Fail(
        `git's hooks folder has both ${h} and ${ASIDE}/${h}, and only one of them can run. Remove or merge one of them`,
      );
    }
    if (now !== null && editable(path, now)) return prepend(path, now, h);
    move(path, kept);
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, wrapper(h), { mode: 0o755 });
  chmodSync(path, 0o755);
  return "installed";
};
/** Puts our block at the top of a shell script, in place of an older one. */
const prepend = (path: string, now: string, h: HookName): Done => {
  const text = without(now) ?? now;
  const first = text.startsWith("#!") ? text.indexOf("\n") + 1 || text.length : 0;
  const head = text.slice(0, first);
  const gap = head === "" || head.endsWith("\n") ? "" : "\n";
  writeFileSync(path, `${head}${gap}${block(h)}${text.slice(first)}`, "latin1");
  return "installed";
};
const intoRepo = (dir: string, h: HookName): Done => {
  const path = join(dir, h);
  const now = read(path);
  if (now === null) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, `#!/bin/sh\n${block(h)}`, { mode: 0o755 });
    return "installed";
  }
  if (now.includes(block(h))) return "already";
  return isShell(now) ? prepend(path, now, h) : "by hand";
};

const byHand = (io: Io, why: string, hooks: readonly HookName[]): number => {
  io.out(why);
  for (const h of hooks) {
    io.out(`At the top of ${h}, after its first line if that starts with #!:`);
    for (const l of block(h).trimEnd().split("\n")) io.out(`    ${l}`);
  }
  io.out("Until then the guard doesn't run. To see whether it does: crewlatch doctor");
  return 1;
};

const bundleOf = (io: Io): string => join(io.pluginRoot, "dist", "guard.js");

export const installGuard = async (io: Io): Promise<number> => {
  const { repo, config } = joinedRepo(io);
  const place = placeOf(repo);
  const version = typeof __CREWLATCH_VERSION__ === "string" ? __CREWLATCH_VERSION__ : "0.0.0-dev";
  if (!existsSync(bundleOf(io))) throw new Fail("this copy of the plugin isn't complete");
  writeGuard(
    repo,
    { bundle: bundleOf(io), version, node: process.execPath },
    config.integration_branch,
  );
  if (place.kind === "outside") {
    return byHand(
      io,
      `git takes this repo's hooks from a folder outside it (${place.how}), so nothing there was changed. A person can add these lines:`,
      HOOKS,
    );
  }
  const into = place.kind === "own" ? intoOwn : intoRepo;
  const done = HOOKS.map((h) => [h, into(place.dir, h)] as const);
  const left = done.filter(([, d]) => d === "by hand").map(([h]) => h);
  if (done.every(([, d]) => d === "already")) {
    io.out("The git guard was already installed. It is up to date.");
  } else if (left.length < HOOKS.length) io.out("The git guard is installed:");
  io.out("  Commits: files that someone else's agent is working on stop an agent, and warn you.");
  io.out(`  Pushes: ${config.integration_branch} and the default branch take only merges by`);
  io.out("  `crewlatch merge`. To push there yourself: git push --no-verify");
  if (place.kind === "repo") {
    const files = HOOKS.filter((h) => !left.includes(h)).map((h) => shown(repo, place.dir, h));
    if (files.length > 0)
      io.out(`Commit ${files.join(" and ")}: the hooks here are part of the repo.`);
  } else {
    const kept = HOOKS.filter(
      (h) => read(join(place.dir, h)) !== wrapper(h) || runs(join(place.dir, ASIDE, h)),
    );
    if (kept.length > 0)
      io.out(
        `Your own ${kept.join(" and ")} still ${kept.length === 1 ? "runs" : "run"}, after it.`,
      );
  }
  if (left.length === 0) return 0;
  return byHand(
    io,
    "These aren't shell scripts, so a person has to call the guard from them:",
    left,
  );
};
const shown = (repo: RepoRoot, dir: string, h: HookName): string =>
  relative(repo.root, join(dir, h)).replaceAll("\\", "/");

/** What only a person may do, in a terminal of their own: Claude's have the session's id. */
export const personOnly = (io: Io, what: string): void => {
  if (sessionOf(io.env) === null) return;
  throw new Fail(
    `only a person can run \`crewlatch ${what}\`, in a terminal outside Claude Code. Nothing was changed`,
  );
};

export const uninstallGuard = async (io: Io): Promise<number> => {
  personOnly(io, "guard uninstall");
  const { repo } = joinedRepo(io);
  const place = placeOf(repo);
  let changed = false;
  if (place.kind !== "outside") {
    for (const h of HOOKS) {
      const path = join(place.dir, h);
      const now = read(path);
      const rest = now === null ? null : without(now);
      if (now === null || rest === null) continue;
      changed = true;
      if (now === wrapper(h) || rest.trim() === "#!/bin/sh") rmSync(path);
      else writeFileSync(path, rest, "latin1");
      const kept = join(place.dir, ASIDE, h);
      if (place.kind === "own" && there(kept) && !there(path)) move(kept, path);
      if (place.kind === "repo") io.out(`Changed ${shown(repo, place.dir, h)}. Commit that.`);
    }
    try {
      if (place.kind === "own") rmdirSync(join(place.dir, ASIDE));
    } catch {
      // Not there, or not empty.
    }
  }
  const had = guardInfo(repo.commonDir) !== null;
  for (const f of ["guard.mjs", "guard.json", "hooks"]) {
    rmSync(join(repo.commonDir, "crewlatch", f), { recursive: true, force: true });
  }
  io.out(
    changed || had
      ? "The git guard is gone from this clone."
      : "The git guard wasn't installed here.",
  );
  if (place.kind === "outside" && had) {
    io.out("If you added its lines to hooks outside this repo, they do nothing now.");
  }
  return 0;
};

/** "unknown": git is too old to be asked (`git hook run` seems to have come with 2.36). */
export type GuardState = "none" | "not run" | "unknown" | "old" | "ok";
/** Asks git itself to run each hook, and the guard to say that it's there. */
export const guardState = (io: Io, repo: RepoRoot): GuardState => {
  if (guardInfo(repo.commonDir) === null) return "none";
  const { dir } = placeOf(repo);
  for (const h of HOOKS) {
    // Asking a hook without our lines would run everything that is in it. Those of
    // this version end the hook there, even if the guard can't answer.
    const text = read(join(dir, h));
    if (text === null || without(text) === null) return "not run";
    if (!text.includes(block(h))) return "old";
    const r = spawnSync("git", ["hook", "run", h, "--", "origin", "origin"], {
      cwd: repo.root,
      encoding: "utf8",
      env: { ...io.env, LC_ALL: "C", [PING]: "1" },
      timeout: 20_000,
      windowsHide: true,
    });
    if (/'hook' is not a git command/.test(r.stderr ?? "")) return "unknown";
    if (!`${r.stdout}${r.stderr}`.includes(PONG)) return "not run";
  }
  return guardIsCurrent(repo, bundleOf(io)) === true ? "ok" : "old";
};
