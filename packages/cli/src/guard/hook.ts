// SPDX-License-Identifier: Apache-2.0
// What the git hooks decide (spec §9). Pre-commit is the backstop for files that
// were written without the edit tools; like the edit gate, it lets a commit
// through when the relay can't be asked. Pre-push keeps the integration and
// default branches for `crewlatch merge`; without an answer, those stay closed.
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { checkEdit, type EditCheck, own, type RoomState } from "@crewlatch/core";
import { defaultBranches } from "../../../local/src/git.js";
import { guardInfo, VERDICT } from "../../../local/src/guard-files.js";
import { GIT } from "../../../local/src/program.js";
import { clean, clockTime, safeName } from "../../../local/src/render.js";
import { findRepo, loadRepo, realTarget } from "../../../local/src/repo.js";
import { readWho, sessionOf } from "../../../local/src/who.js";
import type { Io } from "../io.js";
import { asMember } from "../relay.js";

/** A person is waiting for their commit. */
const COMMIT_WAIT_MS = 3_000;
const PUSH_WAIT_MS = 8_000;
const SHOWN = 10;

/** With git's own variables: `git commit <path>` gives its hook another index (F70). */
const git = (io: Io, ...args: string[]): { code: number | null; out: string } => {
  const r = spawnSync(GIT, args, {
    cwd: io.cwd,
    env: io.env,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  });
  return { code: r.status, out: r.stdout ?? "" };
};
const changed = (io: Io, ...against: string[]): string[] =>
  git(io, "diff", "--cached", "--name-only", "--no-renames", "-z", ...against)
    .out.split("\0")
    .filter((f) => f !== "");

/**
 * The files this commit is about. In a merge, most staged files are just what
 * the other side has; only those that differ from both were changed here.
 */
const staged = (io: Io): string[] => {
  const files = changed(io);
  const other = git(io, "rev-parse", "--verify", "--quiet", "MERGE_HEAD");
  if (files.length === 0 || other.code !== 0) return files;
  const theirs = new Set(changed(io, other.out.trim()));
  return files.filter((f) => theirs.has(f));
};

type Blocked = Extract<EditCheck, { kind: "blocked" }>;
const holds = (s: RoomState, files: readonly string[], me: string, at: number): Blocked[] =>
  files.flatMap((f) => {
    const c = checkEdit(s, me, f, at);
    return c.kind === "blocked" ? [c] : [];
  });
/** The room as a person sees it: their own agents work for them, so nothing of theirs is in the way. */
const forMember = (s: RoomState, member: string): RoomState => ({
  ...s,
  leases: Object.fromEntries(
    Object.entries(s.leases).filter(([, l]) => own(s.agents, l.holder)?.member_id !== member),
  ),
});

export const preCommit = async (io: Io): Promise<number> => {
  const r = loadRepo(io.cwd);
  if (r.kind === "unconfigured") return VERDICT.pass;
  const unchecked = (why: string): number => {
    io.err(`crewlatch: ${why}, so this commit wasn't checked for files that others work on.`);
    return VERDICT.pass;
  };
  if (r.kind !== "ready") return unchecked("this clone isn't connected to its room");
  const files = staged(io);
  if (files.length === 0) return VERDICT.pass;

  const session = sessionOf(io.env);
  const me = session === null ? null : readWho(r.repo.commonDir, session);
  const c = await asMember(
    io,
    r.creds,
    r.repo.root,
    async (m) => {
      const s = m.state;
      if (s === null) return null;
      const room =
        me !== null && own(s.agents, me) !== undefined ? s : forMember(s, r.creds.member_id);
      const local = (t: number): string => clockTime(t - m.now() + Date.now());
      return holds(room, files, me ?? "", m.now()).map((b) => {
        const who = `${safeName(b.holder.name)} (${safeName(b.holder.member_name ?? "someone")})`;
        const what = b.lease.task === null ? "" : `, for task ${b.lease.task}`;
        return {
          name: safeName(b.holder.name),
          line: `  ${clean(b.path, 200)}: held by ${who} until ${local(b.lease.expires_at)}${what}`,
        };
      });
    },
    io.connectMs ?? COMMIT_WAIT_MS,
  );
  if (!c.ok || c.value === null) return unchecked("the relay can't be asked");
  const held = c.value;
  if (held.length === 0) return VERDICT.pass;

  const stop = r.config.guard[session === null ? "people" : "agents"] === "block";
  io.err(
    stop
      ? "crewlatch: this commit was stopped, because others are working on these files:"
      : "crewlatch: others are working on files in this commit:",
  );
  for (const h of held.slice(0, SHOWN)) io.err(h.line);
  if (held.length > SHOWN) io.err(`  and ${held.length - SHOWN} more`);
  if (stop) io.err("Leave them out with: git restore --staged <file>");
  if (session !== null) {
    io.err("If your task needs them, send the holder a message, and commit the rest meanwhile.");
  } else {
    io.err(`To tell them: crewlatch say --to ${held[0]?.name ?? "all"} "<message>"`);
    if (stop) io.err("To commit all the same: git commit --no-verify");
  }
  return stop ? VERDICT.stop : VERDICT.pass;
};

