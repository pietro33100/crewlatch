// SPDX-License-Identifier: Apache-2.0
// `pnpm demo --clean`: removes what earlier demos left in the user's Claude Code
// configuration. Claude Code's own `claude purge` deletes its records (folder
// trust, transcripts, typed prompts), so we never edit ~/.claude.json. We delete
// only our plugin's data for those repos, and a demo's leftover folder. Nothing
// counts as a demo's unless its folder is named the way the demo names it.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { command } from "../../cli/src/claude.js";
import { DataDir } from "../../local/src/data.js";
import { repoKey } from "../../local/src/repo.js";
import { nodeIsOldEnough, processAlive } from "../../local/src/shim.js";

/** Older ones can also delete the memory of a project with a similar name (2.1.353's changelog). */
const MIN_CLAUDE = "2.1.353";
/** An empty file that a demo leaves in its repo's plugin data. */
export const MARK = "demo";
/** In the demo's folder, while it runs: its process id. */
export const PID_FILE = "demo.pid";

const NAME = /^crewlatch-demo-([A-Za-z0-9]{6})$/;
/** Two worktrees of one repo, or, in the release demo, two clones. */
const WORKTREES = ["a", "b"] as const;

/** The system's temporary folders. Demos of a shell with another TMPDIR may be in any of them. */
const isTemp = (dir: string, extra: readonly string[]): boolean =>
  extra.includes(dir) ||
  /^(\/private)?(\/tmp|\/var\/tmp|\/var\/folders\/[^/]+\/[^/]+\/T)$/.test(dir) ||
  /^[A-Za-z]:\\.*\\Temp$/i.test(dir);

export interface CleanOptions {
  /** Claude Code's config directory, and the file with its folder-trust entries. */
  config: string;
  projectsFile: string;
  /** Runs `claude <args>` and says whether it worked. */
  claude: (args: string[]) => boolean;
  claudeVersion: string | null;
  temps?: readonly string[];
  out: (line: string) => void;
  /** Null when nobody is there to answer. */
  ask: ((question: string) => Promise<string>) | null;
  yes: boolean;
  dryRun: boolean;
}

interface Demo {
  root: string;
  trusted: string[];
  transcripts: string[];
  /** Keys of its entries in the plugin's data. */
  data: string[];
  folder: boolean;
  busy: string | null;
}

const list = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};
/** How Claude Code names a project's transcript folder. */
const encoded = (path: string): string => path.replace(/[^a-zA-Z0-9]/g, "-");

/** The projects in Claude Code's file, as paths. On Windows it writes them with forward slashes. */
const trustEntries = (file: string): string[] => {
  try {
    const v = JSON.parse(readFileSync(file, "utf8")) as { projects?: Record<string, unknown> };
    return Object.keys(v.projects ?? {}).map((p) => p.replaceAll("/", sep));
  } catch {
    return [];
  }
};

export const find = (
  o: Pick<CleanOptions, "config" | "projectsFile" | "temps">,
): { demos: Demo[]; marked: string[]; others: number; untied: number } => {
  const temps = [...(o.temps ?? [realpathSync.native(tmpdir())])];
  const roots = new Set<string>();
  const trusted = trustEntries(o.projectsFile).filter((p) => {
    const root = dirname(p);
    const mine =
      (WORKTREES as readonly string[]).includes(basename(p)) &&
      NAME.test(basename(root)) &&
      isTemp(dirname(root), temps);
    if (mine) {
      roots.add(root);
      temps.push(dirname(root));
    }
    return mine;
  });
  // A transcript folder's name has lost the path's punctuation, so rebuild the
  // path from the temporary folders we know, and take it only if it fits exactly.
  const looksLike = /-crewlatch-demo-([A-Za-z0-9]{6})-[ab]$/;
  const transcripts = list(join(o.config, "projects")).filter((n) => looksLike.test(n));
  const fits = (n: string, root: string): boolean =>
    WORKTREES.some((w) => encoded(join(root, w)) === n);
  for (const n of transcripts) {
    const suffix = looksLike.exec(n)?.[1];
    for (const t of temps) {
      const root = join(t, `crewlatch-demo-${suffix}`);
      if (fits(n, root)) roots.add(root);
    }
  }
  for (const t of temps) {
    for (const n of list(t)) if (NAME.test(n)) roots.add(join(t, n));
  }

  const data = new DataDir(join(o.config, "plugins", "data", "crewlatch-inline"));
  const repos = join(data.root, "repos");
  const keys = new Set(list(repos).filter((k) => /^[0-9a-f]{16}$/.test(k)));
  const open = data.runs().filter((r) => processAlive(r.pid));
  const inUse = (key: string): boolean =>
    open.some((r) => r.session !== null && data.repo(key).agentOf(r.session) !== null);

  const demos = [...roots].sort().map((root): Demo => {
    const own = WORKTREES.map((w) => repoKey(join(root, w, ".git"))).filter((k) => keys.delete(k));
    const folder = existsSync(root);
    let pid = Number.NaN;
    try {
      pid = Number(readFileSync(join(root, PID_FILE), "utf8"));
    } catch {
      // An older demo, or no folder.
    }
    const running = folder && (Number.isInteger(pid) && pid > 0 ? processAlive(pid) : true);
    return {
      root,
      trusted: trusted.filter((p) => dirname(p) === root),
      transcripts: transcripts.filter((n) => fits(n, root)),
      data: own,
      folder,
      busy: own.some(inUse)
        ? "a Claude Code session is still open in it"
        : running
          ? "its folder is there, so it may still be running"
          : null,
    };
  });
  const marked = [...keys].filter((k) => existsSync(join(repos, k, MARK)) && !inUse(k));
  const untied = transcripts.filter((n) => !demos.some((d) => d.transcripts.includes(n))).length;
  return { demos, marked, others: keys.size - marked.length, untied };
};

