// SPDX-License-Identifier: Apache-2.0
// Where in git the room's settings are, and getting a clone there (A21).
// `.crewlatch.json` belongs on the integration branch: tasks' branches start
// there, and Crewlatch is off in a checkout without it. A person who says yes
// doesn't have to do that by hand. Nothing here forces, and nothing is lost: git
// itself refuses to switch over work that isn't committed, and we tell it to
// refuse for files that it ignores as well.
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type CrewlatchJson, CrewlatchJsonSchema, RoomSettingsSchema } from "@crewlatch/core";
import { currentBranch, isBranchName } from "../../local/src/git.js";
import { runGit } from "../../local/src/git-run.js";
import { GIT } from "../../local/src/program.js";
import { clean } from "../../local/src/render.js";
import { CONFIG_FILE, findRepo, type RepoRoot } from "../../local/src/repo.js";
import { git } from "./files.js";
import { Fail, type Io } from "./io.js";
import { ASK_MS, FORWARD } from "./merge/git.js";
import { personHere, saysYes } from "./person.js";
import { publish } from "./tasks/publish.js";

const USUAL = RoomSettingsSchema.parse({}).integration_branch;
const remote = (branch: string): string => `refs/remotes/origin/${branch}`;

export const hasOrigin = (repo: RepoRoot): boolean =>
  git(repo.root, "remote", "get-url", "origin") !== null;

/** Asks origin for its branches. A person is there, so git may ask them for a password. */
const fetch = async (repo: RepoRoot, ...refs: string[]): Promise<boolean> => {
  const args = ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "origin", ...refs];
  return (await runGit(repo.root, args, { ms: ASK_MS, ask: true })).ok;
};
/** Also in a clone that was told to follow only one branch. */
const fetchBranch = (repo: RepoRoot, branch: string): Promise<boolean> =>
  fetch(repo, `+refs/heads/${branch}:${remote(branch)}`);

/** Whether `branch` has the room's file: here, or on origin as last seen. */
export const hasRoom = (repo: RepoRoot, branch: string, where: "here" | "origin"): boolean => {
  const ref = where === "here" ? `refs/heads/${branch}` : remote(branch);
  return git(repo.root, "cat-file", "-e", `${ref}:${CONFIG_FILE}`) !== null;
};

/** Before a room is made: is there one already, on a branch this clone hasn't seen yet? */
export const lookAtOrigin = async (io: Io, repo: RepoRoot, branch: string): Promise<void> => {
  if (personHere(io) && hasOrigin(repo)) {
    await fetch(repo);
    await fetchBranch(repo, branch);
  }
};

interface Place {
  branch: string;
  config: CrewlatchJson;
}