interface Ref {
  sha: string;
  /** Without refs/heads/. */
  branch: string;
  was: string;
}
const NONE = /^0+$/;
const parse = (refs: string): Ref[] =>
  refs.split("\n").flatMap((l) => {
    // From the end: what is pushed comes first, and may have spaces: HEAD^{/fix the api}.
    const [sha, ref, was] = l.trim().split(" ").slice(-3);
    if (sha === undefined || was === undefined || !ref?.startsWith("refs/heads/")) return [];
    return [{ sha, branch: ref.slice("refs/heads/".length), was }];
  });

/** `to` is what git calls the remote's location. */
export const prePush = async (io: Io, refs: string, to = ""): Promise<number> => {
  const repo = findRepo(io.cwd);
  if (repo === null) return VERDICT.pass;
  // `git push . HEAD:hack/main` only moves a branch of this very repo.
  const there = to === "" ? null : realTarget(resolve(io.cwd, to));
  if (there !== null && [repo.root, repo.gitDir, repo.commonDir].includes(there)) {
    return VERDICT.pass;
  }
  const r = loadRepo(io.cwd);
  // main may not have .crewlatch.json; it is protected all the same.
  const integration = new Set(
    [
      r.kind === "ready" || r.kind === "not_joined" ? r.config.integration_branch : null,
      guardInfo(repo.commonDir)?.integration ?? null,
    ].filter((b) => b !== null),
  );
  const closed = new Set([...integration, ...defaultBranches(repo)]);
  const person = sessionOf(io.env) === null;
  const stop = (...lines: string[]): number => {
    for (const l of lines) io.err(l);
    return VERDICT.stop;
  };
  for (const p of parse(refs)) {
    if (!closed.has(p.branch)) continue;
    const name = clean(p.branch, 100);
    if (NONE.test(p.sha)) return stop(`crewlatch: ${name} can't be deleted from here.`);
    // git itself refuses any other push that isn't a fast-forward, before it asks us (F71).
    if (!NONE.test(p.was) && git(io, "merge-base", "--is-ancestor", p.was, p.sha).code !== 0) {
      return stop(
        `crewlatch: this push would overwrite commits on ${name}. Nobody force-pushes that branch.`,
      );
    }
    const token = io.env.CREWLATCH_SLOT_TOKEN;
    if (token === undefined || token === "" || !integration.has(p.branch) || r.kind !== "ready") {
      return stop(
        integration.has(p.branch)
          ? `crewlatch: work lands on ${name} only through: crewlatch merge <task>`
          : `crewlatch: ${name} is the default branch, and agents' work doesn't go straight there.`,
        ...(person
          ? ["To push there yourself: git push --no-verify"]
          : ["A person decides what goes there. Push your own branch instead."]),
      );
    }
    const c = await asMember(
      io,
      r.creds,
      repo.root,
      (m) => m.cmd("push_check", { token, branch: p.branch, sha: p.sha }),
      io.connectMs ?? PUSH_WAIT_MS,
    );
    if (!c.ok || (!c.value.ok && (c.value.code === "offline" || c.value.code === "timeout"))) {
      return stop(`crewlatch: the relay can't be asked, so nothing was pushed to ${name}.`);
    }
    if (!c.value.ok) {
      return stop(`crewlatch: this merge no longer has the merge slot, so ${name} stays as it is.`);
    }
  }
  return VERDICT.pass;
};
