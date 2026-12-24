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
/** A big rebase, or one that signs its commits. */
const REBASE_MS = 5 * 60_000;
/** The repo's own pre-push hooks run in it, and may run tests. */
const PUSH_MS = 15 * 60_000;

const lines = (nul: string): string[] => nul.split("\0").filter((f) => f !== "");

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
    const r = await runGit(this.repo.root, args, { ms, env: { GIT_EDITOR: "true" } });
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
  async fetch(): Promise<boolean> {
    const spec = `+refs/heads/${this.integration}:${this.remote}`;
    const args = ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head"];
    const r = await runGitPatiently(
      this.repo.root,
      [...args, "--no-recurse-submodules", "origin", spec],
      { ms: FETCH_MS },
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

  /** A file as committed there, to the last byte. */
  async fileAt(commit: string, path: string): Promise<string | null> {
    const r = await this.run(["show", `${commit}:${path}`]);
    return r.ok ? r.out : null;
  }

  /** Files that aren't committed: changed, staged, or unknown to git and not ignored. */
  async uncommitted(): Promise<string[]> {
    const r = await this.run(["status", "--porcelain", "-z", "--no-renames"]);
    return r.ok ? lines(r.out).map((l) => l.slice(3)) : ["(git status failed)"];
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
    const own = ["-c", "rebase.autoStash=false", "-c", "rebase.updateRefs=false"];
    const how = ["--quiet", "--no-stat", "--no-fork-point", "--no-rebase-merges"];
    return (await this.run([...own, "rebase", ...how, onto], REBASE_MS)).ok;
  }
  goOn = async (): Promise<boolean> => (await this.run(["rebase", "--continue"], REBASE_MS)).ok;
  abort = async (): Promise<boolean> => (await this.run(["rebase", "--abort"])).ok;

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
  /** Those of `files` that were added with a conflict marker still in them. */
  async marked(files: readonly string[]): Promise<string[]> {
    if (files.length === 0) return [];
    const marker = "^(<<<<<<<|>>>>>>>) ";
    const r = await this.run(["grep", "--cached", "-l", "-z", "-E", "-e", marker, "--", ...files]);
    return lines(r.out);
  }
  /** Takes the integration branch's version, which a rebase calls ours. */
  takeUpstream = async (file: string): Promise<boolean> =>
    (await this.run(["checkout", "--ours", "--", file])).ok;
  add = async (file: string): Promise<boolean> => (await this.run(["add", "--", file])).ok;

  /** The commits that changed a file on the integration branch since the task's branch left it. */
  async changedBy(file: string, since: string, until: string): Promise<string[]> {
    const base = await this.read("merge-base", since, until);
    if (base === null) return [];
    const out = await this.read("log", "--format=%H", `${base}..${until}`, "--", file);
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
