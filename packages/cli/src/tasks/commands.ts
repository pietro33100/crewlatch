// SPDX-License-Identifier: Apache-2.0
// The board, tasks.yaml in and out of the room, cancelling, and pausing.
import { homedir } from "node:os";
import { type CrewlatchJson, own, type RoomState } from "@crewlatch/core";
import { z } from "zod";
import { board, taskId } from "../../../local/src/board.js";
import type { Reply } from "../../../local/src/client/client.js";
import { PEER_LABEL } from "../../../local/src/peer.js";
import { ACTIVE, clean, safeName } from "../../../local/src/render.js";
import { loadRepo, type RepoRoot } from "../../../local/src/repo.js";
import { makeScrubber } from "../../../local/src/scrub.js";
import { fileAt, git } from "../files.js";
import { Fail, type Io, Usage } from "../io.js";
import { asMember } from "../relay.js";
import { DISCONNECTED, inRoom, NOT_READY } from "../rooms.js";
import { type Changes, check, type Report } from "./check.js";
import {
  type Problem,
  parseTasks,
  readTasks,
  renderTasks,
  TASKS_FILE,
  type TasksFile,
  writeTasks,
} from "./file.js";

const IMPORT = "crewlatch tasks import --approve";
const plural = (n: number, what: string): string => `${n} ${what}${n === 1 ? "" : "s"}`;
const names = (ids: readonly string[]): string => {
  const shown = ids.slice(0, 20).map(taskId).join(", ");
  return ids.length > 20 ? `${shown}, +${ids.length - 20} more` : shown;
};
const accepted = (r: Reply): unknown => {
  if (!r.ok) throw new Fail(`the relay refused: ${clean(r.message, 200)}`);
  return r.result;
};

// ---------------------------------------------------------------- the board

export const showTasks = (io: Io): Promise<void> =>
  inRoom(io, async (_, s) => {
    const all = Object.values(s.tasks);
    const pause = s.paused ? " The room is paused: no new claims." : "";
    if (all.length === 0) {
      io.out(`No tasks yet.${pause} Write ${TASKS_FILE}, or have Claude draft it with`);
      io.out(`/crewlatch:plan <goals>. Then an admin runs: ${IMPORT}`);
      return;
    }
    const count = (...of: string[]): number => all.filter((t) => of.includes(t.status)).length;
    io.out(
      `${plural(all.length - count("cancelled"), "task")}: ${count("merged")} merged, ${count(...ACTIVE)} in progress, ${count("ready")} ready.${pause}`,
    );
    // Claude's Bash tool isn't a terminal, and these lines hold teammates' words.
    if (!io.interactive) io.out(PEER_LABEL);
    for (const l of board(s, { me: null, now: s.clock, recent: [] })) io.out(l);
  });

// ------------------------------------------------------------- the file

interface Here {
  repo: RepoRoot;
  config: CrewlatchJson;
}
/** The repo, joined or not: a plan can be checked before anyone has a login. */
const here = (io: Io): Here => {
  const r = loadRepo(io.cwd);
  if (r.kind === "unconfigured" || r.kind === "invalid_config") throw new Fail(NOT_READY[r.kind]);
  return r;
};

/** done_when by task, as committed at `ref`. Null if there is no such file there. */
const committedAt = (repo: RepoRoot, ref: string): Map<string, string> | null => {
  const text = fileAt(repo.root, ref, TASKS_FILE);
  if (text === null) return null;
  return new Map(parseTasks(text).tasks.map((t) => [t.spec.id, t.spec.done_when]));
};
interface Landed {
  /** Where merges will read done_when: origin's branch, or the local one if there's no origin. */
  shared: Map<string, string> | null;
  local: Map<string, string> | null;
  hasOrigin: boolean;
}
const landed = ({ repo, config }: Here): Landed => {
  const branch = config.integration_branch;
  const hasOrigin = git(repo.root, "remote", "get-url", "origin") !== null;
  const local = committedAt(repo, `refs/heads/${branch}`);
  const shared = hasOrigin ? committedAt(repo, `refs/remotes/origin/${branch}`) : local;
  return { shared, local, hasOrigin };
};

const readPlan = (h: Here): TasksFile => {
  const file = readTasks(h.repo.root);
  if (file !== null) return file;
  const { shared, local } = landed(h);
  const branch = h.config.integration_branch;
  throw new Fail(
    (shared ?? local) !== null
      ? `there's no ${TASKS_FILE} in this checkout, but ${branch} has one. Switch to that branch`
      : `there's no ${TASKS_FILE} in this repo. Write one, or have Claude draft it with /crewlatch:plan <goals>`,
  );
};

const where = (p: Problem): string =>
  `${TASKS_FILE}${p.line === null ? "" : `:${p.line}`}: ${p.text}`;

