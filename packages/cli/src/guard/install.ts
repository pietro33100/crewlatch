// SPDX-License-Identifier: Apache-2.0
// `crewlatch guard install` and `uninstall` (spec §9, ADR 0014). Whatever hooks
// a repo has go on running, after ours and with the same arguments and input:
//  - in git's own hooks folder, ours takes the place of an old one, which stays
//    beside it and is run from there;
//  - in a hooks folder inside the repo, such as husky's, a marked block goes at
//    the top of the file. It is committed, and does nothing in other clones;
//  - in a folder elsewhere, which other repos may use too, nothing is changed.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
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
const BEFORE = ".before-crewlatch";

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
${END}
`;
};
const wrapper = (h: HookName): string => `#!/bin/sh
${block(h)}crewlatch_before="$(dirname -- "$0")/${h}${BEFORE}"
if [ -x "$crewlatch_before" ]; then exec "$crewlatch_before" "$@"; fi
`;

type Place =
  | { kind: "own"; dir: string }
  /** Committed files. `dir` is where the person's hooks are, not husky's own folder. */
  | { kind: "repo"; dir: string }
  | { kind: "outside"; dir: string };

const inside = (dir: string, of: string): boolean => {
  const r = relative(of, dir);
  return r === "" || (!r.startsWith("..") && resolve(of, r) === dir);
};
const placeOf = (repo: RepoRoot): Place => {
  const set = git(repo.root, "config", "--type=path", "--get", "core.hooksPath");
  if (set === null || set === "") return { kind: "own", dir: join(repo.commonDir, "hooks") };
  const dir = realTarget(resolve(repo.root, set)) ?? resolve(repo.root, set);
  if (inside(dir, repo.commonDir)) return { kind: "own", dir };
  if (!inside(dir, repo.root)) return { kind: "outside", dir };
  // Husky 9 points git at `_`, which it writes again on every install, and runs the files above it.
  return { kind: "repo", dir: basename(dir) === "_" ? dirname(dir) : dir };
};

const read = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};
/** There at all, even as a link that leads nowhere. */
const there = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const isShell = (text: string): boolean =>
  !text.startsWith("#!") || /^#!.*\b(?:sh|bash|dash|ksh|zsh)\b/.test(text);
/** The file without our block, or null if there is none. */
const without = (text: string): string | null => {
  const [a, b] = [text.indexOf(BEGIN), text.indexOf(END)];
  return a < 0 || b < a
    ? null
    : text.slice(0, a) + text.slice(b + END.length).replace(/^\r?\n/, "");
};

type Done = "installed" | "already" | "by hand";

const intoOwn = (dir: string, h: HookName): Done => {
  const path = join(dir, h);
  const now = read(path);
  if (now === wrapper(h)) return "already";
  const [kept, ours] = [`${path}${BEFORE}`, now !== null && without(now) !== null];
  if (!ours && there(path)) {
    if (there(kept)) {
      throw new Fail(
        `git's hooks folder has both ${h} and ${h}${BEFORE}, so there's no place to keep the first. Rename or remove one of them`,
      );
    }
    renameSync(path, kept);
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, wrapper(h), { mode: 0o755 });
  chmodSync(path, 0o755);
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
  if (!isShell(now)) return "by hand";
  const text = without(now) ?? now;
  const first = text.startsWith("#!") ? text.indexOf("\n") + 1 || text.length : 0;
  const head = text.slice(0, first);
  const gap = head === "" || head.endsWith("\n") ? "" : "\n";
  writeFileSync(path, `${head}${gap}${block(h)}${text.slice(first)}`);
  return "installed";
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
      "git takes this repo's hooks from a folder outside it (core.hooksPath), so nothing there was changed. A person can add these lines:",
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
    const kept = HOOKS.filter((h) => there(join(place.dir, `${h}${BEFORE}`)));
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
      else writeFileSync(path, rest);
      const kept = `${path}${BEFORE}`;
      if (place.kind === "own" && there(kept) && !there(path)) renameSync(kept, path);
      if (place.kind === "repo") io.out(`Changed ${shown(repo, place.dir, h)}. Commit that.`);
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
    // Asking a hook without our lines would run everything that is in it.
    const text = read(join(dir, h));
    if (text === null || without(text) === null) return "not run";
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
