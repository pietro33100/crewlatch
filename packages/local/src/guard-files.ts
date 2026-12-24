// SPDX-License-Identifier: Apache-2.0
// The git guard's own files (ADR 0014), in `<git-common-dir>/crewlatch/`: a copy
// of its bundle, so that a plugin update or removal can't break git, and one
// small script per hook. `crewlatch guard install` puts them there, and each
// starting session brings an old copy up to date.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { defaultBranches, isBranchName } from "./git.js";
import { type RepoRoot, writePrivate } from "./repo.js";

export const HOOKS = ["pre-commit", "pre-push"] as const;
export type HookName = (typeof HOOKS)[number];

/** The bundle's exit codes. Any other means that it broke, which is no verdict. */
export const VERDICT = { pass: 0, stop: 3 } as const;

/** Set by doctor: the guard then only says this, and stops the hook. */
export const PING = "CREWLATCH_GUARD_PING";
export const PONG = "crewlatch guard: here";

const InfoSchema = z.object({
  version: z.string(),
  /** The Node that installed it: known to be new enough, unlike whatever is on the PATH. */
  node: z.string(),
  /** For checkouts of branches that don't have .crewlatch.json, such as main. */
  integration: z.string(),
});
export type GuardInfo = z.output<typeof InfoSchema>;

const dir = (commonDir: string): string => join(commonDir, "crewlatch");
const at = (commonDir: string) => ({
  bundle: join(dir(commonDir), "guard.mjs"),
  info: join(dir(commonDir), "guard.json"),
  script: (h: HookName): string => join(dir(commonDir), "hooks", h),
});

export const guardInfo = (commonDir: string): GuardInfo | null => {
  try {
    const r = InfoSchema.safeParse(JSON.parse(readFileSync(at(commonDir).info, "utf8")));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
};

const quoted = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;

/**
 * Finds a Node and runs the bundle. If that can't be done, a commit goes
 * through, as an edit would, and a push to a protected branch doesn't.
 */
const script = (hook: HookName, node: string, branches: readonly string[]): string => {
  const push = hook === "pre-push";
  const run = `"$node" "$guard" ${hook} "$@"`;
  const refs = branches.map((b) => `refs/heads/${b}`).join(" | ");
  return `#!/bin/sh
# SPDX-License-Identifier: Apache-2.0
# Crewlatch's git guard. Made by: crewlatch guard install
guard="$(dirname -- "$0")/../guard.mjs"
node=${quoted(node.replaceAll("\\", "/"))}
[ -x "$node" ] || node=$(command -v node) || node=
${push ? "refs=$(cat)\n" : ""}if [ -n "$node" ] && [ -f "$guard" ]; then
  ${push ? `printf '%s\\n' "$refs" | ${run}` : run}
  code=$?
  [ $code -eq ${VERDICT.pass} ] && exit 0
  [ $code -eq ${VERDICT.stop} ] && exit 1
fi
${
  push
    ? `while read -r line; do
  # The last but one: what is pushed comes first, and may have spaces.
  line=\${line% *}
  ref=\${line##* }
  case "$ref" in
    ${refs})
      echo "crewlatch: the git guard can't run, so nothing can be pushed to $ref. See: crewlatch doctor" >&2
      exit 1 ;;
  esac
done <<REFS
$refs
REFS`
    : "echo \"crewlatch: the git guard can't run, so this commit wasn't checked. See: crewlatch doctor\" >&2"
}
exit 0
`;
};

export interface GuardSource {
  /** The plugin's dist/guard.js. */
  bundle: string;
  version: string;
  node: string;
}

const scripts = (repo: RepoRoot, node: string, integration: string): Map<HookName, string> => {
  const branches = [...new Set([integration, ...defaultBranches(repo)])].filter(isBranchName);
  return new Map(HOOKS.map((h) => [h, script(h, node, branches)]));
};

/** Throws if the files can't be written. */
export const writeGuard = (repo: RepoRoot, from: GuardSource, integration: string): void => {
  const to = at(repo.commonDir);
  writePrivate(to.bundle, readFileSync(from.bundle));
  for (const [h, text] of scripts(repo, from.node, integration)) {
    writePrivate(to.script(h), text, 0o700);
  }
  const info: GuardInfo = { version: from.version, node: from.node, integration };
  writePrivate(to.info, `${JSON.stringify(info)}\n`);
};

/** Whether the copy in the repo is the one in this plugin. Null if there is no copy. */
export const guardIsCurrent = (repo: RepoRoot, bundle: string): boolean | null => {
  const to = at(repo.commonDir);
  const info = guardInfo(repo.commonDir);
  if (info === null || !existsSync(to.bundle)) return null;
  try {
    return (
      readFileSync(to.bundle).equals(readFileSync(bundle)) &&
      [...scripts(repo, info.node, info.integration)].every(
        ([h, text]) => readFileSync(to.script(h), "utf8") === text,
      )
    );
  } catch {
    return false;
  }
};

const newer = (a: string, b: string): boolean =>
  a.localeCompare(b, "en", { numeric: true, sensitivity: "base" }) > 0;

/** Brings an installed guard up to date, and never back. Installs nothing. Never throws. */
export const refreshGuard = (repo: RepoRoot, from: GuardSource, integration: string): boolean => {
  try {
    const info = guardInfo(repo.commonDir);
    if (info === null || newer(info.version, from.version)) return false;
    const same = info.integration === integration && existsSync(info.node);
    if (same && guardIsCurrent(repo, from.bundle) === true) return false;
    writeGuard(repo, from, integration);
    return true;
  } catch {
    return false; // the old copy goes on working
  }
};
