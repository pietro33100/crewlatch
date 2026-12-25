// SPDX-License-Identifier: Apache-2.0
// The git steps of a merge (spec §9), in the author's own checkout. The only
// push is `push()`: one commit id to the integration branch, never forced. The
// server refuses it if it isn't a fast-forward, and so do we before that.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizePath } from "@crewlatch/core";
import { type Ran, runGit, runGitPatiently } from "../../../local/src/git-run.js";
import type { RepoRoot } from "../../../local/src/repo.js";

const LOCAL_MS = 30_000;
const FETCH_MS = 60_000;
/** With a person who may have to find their password. */
export const ASK_MS = 5 * 60_000;
/** A big rebase, or one that signs its commits. */
const REBASE_MS = 5 * 60_000;
/** The repo's own pre-push hooks run in it, and may run tests. */
export const PUSH_MS = 15 * 60_000;

/** For `git merge`: only forwards, and never over a file here that git ignores. */
export const FORWARD = ["--quiet", "--ff-only", "--no-overwrite-ignore"];

/** What git leaves around a conflict. The lines between them are harder to tell from text. */
const MARKER = "^(<{7,}|>{7,}) ";

const lines = (nul: string): string[] => nul.split("\0").filter((f) => f !== "");

export interface Uncommitted {
  path: string;
  /** False for a file that git doesn't know. */
  tracked: boolean;
}

export class MergeGit {
  /** What git last had to say, for the person. */
  said = "";
  /** The integration branch here, and as last seen on origin. */
  readonly ref: string;
  readonly remote: string;

  constructor(
    readonly repo: RepoRoot,
    readonly integration: string,
    readonly branch: string,
  ) {
    this.ref = `refs/heads/${integration}`;
    this.remote = `refs/remotes/origin/${integration}`;
  }

  private async run(args: readonly string[], ms = LOCAL_MS): Promise<Ran> {
    // File names are names, not patterns: one may well start with a colon.
    const env = { GIT_EDITOR: "true", GIT_LITERAL_PATHSPECS: "1" };
    const r = await runGit(this.repo.root, args, { ms, env });
    if (!r.ok) this.said = r.err;
    return r;
  }
  private async read(...args: string[]): Promise<string | null> {
    const r = await this.run(args);
    return r.ok ? r.out.trim() : null;
  }

  hasOrigin = async (): Promise<boolean> =>
    (await this.read("remote", "get-url", "origin")) !== null;

  /** Brings origin's integration branch up to date here. False if that failed. */
  async fetch(ask = false): Promise<boolean> {
    const spec = `+refs/heads/${this.integration}:${this.remote}`;
    const args = ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head"];
    const r = await runGitPatiently(
      this.repo.root,
      [...args, "--no-recurse-submodules", "origin", spec],
      { ms: ask ? ASK_MS : FETCH_MS, ask },
    );
    if (!r.ok) this.said = r.err;
    return r.ok;
  }