const examine = (h: Here, file: TasksFile, room: RoomState | null, approve: boolean): Report => {
  // The client's own scrubber sees one big import, and couldn't say which task it is.
  const leaks = makeScrubber({ home: homedir(), root: h.repo.root, token: "" });
  const r = check({
    tasks: file.tasks,
    room,
    settings: room?.settings ?? h.config,
    committed: landed(h).shared ?? new Map(),
    leaks,
    approve,
    now: room?.clock ?? 0,
  });
  return { ...r, warnings: [...file.warnings, ...r.warnings] };
};

/** What is wrong, on stderr. Throws if there is anything. */
const stopOn = (io: Io, r: Pick<Report, "problems">, what: string): void => {
  if (r.problems.length === 0) return;
  for (const p of r.problems) io.err(where(p));
  throw new Fail(what);
};

/** The findings that don't stop an import, and how to get done_when committed (A10). */
const advise = (io: Io, h: Here, r: Report): void => {
  if (r.warnings.length > 0) {
    io.out("Worth a look:");
    for (const w of r.warnings) io.out(`  ${where(w)}`);
  }
  if (r.unlanded.length === 0) return;
  io.out(
    `These can't be merged until this ${TASKS_FILE} is on ${h.config.integration_branch}: ${names(r.unlanded)}.`,
  );
  const { aside, steps } = landing(h, r.unlanded);
  io.out(`A person has to put it there, because agents can't push to it${aside ? "." : ":"}`);
  if (aside) {
    io.out("Switching branches would fail, or lose your version of the file.");
    io.out(`First move your ${TASKS_FILE} out of the repo, and then:`);
  }
  // One chain, so that a step that fails can't lead to a commit on the wrong branch.
  io.out(steps.map((s) => `  ${s}`).join(" &&\n"));
  if (aside) {
    io.out("Put your version back, and add to it what you still need from the one there.");
    io.out("Then run this again: crewlatch tasks check");
  }
};