/** The rooms on origin's branches, as last fetched. Tasks' branches have copies, which don't count. */
const rooms = (repo: RepoRoot): Place[] => {
  const list = git(repo.root, "for-each-ref", "--format=%(refname:strip=3)", "refs/remotes/origin");
  const names = (list ?? "").split("\n").filter(isBranchName);
  if (names.length === 0) return [];
  const input = names.map((n) => `${remote(n)}:${CONFIG_FILE}\n`).join("");
  const r = spawnSync(GIT, ["cat-file", "--batch-check=%(objectname)"], {
    cwd: repo.root,
    encoding: "utf8",
    input,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  const ids = (r.stdout ?? "").split("\n");
  const known = new Map<string, CrewlatchJson | null>();
  const parsed = (id: string): CrewlatchJson | null => {
    if (!known.has(id)) {
      let config: CrewlatchJson | null = null;
      try {
        const v = JSON.parse(git(repo.root, "cat-file", "blob", id) ?? "");
        config = CrewlatchJsonSchema.safeParse(v).data ?? null;
      } catch {
        // Not JSON, so not a room.
      }
      known.set(id, config);
    }
    return known.get(id) ?? null;
  };
  return names.flatMap((branch, i) => {
    const id = ids[i] ?? "";
    const config = /^[\da-f]{40,64}$/.test(id) ? parsed(id) : null;
    return config !== null && config.integration_branch === branch ? [{ branch, config }] : [];
  });
};

/** Changes to files that git knows. Others are in nobody's way, or git says so. */
const uncommitted = (repo: RepoRoot): boolean =>
  git(repo.root, "status", "--porcelain", "--untracked-files=no", "--ignore-submodules=dirty") !==
  "";

/**
 * Puts this checkout on `branch`, as new as origin's. Returns null, or why it
 * is still where it was. The person's own hooks run, as if they had typed it.
 */
const switchTo = async (repo: RepoRoot, branch: string): Promise<string | null> => {
  const run = async (...args: string[]): Promise<string | null> => {
    const r = await runGit(repo.root, args, { ms: ASK_MS, ask: true, hooks: true });
    return r.ok ? null : `git said: ${clean(r.err, 300)}`;
  };
  const [local, there] = [`refs/heads/${branch}`, remote(branch)];
  const has = (a: string, b: string): boolean =>
    git(repo.root, "merge-base", "--is-ancestor", b, a) !== null;
  const known = git(repo.root, "show-ref", "--verify", "--quiet", local) !== null;
  if (known && !has(there, local) && !has(local, there)) {
    const n = Number(git(repo.root, "rev-list", "--count", local, "--not", there) ?? 0);
    return `your own ${branch} has ${n} commit${n === 1 ? "" : "s"} that origin's doesn't. To keep it under another name: git branch -m ${branch} ${branch}-2`;
  }
  let why: string | null = null;
  if (currentBranch(repo) === branch) why = await run("merge", ...FORWARD, there);
  else {
    // First the branch and then this checkout, so that it can't end up halfway.
    if (known && !has(local, there))
      why = await run("fetch", "--quiet", "--no-write-fetch-head", ".", `${there}:${local}`);
    const how = known ? ["--no-guess", branch] : ["--no-track", "-c", branch, there];
    why ??= await run("switch", "--quiet", "--no-overwrite-ignore", ...how);
    if (currentBranch(repo) === branch) why = null; // only a hook of theirs that runs afterwards failed
  }
  // For a later `git pull`. Not with --track, which a clone of one branch refuses.
  if (why === null && git(repo.root, "config", "--get", `branch.${branch}.remote`) === null) {
    git(repo.root, "config", `branch.${branch}.remote`, "origin");
    git(repo.root, "config", `branch.${branch}.merge`, local);
  }
  return why;
};

/** For `join` in a checkout without the room's settings: finds them, and offers to go there. */
export const goToRoom = async (io: Io, notHere: string): Promise<void> => {
  const repo = findRepo(io.cwd);
  if (repo === null || !hasOrigin(repo)) throw new Fail(notHere);
  const person = personHere(io);
  let found: Place[] = [];
  if (person) {
    io.out("Looking for this repo's room on origin...");
    if (await fetchBranch(repo, USUAL)) found = rooms(repo);
    if (found.length === 0) await fetch(repo);
  }
  if (found.length === 0) found = rooms(repo);
  const [place] = found;
  if (place === undefined) throw new Fail(notHere);
  if (found.length > 1) {
    const names = found.map((p) => p.branch).join(", ");
    throw new Fail(
      `origin has more than one room, on these branches: ${names}. Switch to the one you were invited to, then run this again`,
    );
  }
  const { branch, config } = place;
  const byHand = `Switch to it with: git switch ${branch}. Then run this again`;
  if (!person) throw new Fail(`the room's settings are on the branch ${branch}. ${byHand}`);
  io.out(`This repo's room is on the branch ${branch}: ${config.room} on ${config.relay}`);
  if (uncommitted(repo)) {
    throw new Fail(
      `you have uncommitted changes, so nothing was switched. Commit or stash them, then run this again`,
    );
  }
  if (!(await saysYes(io, `Switch this clone to ${branch}?`))) {
    throw new Fail(`Crewlatch only works where those settings are. ${byHand}`);
  }
  const why = await switchTo(repo, branch);
  if (why !== null) throw new Fail(`couldn't switch to ${branch}: ${why}`);
  io.out(`Switched to ${branch}.`);
};

/**
 * For `room create`: shows the new config and offers to put it on the
 * integration branch, which has to exist here. True if teammates can join now.
 */
export const offerPush = async (
  io: Io,
  repo: RepoRoot,
  config: CrewlatchJson,
): Promise<boolean> => {
  const branch = config.integration_branch;
  const heads = git(repo.root, "for-each-ref", "--count=1", "refs/remotes/origin");
  const own = git(repo.root, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
  // The first branch of an empty repo becomes its default one: not ours to choose.
  if (!personHere(io) || !hasOrigin(repo) || !heads || own === null) return false;

  const file = join(repo.root, CONFIG_FILE);
  const text = readFileSync(file, "utf8");
  const there = git(repo.root, "rev-parse", "--verify", "--quiet", remote(branch)) !== null;
  const args = ["rev-list", "--count", `refs/heads/${branch}`, "--not", "--remotes=origin"];
  const more = there ? 0 : Number(git(repo.root, ...args) ?? 0);
  io.out(`Teammates find the room by this file, ${CONFIG_FILE}. It holds no secret:`);
  for (const l of text.trimEnd().split("\n")) io.out(`  ${l}`);
  io.out(
    `It can go to origin now, as a commit on ${branch}${there ? "" : ", a new branch there"}.`,
  );
  if (more > 0) {
    const [commits, go] = more === 1 ? ["commit", "goes"] : ["commits", "go"];
    io.out(
      `${more} ${commits} of yours that ${more === 1 ? "isn't" : "aren't"} on origin yet ${go} along.`,
    );
  }
  const stay = uncommitted(repo);
  if (stay) io.out("This clone stays where it is, because you have uncommitted changes.");
  const question = stay ? "Push it?" : `Push it, and switch this clone to ${branch}?`;
  if (!(await saysYes(io, question))) return false;
  if (readFileSync(file, "utf8") !== text) {
    io.out(`${CONFIG_FILE} changed while this waited, so nothing was pushed.`);
    return false;
  }
  try {
    await publish(io, { repo, config }, { replace: false, only: [CONFIG_FILE] });
  } catch (e) {
    if (!(e instanceof Fail)) throw e;
    io.out(e.message);
    return false;
  }
  const here = currentBranch(repo) ?? "the commit it is on";
  if (stay) {
    io.out(`Once your changes are committed: rm ${CONFIG_FILE}, then git switch ${branch}`);
    return true;
  }
  // git won't switch over a file that it doesn't know, even one just like its own.
  rmSync(file);
  const why = await switchTo(repo, branch);
  if (why === null) io.out(`This clone is on ${branch} now.`);
  else {
    writeFileSync(file, text);
    io.out(`But this clone stays on ${here}: ${why}`);
  }
  return true;
};