  commit = (ref: string): Promise<string | null> =>
    this.read("rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
  head = (): Promise<string | null> => this.commit("HEAD");
  /** The branch checked out here, or null in the middle of a rebase. */
  current = (): Promise<string | null> => this.read("symbolic-ref", "--short", "--quiet", "HEAD");
  contains = async (whole: string, part: string): Promise<boolean> =>
    (await this.run(["merge-base", "--is-ancestor", part, whole])).ok;
  /** How many commits `to` has that `from` doesn't. */
  ahead = async (from: string, to: string): Promise<number> =>
    Number((await this.read("rev-list", "--count", `${from}..${to}`)) ?? 0);
  /** How many of those are merges, which a straight history has none of. */
  merges = async (from: string, to: string): Promise<number> =>
    Number((await this.read("rev-list", "--count", "--merges", `${from}..${to}`)) ?? 0);
  base = (a: string, b: string): Promise<string | null> => this.read("merge-base", a, b);

  /** A file as committed there, to the last byte. */
  async fileAt(commit: string, path: string): Promise<string | null> {
    const r = await this.run(["show", `${commit}:${path}`]);
    return r.ok ? r.out : null;
  }

  /** Files that aren't committed, whatever this person's git is set to leave out. */
  async uncommitted(): Promise<Uncommitted[]> {
    const all = ["--untracked-files=normal", "--ignore-submodules=none"];
    const r = await this.run(["status", "--porcelain", "-z", "--no-renames", ...all]);
    if (!r.ok) return [{ path: "(git status failed)", tracked: true }];
    return lines(r.out).map((l) => ({ path: l.slice(3), tracked: !l.startsWith("??") }));
  }
  /** Those of `files` that aren't the same in both commits. All of them, if git can't tell. */
  async differing(a: string, b: string, files: readonly string[]): Promise<string[]> {
    const r = await this.run(["diff-tree", "-r", "--name-only", "-z", a, b, "--", ...files]);
    return r.ok ? lines(r.out) : [...files];
  }

  // --------------------------------------------------------------- the rebase

  get rebasing(): boolean {
    return ["rebase-merge", "rebase-apply"].some((d) => existsSync(join(this.repo.gitDir, d)));
  }
  /** What the branch was before the rebase that is going on. Git's ORIG_HEAD may have moved since. */
  get before(): string | null {
    try {
      const sha = readFileSync(join(this.repo.gitDir, "rebase-merge", "orig-head"), "utf8").trim();
      return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
    } catch {
      return null;
    }
  }
  /** True if it went through, and false if it stopped or failed: see `rebasing`. */
  async rebase(onto: string): Promise<boolean> {
    const own = ["autoStash=false", "updateRefs=false", "backend=merge"];
    const how = ["--quiet", "--no-stat", "--no-fork-point", "--no-rebase-merges"];
    const set = own.flatMap((s) => ["-c", `rebase.${s}`]);
    return this.moved(await this.run([...set, "rebase", ...how, onto], REBASE_MS));
  }
  goOn = async (): Promise<boolean> =>
    this.moved(await this.run(["rebase", "--continue"], REBASE_MS));
  abort = async (): Promise<boolean> => this.moved(await this.run(["rebase", "--abort"]));
  /** Which step of the rebase it is at: the same again means that it can't go on. */
  async step(): Promise<string> {
    const file = join(this.repo.gitDir, "rebase-merge", "msgnum");
    return `${existsSync(file) ? readFileSync(file, "utf8").trim() : ""} ${await this.head()}`;
  }
  /**
   * A rebase leaves submodules at the commits they were at, where they look like
   * changes of the author's. Those that aren't in this checkout stay out of it.
   */
  private async moved(r: Ran): Promise<boolean> {
    if (existsSync(join(this.repo.root, ".gitmodules"))) {
      await this.run(["submodule", "update", "--quiet", "--recursive"], FETCH_MS);
      if (!r.ok) this.said = r.err;
    }
    return r.ok;
  }

  async unmerged(): Promise<string[]> {
    const r = await this.run(["diff", "--name-only", "--diff-filter=U", "-z"]);
    return lines(r.out);
  }
  /** Files changed but not added, in the middle of a rebase. */
  async unstaged(): Promise<string[]> {
    const r = await this.run(["diff", "--name-only", "-z"]);
    const others = await this.run(["ls-files", "--others", "--exclude-standard", "-z"]);
    return [...lines(r.out), ...lines(others.out)];
  }
  /** Files with more conflict markers in `to` than in `from`. Without `to`: in what is added. */
  async marked(from: string, to: string | null): Promise<string[]> {
    const how = ["--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", "-z"];
    const what = to === null ? ["--cached", from] : [from, to];
    const r = await this.run(["diff", ...how, `-G${MARKER}`, ...what]);
    if (!r.ok) return ["(git diff failed)"];
    const count = async (at: string, f: string): Promise<number> =>
      ((await this.fileAt(at, f)) ?? "").match(new RegExp(MARKER, "gm"))?.length ?? 0;
    const found: string[] = [];
    for (const f of lines(r.out)) {
      if ((await count(to ?? ":0", f)) > (await count(from, f))) found.push(f);
    }
    return found;
  }
  /** Takes the integration branch's version, which a rebase calls ours. */
  takeUpstream = async (file: string): Promise<boolean> =>
    (await this.run(["checkout", "--ours", "--", file])).ok;
  add = async (file: string): Promise<boolean> => (await this.run(["add", "--", file])).ok;

  /** The commits after `base`, up to `until`, oldest first. With `file`: those that changed it. */
  async history(base: string, until: string, file?: string): Promise<string[]> {
    const only = file === undefined ? [] : ["--", file];
    const range = ["--reverse", "--topo-order", `${base}..${until}`];
    const out = await this.read("rev-list", ...range, ...only);
    return out === null || out === "" ? [] : out.split("\n");
  }

  // ----------------------------------------------------------------- landing

  /** Both names of a renamed file count as changed. Names that no lease could have are left out. */
  async files(from: string, to: string): Promise<string[]> {
    const r = await this.run(["diff", "--name-only", "--no-renames", "-z", from, to]);
    return lines(r.out).filter((f) => normalizePath(f).ok);
  }

  /** Pushes one commit. False says only that git failed: ask origin what is there now. */
  async push(onto: string, sha: string, token: string): Promise<boolean> {
    if (!/^[0-9a-f]{40,64}$/.test(sha) || !(await this.contains(sha, onto))) return false;
    const args = ["push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no"];
    const r = await runGit(
      this.repo.root,
      [...args, "origin", `${sha}:refs/heads/${this.integration}`],
      { ms: PUSH_MS, hooks: true, env: { CREWLATCH_SLOT_TOKEN: token } },
    );
    if (!r.ok) this.said = r.err;
    return r.ok;
  }
}