/** How the file gets onto the integration branch from here. `aside`: it's in the way of that. */
const landing = (h: Here, ids: readonly string[]): { aside: boolean; steps: string[] } => {
  const branch = h.config.integration_branch;
  const { root } = h.repo;
  const id = (what: string): string | null => git(root, "rev-parse", "--verify", "--quiet", what);
  const [ours, theirs] = [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`];
  const { local, hasOrigin } = landed(h);
  const onOrigin = hasOrigin && id(theirs) !== null;
  const exists = id(ours) !== null || onOrigin;
  const go = `git switch ${exists ? "" : "-c "}${branch}`;
  const on = git(root, "symbolic-ref", "--short", "--quiet", "HEAD") === branch;
  if (!on) {
    // Git takes the file along only if both branches have the same version of it, or neither has any.
    const here = id(`HEAD:${TASKS_FILE}`);
    const there = [ours, ...(onOrigin ? [theirs] : [])].filter((b) => id(b) !== null);
    if (there.some((b) => id(`${b}:${TASKS_FILE}`) !== here)) {
      const update = `git pull --ff-only origin ${branch}`;
      return { aside: true, steps: onOrigin ? [go, update] : [go] };
    }
  }
  const plan = new Map(readTasks(root)?.tasks.map((t) => [t.spec.id, t.spec.done_when]));
  const committed = hasOrigin && ids.every((t) => local?.get(t) === plan.get(t));
  return {
    aside: false,
    steps: [
      ...(on ? [] : [go]),
      // Only this file, whatever else is staged.
      ...(committed
        ? []
        : [`git add ${TASKS_FILE}`, `git commit -m "Update ${TASKS_FILE}" ${TASKS_FILE}`]),
      ...(onOrigin ? [`git pull --rebase --autostash origin ${branch}`] : []),
      ...(hasOrigin ? [`git push origin ${branch}`] : []),
    ],
  };
};

const summary = (c: Changes): string => {
  const part = (ids: readonly string[], what: string): string[] =>
    ids.length === 0 ? [] : [`${ids.length} ${what} (${names(ids)})`];
  return [
    ...part(c.added, "new"),
    ...part(c.updated, "changed"),
    ...part(c.approved, "approved"),
  ].join(", ");
};

export const checkTasks = async (io: Io): Promise<void> => {
  const h = here(io);
  const file = readPlan(h);
  stopOn(io, file, "fix that first");
  // The room is a bonus: a plan can be written before joining, and offline.
  const repo = loadRepo(io.cwd);
  const seen =
    repo.kind === "ready"
      ? await asMember(io, repo.creds, h.repo.root, async (m) => m.state)
      : null;
  const room = seen?.ok === true ? seen.value : null;
  const r = examine(h, file, room, false);
  stopOn(io, r, "the room wouldn't take it like this");
  io.out(`${TASKS_FILE} is valid: ${plural(file.tasks.length, "task")}.`);
  if (room === null || r.changes === null) {
    const why =
      repo.kind === "ready"
        ? (DISCONNECTED[seen?.ok === false ? seen.why : ""] ?? "the relay closed the connection")
        : NOT_READY[repo.kind];
    io.out(`Not compared with the room: ${why}.`);
  } else {
    const what = summary(r.changes);
    const waiting = file.tasks.filter(
      (t) => own(room.tasks, t.spec.id)?.status === "proposed",
    ).length;
    io.out(
      what === ""
        ? `The room already has these tasks.${waiting === 0 ? "" : ` ${waiting} of them ${waiting === 1 ? "is" : "are"} only proposed.`}`
        : `An import would bring: ${what}.`,
    );
    if (what !== "" || waiting > 0) {
      const me = repo.kind === "ready" ? own(room.members, repo.creds.member_id) : undefined;
      io.out(
        `${me?.role === "admin" ? "To import and approve" : "An admin can import and approve it"}: ${IMPORT}`,
      );
    }
  }
  advise(io, h, r);
};

const Imported = z.object({
  added: z.array(z.string()),
  updated: z.array(z.string()),
  approved: z.array(z.string()),
  ready: z.array(z.string()),
});

export const importTasks = async (io: Io, o: { approve: boolean }): Promise<void> => {
  const h = here(io);
  const file = readPlan(h);
  stopOn(io, file, "nothing was imported; fix that first");
  await inRoom(io, async (m, room) => {
    const r = examine(h, file, room, o.approve);
    stopOn(io, r, "nothing was imported; fix that first");
    const tasks = file.tasks.map((t) => t.spec);
    const reply = await m.cmd("task_import", { tasks, approve: o.approve });
    if (!reply.ok && reply.code === "conflict" && r.changes !== null && summary(r.changes) === "") {
      io.out("Nothing to import: the room already has these tasks.");
    } else {
      const done = Imported.safeParse(accepted(reply));
      if (!done.success) throw new Fail("the relay gave an answer that isn't Crewlatch's");
      const ready =
        done.data.ready.length === 0 ? "" : ` Ready to claim: ${names(done.data.ready)}.`;
      io.out(`Imported: ${summary(done.data)}.${ready}`);
    }
    const proposed = tasks.filter((t) => {
      const cur = own(room.tasks, t.id);
      return cur === undefined || cur.status === "proposed";
    });
    if (!o.approve && proposed.length > 0) {
      io.out("Nobody can claim proposed tasks. To approve them:");
      io.out(`  ${IMPORT}`);
    }
    advise(io, h, r);
  });
};

export const exportTasks = (io: Io, o: { force: boolean }): Promise<void> =>
  inRoom(io, async (_, s, { repo }) => {
    const all = Object.values(s.tasks);
    const kept = all.filter((t) => t.status !== "cancelled");
    if (kept.length === 0) throw new Fail("the room has no tasks to write");
    const text = renderTasks(kept);
    const mine = readTasks(repo.root);
    // The same tasks, in whatever order and with whatever comments.
    const canon = (f: TasksFile): string =>
      JSON.stringify(f.tasks.map((t) => JSON.stringify(t.spec)).sort());
    if (mine !== null && canon(mine) === canon(parseTasks(text))) {
      io.out(`${TASKS_FILE} already has the room's ${plural(kept.length, "task")}.`);
      return;
    }
    if (mine !== null && !o.force) {
      throw new Fail(`the ${TASKS_FILE} here is different. To replace it, add --force`);
    }
    writeTasks(repo.root, text);
    const left = all.length - kept.length;
    io.out(
      `Wrote ${plural(kept.length, "task")} to ${TASKS_FILE}.${left === 0 ? "" : ` Left out: ${left} cancelled.`}`,
    );
  });

// ------------------------------------------------- cancel, pause and resume

export const cancelTask = (io: Io, id: string | undefined): Promise<void> => {
  if (id === undefined) throw new Usage("say which task: crewlatch tasks cancel <id>");
  return inRoom(io, async (m, s) => {
    const t = own(s.tasks, id);
    if (t === undefined) throw new Fail("there's no task with that id in the room");
    accepted(await m.cmd("task_cancel", { id }));
    const worker =
      t.claimant !== null && ACTIVE.has(t.status) ? own(s.agents, t.claimant) : undefined;
    const told =
      worker === undefined ? "" : ` ${safeName(worker.name)} was working on it, and has been told.`;
    io.out(`Cancelled ${taskId(id)}.${told}`);
    const stuck = Object.values(s.tasks).filter(
      (o) => o.depends_on.includes(id) && (o.status === "todo" || o.status === "proposed"),
    );
    if (stuck.length === 0) return;
    const one = stuck.length === 1;
    io.out(
      `${names(stuck.map((o) => o.id))} ${one ? "waits for it, so it" : "wait for it, so they"} can't start. Change depends_on in ${TASKS_FILE} and import that.`,
    );
  });
};

export const setPaused = (io: Io, paused: boolean): Promise<void> =>
  inRoom(io, async (m, s) => {
    if (s.paused === paused) {
      io.out(paused ? "The room is already paused." : "The room isn't paused.");
      return;
    }
    accepted(await m.cmd(paused ? "room_pause" : "room_resume", {}));
    io.out(
      paused
        ? "Paused: nobody can claim a task until you resume. Work in hand goes on."
        : "Resumed: tasks can be claimed again.",
    );
  });