const has = (d: Demo): boolean =>
  d.folder || d.trusted.length + d.transcripts.length + d.data.length > 0;
const n = (x: number, one: string, many = `${one}s`): string => `${x} ${x === 1 ? one : many}`;

export const clean = async (o: CleanOptions): Promise<number> => {
  const { out } = o;
  const found = find(o);
  const all = found.demos.filter(has);
  const demos = all.filter((d) => d.busy === null);
  const repos = join(o.config, "plugins", "data", "crewlatch-inline", "repos");
  for (const d of demos) {
    out(d.root);
    const parts = [
      n(d.trusted.length, "folder-trust entry", "folder-trust entries"),
      n(d.transcripts.length, "transcript folder"),
      n(d.data.length, "plugin data entry", "plugin data entries"),
      ...(d.folder ? ["the folder itself"] : []),
    ];
    out(`  ${parts.join(", ")}`);
  }
  if (found.marked.length > 0) {
    out(`${n(found.marked.length, "plugin data entry", "plugin data entries")} of other demos`);
  }
  for (const d of all) if (d.busy !== null) out(`Skipped: ${d.root}: ${d.busy}`);
  if (found.untied > 0) {
    out(
      `Left alone: ${n(found.untied, "transcript folder")} that may be a demo's, but can't be tied to one`,
    );
  }
  if (found.others > 0) {
    out(
      `Left alone: ${n(found.others, "other repo")} in Crewlatch's data (your own rooms, or demos that can't be told from them)`,
    );
  }
  if (demos.length === 0 && found.marked.length === 0) {
    out("There's nothing of a demo's to remove.");
    return 0;
  }
  if (o.dryRun) {
    out("This was a dry run: nothing was removed.");
    return 0;
  }
  const records = demos.filter((d) => d.trusted.length + d.transcripts.length > 0);
  if (records.length > 0) {
    if (o.claudeVersion === null || !nodeIsOldEnough(o.claudeVersion, MIN_CLAUDE)) {
      out(`This needs Claude Code ${MIN_CLAUDE} or newer on your PATH, for \`claude purge\`.`);
      return 1;
    }
  }
  if (!o.yes) {
    const answer =
      o.ask === null ? null : await o.ask("Remove all of this? It can't be undone. [y/N] ");
    if (answer === null) out("Nothing was removed. To go ahead: pnpm demo --clean --yes");
    if (answer === null || !/^y(es)?$/i.test(answer.trim())) return answer === null ? 1 : 0;
  }

  for (const d of records) {
    for (const w of WORKTREES) {
      const path = join(d.root, w);
      const known = d.trusted.includes(path) || d.transcripts.includes(encoded(path));
      if (known && !o.claude(["purge", "--yes", path])) out(`claude purge failed for ${path}`);
    }
  }
  for (const k of [...demos.flatMap((d) => d.data), ...found.marked]) {
    rmSync(join(repos, k), { recursive: true, force: true });
  }
  for (const d of demos) if (d.folder) rmSync(d.root, { recursive: true, force: true });

  const after = find(o);
  const left = after.demos.filter((d) => has(d) && d.busy === null).length + after.marked.length;
  out(left === 0 ? "Done." : `${n(left, "demo")} couldn't be removed completely; see above.`);
  return left === 0 ? 0 : 1;
};

/** Runs the real `claude`, by default with the user's own configuration. */
export const runClaude =
  (claude: string, env: NodeJS.ProcessEnv = process.env) =>
  (args: string[]): boolean => {
    const [cmd, all, shell] = command(claude, args);
    const opts = { env, shell, stdio: "ignore", timeout: 60_000, windowsHide: true } as const;
    return spawnSync(cmd, all, opts).status === 0;
  };
