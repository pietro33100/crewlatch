// SPDX-License-Identifier: Apache-2.0
// `crewlatch merge <task>` (spec §9): lands one task on the integration branch.
// It waits for the merge slot, rebases, runs the checks, pushes, and reports.
// Claude runs it, and only steps in for a conflict or a failing check.
//
// Whatever happens, the slot isn't left with someone who has gone: each way out
// either gives it back, or says until when it is kept and for what.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { type Agent, LIMITS, MINUTE_MS, own, type RoomState, type Task } from "@crewlatch/core";
import { z } from "zod";
import type { Reply } from "../../../local/src/client/client.js";
import { isBranchName } from "../../../local/src/git.js";
import { clean, clockTime, safeName } from "../../../local/src/render.js";
import type { RepoRoot } from "../../../local/src/repo.js";
import { processAlive } from "../../../local/src/shim.js";
import { readWho, sessionOf } from "../../../local/src/who.js";
import { typed } from "../command.js";
import { Fail, type Io, Usage } from "../io.js";
import type { Member } from "../relay.js";
import { inRoom } from "../rooms.js";
import { type Check, committedChecks, type Running, runCheck } from "./commands.js";
import { MergeGit } from "./git.js";
import { lockOf, regenerate } from "./lockfile.js";

/** Exit codes, so that a script or a background task knows what to do next. */
export const EXIT = { merged: 0, failed: 1, waiting: 3, conflict: 4 } as const;

export interface MergeOptions {
  task: string | undefined;
  abort: boolean;
  /** Minutes to wait for the slot. */
  wait: number;
  /** Minutes that each check may take. */
  testLimit: number;
}

/** How often to start again because someone else pushed meanwhile. */
const ATTEMPTS = 5;
const SHOWN = 10;

/** What this checkout is in the middle of, for the next run. */
const NoteSchema = z.object({
  task: z.string(),
  /** A rebase of ours that stopped, and the files it stopped at. */
  conflict: z.object({ onto: z.string(), files: z.array(z.string()) }).optional(),
  /** A push that was tried: `onto` is what the branch was before it. */
  push: z.object({ sha: z.string(), onto: z.string() }).optional(),
});
type Note = z.output<typeof NoteSchema>;

/** Someone asked this process to end. */
class Interrupted extends Error {}
/** The slot went to someone else, or the task did. */
class Lost extends Fail {}

const list = (files: readonly string[]): string[] => [
  ...files.slice(0, SHOWN).map((f) => `  ${clean(f, 200)}`),
  ...(files.length > SHOWN ? [`  and ${files.length - SHOWN} more`] : []),
];
const plural = (n: number, what: string): string => `${n} ${what}${n === 1 ? "" : "s"}`;

export const merge = (io: Io, o: MergeOptions): Promise<number> => {
  if (o.task === undefined) throw new Usage("say which task: crewlatch merge <task>");
  const id = o.task;
  return inRoom(io, async (m, s, { repo, creds }) => {
    const t = own(s.tasks, id);
    if (t === undefined) throw new Fail("there's no task with that id in the room");
    if (t.status === "merged") {
      io.out(
        `${t.id} is already merged${t.merged_sha === null ? "" : `, as ${t.merged_sha.slice(0, 7)}`}.`,
      );
      return EXIT.merged;
    }
    const me = claimant(io, s, t, repo, creds.member_id);
    const unlock = lock(repo);
    const job = new Merge(io, m, repo, me, t.id, o);
    const release = io.onInterrupt?.(() => job.interrupt());
    try {
      return await (o.abort ? job.abort() : job.run());
    } finally {
      release?.();
      unlock();
    }
  });
};

/** The agent this merge acts for: the one that claimed the task, if it's one of ours. */
const claimant = (io: Io, s: RoomState, t: Task, repo: RepoRoot, member: string): Agent => {
  const a = t.claimant === null ? undefined : own(s.agents, t.claimant);
  if (a === undefined || !["claimed", "queued", "merging"].includes(t.status)) {
    throw new Fail(`${t.id} is ${t.status}, and only a claimed task can be merged`);
  }
  const name = safeName(a.name);
  if (a.member_id !== member) {
    const who = safeName(own(s.members, a.member_id)?.name ?? "someone else");
    throw new Fail(`${t.id} is claimed by ${name}, who works for ${who}`);
  }
  const session = sessionOf(io.env);
  const mine = session === null ? null : readWho(repo.commonDir, session);
  if (mine !== null && mine !== a.id) {
    throw new Fail(`${t.id} is claimed by ${name}, another session of yours. Merge it there`);
  }
  if (a.status === "offline") {
    throw new Fail(`the session that claimed ${t.id} (${name}) isn't open. Resume it, then merge`);
  }
  return a;
};

/** Two merges in one checkout would pull it from under each other. */
const lock = (repo: RepoRoot): (() => void) => {
  const path = join(repo.gitDir, "crewlatch-merge.lock");
  for (const last of [false, true]) {
    try {
      writeFileSync(path, String(process.pid), { flag: "wx" });
      return () => rmSync(path, { force: true });
    } catch {
      const pid = Number(read(path));
      if (last || (Number.isInteger(pid) && pid > 0 && processAlive(pid))) break;
      rmSync(path, { force: true }); // left by one that was killed
    }
  }
  throw new Fail("a merge is already running in this checkout");
};
const read = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

class Merge {
  private readonly git: MergeGit;
  private readonly notePath: string;
  private readonly logPath: string;
  private quit = false;
  /** Whether the relay said yes to our place in the queue, which the room may not show yet. */
  private entered = false;
  private running: Running | null = null;
  private keeper: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly io: Io,
    private readonly m: Member,
    repo: RepoRoot,
    private readonly me: Agent,
    private readonly id: string,
    private readonly o: MergeOptions,
  ) {
    const integration = this.state.settings.integration_branch;
    const branch = `task/${id}`;
    if (!isBranchName(integration) || !isBranchName(branch)) {
      throw new Fail("the integration branch's name isn't one Crewlatch can use");
    }
    this.git = new MergeGit(repo, integration, branch);
    this.notePath = join(repo.gitDir, "crewlatch-merge.json");
    this.logPath = join(repo.gitDir, "crewlatch-merge.log");
  }

  interrupt(): void {
    this.quit = true;
    this.running?.stop();
  }
  /** Between steps: is there still a reason to go on? */
  private checkpoint(): void {
    if (this.quit) throw new Interrupted();
  }

  // --------------------------------------------------------------- the room

  private get state(): RoomState {
    const s = this.m.state;
    if (s === null) throw new Fail("the connection to the relay was lost. Run this again");
    return s;
  }
  private get task(): Task {
    const t = own(this.state.tasks, this.id);
    if (t === undefined) throw new Lost(`${this.id} is no longer in the room`);
    return t;
  }
  /** Whether the slot is this task's now, as far as we've heard. */
  private get holds(): boolean {
    const { holder, expires_at } = this.state.slot;
    return holder === this.id && expires_at !== null && expires_at > this.m.now();
  }
  private cmd(type: string, payload: unknown): Promise<Reply> {
    return this.m.cmd(type, payload, { as: this.me.id });
  }
  private say(...lines: string[]): void {
    for (const l of lines) this.io.out(l);
  }
  private get again(): string {
    return typed(this.io, `merge ${this.id}`);
  }

  /** Queues the task if it isn't, and waits until it has the slot. False if that took too long. */
  private async slot(): Promise<boolean> {
    if (this.task.status === "claimed") {
      const r = await this.cmd("task_update", { id: this.id, action: "submit" });
      if (!r.ok && r.code === "timeout") this.entered = true; // it may have been heard
      if (!r.ok) throw new Fail(`${this.id} couldn't get in line: ${clean(r.message, 200)}`);
      this.entered = true;
    }
    const until = performance.now() + this.o.wait * MINUTE_MS;
    let told = 0;
    // The answer to a command and the events that go with it may come in either order.
    let queued = false;
    const since = performance.now();
    for (;;) {
      if (this.holds) return true;
      const { status } = this.task;
      queued ||= status === "queued" || status === "merging";
      const late = performance.now() - since > 10_000;
      if ((queued || late) && status !== "queued" && status !== "merging") {
        throw new Lost(`${this.id} is ${status} now, so it left the merge queue`);
      }
      if (this.m.stopped !== null) throw new Fail("the relay closed the connection for good");
      const place = this.state.slot.queue.indexOf(this.id) + 1;
      if (place > 0 && place !== told) {
        const { holder } = this.state.slot;
        this.say(
          `Waiting for the merge slot: number ${place} in line${holder === null ? "" : `, ${holder} is merging`}.`,
        );
        told = place;
      }
      const left = until - performance.now();
      if (left <= 0 || this.quit) {
        // It may have come this very moment; then it is given back the same way.
        await this.giveBack("other", this.quit ? "the merge was stopped" : "stopped waiting");
        this.checkpoint();
        return false;
      }
      await this.m.news(Math.min(left, 1_000));
    }
  }

  /** Renews the slot for as long as there is work going on. */
  private keep(): void {
    clearInterval(this.keeper);
    const ttl = this.state.settings.slot_ttl_min * MINUTE_MS;
    const renew = (): void => void this.cmd("slot_renew", { task_id: this.id });
    this.keeper = setInterval(renew, Math.min(ttl / 3, MINUTE_MS));
  }
  private letGo(): void {
    clearInterval(this.keeper);
    this.keeper = undefined;
  }

  /** Leaves the queue or the slot. The task is claimed again, with this note. */
  private async giveBack(reason: "conflict" | "tests" | "other", note: string): Promise<void> {
    this.letGo();
    const { status } = this.task;
    if (!this.entered && status !== "queued" && status !== "merging") return;
    this.entered = false;
    const r = await this.cmd("slot_bounce", { task_id: this.id, reason, note });
    if (!r.ok && r.code !== "conflict") {
      this.say("The relay didn't hear that this stopped. The merge slot frees itself in a while.");
    }
  }
  private async bounce(reason: "tests" | "other", note: string, ...why: string[]): Promise<number> {
    await this.giveBack(reason, note);
    this.say(...why);
    return EXIT.failed;
  }

  // --------------------------------------------------------------- the note

  private get note(): Note | null {
    try {
      const r = NoteSchema.safeParse(JSON.parse(read(this.notePath) ?? "null"));
      return r.success && r.data.task === this.id ? r.data : null;
    } catch {
      return null;
    }
  }
  private set note(n: Omit<Note, "task"> | null) {
    if (n === null) rmSync(this.notePath, { force: true });
    else writeFileSync(this.notePath, `${JSON.stringify({ task: this.id, ...n })}\n`);
  }

  // --------------------------------------------------------------- the flow

  async run(): Promise<number> {
    try {
      return await this.flow();
    } catch (e) {
      if (e instanceof Interrupted) {
        await this.giveBack("other", "the merge was stopped").catch(() => {});
        this.say(`Stopped. To start again: ${this.again}`);
        return EXIT.failed;
      }
      // Nobody else can merge while we hold the slot, so it goes back before anything is said.
      if (!(e instanceof Lost)) {
        await this.giveBack("other", "the merge failed").catch(() => {});
      }
      throw e;
    } finally {
      this.letGo();
    }
  }

  private async flow(): Promise<number> {
    const { git, id } = this;
    if (!(await git.hasOrigin())) throw new Fail("this repo has no remote called origin");
    const resuming = git.rebasing;
    if (resuming) {
      if (this.note?.conflict === undefined) {
        throw new Fail(
          "this checkout is in the middle of a rebase of its own. Finish or abort that first",
        );
      }
      const left = await this.unresolved(this.note.conflict.files);
      if (left !== null) return left;
    } else {
      const here = await git.current();
      if (here !== git.branch) {
        throw new Fail(`${git.branch} isn't checked out here. First: git switch ${git.branch}`);
      }
      await this.clean();
    }
    await this.fetch();
    if (!resuming) {
      const refused = await this.refused(git.remote);
      if (refused !== null) return refused;
      if (await this.landed()) return this.report();
      if ((await git.ahead(git.remote, "HEAD")) === 0) {
        throw new Fail(
          `${git.branch} has no commits of its own. Commit your work first, or if there was nothing to change: git commit --allow-empty`,
        );
      }
    }

    if (!(await this.slot())) {
      this.say(
        `Still in line after ${plural(this.o.wait, "minute")}, so ${id} left the queue. Nothing has changed.`,
        `Do something else and try again later: ${this.again}`,
      );
      return EXIT.waiting;
    }
    this.keep();
    this.say(`${id} has the merge slot.`);
    if (resuming && !(await git.goOn())) {
      const stopped = await this.settle(this.note?.conflict?.onto ?? git.remote);
      if (stopped !== null) return stopped;
    }
    for (let n = 1; n <= ATTEMPTS; n++) {
      const done = await this.attempt();
      if (done !== "moved") return done;
      this.say(`Someone pushed to ${git.integration} meanwhile, so this starts again from there.`);
    }
    return this.bounce(
      "other",
      "the integration branch kept moving",
      `${git.integration} moved ${ATTEMPTS} times during this. Try again later: ${this.again}`,
    );
  }

  /** Rebase, check, push, report: once. */
  private async attempt(): Promise<number | "moved"> {
    const { git, id } = this;
    await this.fetch();
    if (await this.landed()) return this.report();
    const onto = await git.commit(git.remote);
    if (onto === null) throw new Fail(`origin has no ${git.integration}`);
    const refused = await this.refused(onto);
    if (refused !== null) return refused;
    await this.clean();
    if (!(await git.contains("HEAD", onto))) {
      this.say(`Rebasing onto ${git.integration} (${onto.slice(0, 7)}).`);
      // Written first: if this process is killed, the next one knows whose rebase it is.
      this.note = { conflict: { onto, files: [] } };
      if (!(await git.rebase(onto))) {
        const stopped = await this.settle(onto);
        if (stopped !== null) return stopped;
      }
    }
    this.note = null;
    this.checkpoint();
    const sha = await git.head();
    if (sha === null || (await git.ahead(onto, sha)) === 0) {
      return this.bounce(
        "other",
        "nothing left to merge",
        `Everything in ${git.branch} is on ${git.integration} already, so there's nothing to merge.`,
        "If the task is done, say so with an empty commit (git commit --allow-empty) and merge that.",
      );
    }

    const failed = await this.check(onto);
    if (failed !== null) return failed;
    if ((await git.head()) !== sha || (await git.current()) !== git.branch) {
      return this.bounce(
        "other",
        "the checkout changed during the checks",
        `This checkout changed while the checks ran, so they say nothing about ${git.branch}.`,
        `Leave it alone until the merge is done, and run it again: ${this.again}`,
      );
    }
    this.checkpoint();

    // From here on it isn't interrupted: it either lands or it doesn't.
    const token = await this.token(sha);
    this.note = { push: { sha, onto } };
    if (await git.push(onto, sha, token)) return this.report();
    const said = git.said;
    if (!(await git.fetch())) {
      // It may have landed. Bouncing it now could have it done twice.
      this.say(
        `The push failed, and origin can't be reached to see whether ${id} landed.`,
        `Run this again when it can: ${this.again}`,
      );
      return EXIT.failed;
    }
    if (await this.landed()) return this.report();
    this.note = null;
    if ((await git.commit(git.remote)) !== onto) return "moved";
    return this.bounce(
      "other",
      "the push was refused",
      `The push to ${git.integration} was refused. git said:`,
      ...list(said.split("\n").filter((l) => l.trim() !== "")),
    );
  }

  private async token(sha: string): Promise<string> {
    for (const last of [false, true]) {
      const r = await this.cmd("slot_token", { task_id: this.id, sha });
      const token = r.ok ? (r.result as { token?: unknown } | null)?.token : null;
      if (typeof token === "string") return token;
      // Heard twice, after a lost connection: the relay says a secret only once.
      if (r.ok && !last) continue;
      if (!r.ok && (r.code === "offline" || r.code === "timeout")) break;
      throw new Lost(
        `${this.id} lost the merge slot before it could be pushed. Run it again: ${this.again}`,
      );
    }
    throw new Fail(
      `the relay can't be reached, so nothing was pushed. Run it again: ${this.again}`,
    );
  }

  private async fetch(): Promise<void> {
    if (await this.git.fetch()) return;
    throw new Fail(
      `couldn't fetch ${this.git.integration} from origin. Check that this works: git fetch origin ${this.git.integration}`,
    );
  }

  private async clean(): Promise<void> {
    const files = await this.git.uncommitted();
    if (files.length === 0) return;
    this.say(...list(files));
    throw new Fail(
      "the files above aren't committed, so the checks would test something else than what lands. Commit them, or put them away",
    );
  }

  /** Ends the merge if its commands aren't the ones that were agreed on (A10). */
  private async refused(commit: string): Promise<number | null> {
    const c = await committedChecks(this.git, commit, this.task);
    if (c.kind === "ok") return null;
    const note =
      c.why === "not committed" ? "done_when not committed" : "bad file on the integration branch";
    return this.bounce(
      "other",
      note,
      `Can't merge ${this.id}: ${c.text}.`,
      "A merge runs only commands that a person has put on that branch. Ask your user to run this in a terminal of their own:",
      `  ${typed(this.io, "tasks publish")}`,
    );
  }

  // --------------------------------------------------------------- conflicts

  /** After a rebase stopped: settles lockfiles, or hands over to the author. Null if it went through. */
  private async settle(onto: string): Promise<number | null> {
    const { git } = this;
    while (git.rebasing) {
      const files = await git.unmerged();
      const auto = files.length > 0 && files.every((f) => lockOf(f)?.auto === true);
      if (!auto || !(await this.regenerated(files))) return this.handOver(onto, files);
      this.say(`Wrote ${files.join(", ")} again from the merged package.json.`);
      if (await git.goOn()) return null;
    }
    // Not stopped, but not done either: git itself failed.
    if ((await git.current()) === git.branch && (await git.contains("HEAD", onto))) return null;
    return this.bounce(
      "other",
      "the rebase failed",
      "The rebase failed. git said:",
      ...list(git.said.split("\n").filter((l) => l.trim() !== "")),
    );
  }
  private async regenerated(files: readonly string[]): Promise<boolean> {
    for (const f of files) {
      const { root } = this.git.repo;
      if (!(await this.git.takeUpstream(f))) return false;
      if (!(await regenerate(root, f, this.io.platform))) return false;
      if (!(await this.git.add(f))) return false;
    }
    return true;
  }

  private async handOver(onto: string, files: readonly string[]): Promise<number> {
    this.note = { conflict: { onto, files: [...files] } };
    this.checkpoint();
    this.letGo();
    await this.cmd("slot_renew", { task_id: this.id });
    this.say(`${this.id} conflicts with what is on ${this.git.integration} now:`);
    for (const f of files.slice(0, SHOWN)) {
      const by = await this.changers(f, onto);
      this.say(
        `  ${clean(f, 200)}${by.length === 0 ? "" : ` (also changed by ${by.map((b) => b.text).join(", ")})`}`,
      );
      const l = lockOf(f);
      // Once only lockfiles are left, those we can write ourselves have already failed.
      if (l?.auto === true && !files.every((x) => lockOf(x)?.auto === true)) {
        this.say("    Leave this one alone: it is written again once the others are resolved.");
      } else if (l !== null) {
        this.say(
          `    Don't edit it by hand. In its folder: git checkout --ours ${posix.basename(f)} && ${l.command}`,
        );
      }
    }
    if (files.length > SHOWN) this.say(`  and ${files.length - SHOWN} more: git status`);
    this.say(
      `The rebase is waiting there, and the merge slot is yours until ${this.until()}.`,
      "Resolve them, git add them, don't commit, and run this again:",
      `  ${this.again}`,
      "If they can't be resolved, this undoes the rebase and tells the others:",
      `  ${this.again} --abort`,
    );
    return EXIT.conflict;
  }
  private until(): string {
    const { holder, expires_at } = this.state.slot;
    if (holder !== this.id || expires_at === null) return "it is needed elsewhere";
    return clockTime(expires_at - this.m.now() + Date.now());
  }

  /** Whose merged tasks changed this file since our branch left the integration branch. */
  private async changers(
    file: string,
    onto: string,
  ): Promise<Array<{ task: string; agent: Agent | null; text: string }>> {
    const { git } = this;
    const from = git.before ?? "HEAD";
    const commits = await git.changedBy(file, from, onto);
    const merged = Object.values(this.state.tasks).filter((t) => t.merged_sha !== null);
    const found = new Map<string, { task: string; agent: Agent | null; text: string }>();
    for (const c of commits.slice(0, 20)) {
      // A task lands as a row of commits, and the room knows only the last one.
      let owner: Task | null = null;
      let distance = Number.POSITIVE_INFINITY;
      for (const t of merged) {
        const sha = t.merged_sha as string;
        if (!(await git.contains(sha, c))) continue;
        const d = await git.ahead(c, sha);
        if (d < distance) [owner, distance] = [t, d];
      }
      if (owner === null || found.has(owner.id)) continue;
      const agent =
        owner.claimant === null ? null : (own(this.state.agents, owner.claimant) ?? null);
      const by = agent === null ? "" : `, ${safeName(agent.name)}`;
      found.set(owner.id, { task: owner.id, agent, text: `${owner.id}${by}` });
    }
    return [...found.values()];
  }

  /** What the author still has to do before the rebase can go on. Null if nothing. */
  private async unresolved(files: readonly string[]): Promise<number | null> {
    const { git } = this;
    const say = (what: string, which: readonly string[]): number => {
      this.say(what, ...list(which), `Then run this again: ${this.again}`);
      return EXIT.conflict;
    };
    const unmerged = (await git.unmerged()).filter((f) => lockOf(f)?.auto !== true);
    if (unmerged.length > 0) return say("These still have to be resolved and added:", unmerged);
    const unstaged = (await git.unstaged()).filter((f) => lockOf(f)?.auto !== true);
    if (unstaged.length > 0) return say("These changed but weren't added (git add):", unstaged);
    const marked = await git.marked(files);
    if (marked.length > 0) return say("These still have conflict markers in them:", marked);
    return null;
  }

  async abort(): Promise<number> {
    const { git, id } = this;
    const note = this.note?.conflict;
    if (git.rebasing) {
      if (note === undefined) {
        throw new Fail("the rebase in this checkout isn't one of Crewlatch's, so it stays");
      }
      const files = [...note.files];
      const owners = new Map<string, { task: string; agent: Agent; files: string[] }>();
      for (const f of files.slice(0, SHOWN)) {
        for (const { task, agent } of await this.changers(f, note.onto)) {
          if (agent === null || agent.id === this.me.id) continue;
          const o = owners.get(task) ?? { task, agent, files: [] };
          o.files.push(f);
          owners.set(task, o);
        }
      }
      if (!(await git.abort())) throw new Fail("git couldn't abort the rebase. See: git status");
      this.note = null;
      const where = files.length === 0 ? "" : ` in ${files.join(", ")}`;
      await this.giveBack("conflict", clean(`rebase conflict${where}`, LIMITS.notes));
      this.say(`The rebase is undone: ${git.branch} is as it was. ${id} is still claimed.`);
      for (const o of [...owners.values()].slice(0, 3)) await this.tell(o);
      return EXIT.merged;
    }
    this.note = null;
    if (this.task.status === "claimed") {
      this.say(`${id} isn't being merged, so there's nothing to abort.`);
      return EXIT.merged;
    }
    await this.giveBack("other", "the merge was stopped");
    this.say(`${id} left the merge queue. It is still claimed.`);
    return EXIT.merged;
  }
  /** Tells the author of the other change, who knows what it was for. */
  private async tell(o: { task: string; agent: Agent; files: string[] }): Promise<void> {
    const r = await this.cmd("send", {
      to: `agent:${o.agent.name}`,
      type: "heads_up",
      text: clean(
        `${this.id} can't be merged: it conflicts with your ${o.task} in ${o.files.join(", ")}, and I couldn't resolve that. What did your change need there?`,
        LIMITS.text,
      ),
      refs: { tasks: [this.id, o.task], paths: o.files.slice(0, LIMITS.refs), contracts: [] },
      priority: "normal",
    });
    const name = safeName(o.agent.name);
    this.say(
      r.ok
        ? `Told ${name}, whose ${o.task} it conflicts with.`
        : `Couldn't tell ${name}: ${clean(r.message, 200)}`,
    );
  }

  // --------------------------------------------------------- checks and report

  private async check(commit: string): Promise<number | null> {
    const c = await committedChecks(this.git, commit, this.task);
    if (c.kind !== "ok") return this.refused(commit);
    rmSync(this.logPath, { force: true });
    for (const k of c.checks) {
      const failed = await this.checkOne(k);
      if (failed !== null) return failed;
      this.checkpoint();
    }
    return null;
  }
  private async checkOne(k: Check): Promise<number | null> {
    this.say(`Running ${k.name}: ${clean(k.command, 200)}`);
    const started = performance.now();
    this.running = runCheck(k.command, {
      cwd: this.git.repo.root,
      platform: this.io.platform,
      env: this.io.env,
      ms: this.o.testLimit * MINUTE_MS,
      log: this.logPath,
    });
    if (this.quit) this.running.stop();
    const r = await this.running.done;
    this.running = null;
    if (r.kind === "passed") {
      this.say(`  passed in ${Math.max(1, Math.round((performance.now() - started) / 1_000))} s`);
      return null;
    }
    if (r.kind === "stopped") throw new Interrupted();
    const how =
      r.kind === "timeout"
        ? `took more than ${plural(this.o.testLimit, "minute")}`
        : r.code === null
          ? "couldn't be run"
          : `failed with exit code ${r.code}`;
    const said = r.tail.trimEnd();
    const tail = said === "" ? [] : said.split("\n").slice(-40);
    return this.bounce(
      "tests",
      `${k.name} ${how}`,
      ...tail.map((l) => `  | ${l}`),
      `${k.name} ${how}, on top of ${this.git.integration} as it is now. Nothing was pushed.`,
      `All of its output is in ${this.logPath}`,
      `Fix it on ${this.git.branch}, commit, and run this again: ${this.again}`,
    );
  }

  /** Whether the last push landed after all: tried by us, or by a run that didn't live to tell. */
  private async landed(): Promise<boolean> {
    const push = this.note?.push;
    return push !== undefined && (await this.git.contains(this.git.remote, push.sha));
  }

  /** It's on the branch. The room has to hear of it, even if the slot has run out meanwhile. */
  private async report(): Promise<number> {
    const { git, id } = this;
    const push = this.note?.push;
    if (push === undefined) throw new Fail("lost track of what was pushed");
    if (!this.holds && !(await this.slot())) {
      this.say(
        `${id} is on ${git.integration}, but the room couldn't be told yet. Run this again: ${this.again}`,
      );
      return EXIT.waiting;
    }
    const files = await git.files(push.onto, push.sha);
    const r = await this.cmd("slot_report_merged", {
      task_id: id,
      sha: push.sha,
      files: files.slice(0, LIMITS.mergedFiles),
    });
    this.letGo();
    if (!r.ok) {
      this.say(
        `${id} is on ${git.integration}, but the room doesn't know yet. Run this again: ${this.again}`,
      );
      return EXIT.failed;
    }
    this.note = null;
    this.say(
      `Merged ${id} into ${git.integration} as ${push.sha.slice(0, 7)} (${plural(files.length, "file")}).`,
    );
    const more = await git.ahead(push.sha, git.branch);
    if (more > 0)
      this.say(`${plural(more, "commit")} made on ${git.branch} since then didn't land.`);
    const ready = (r.result as { ready?: unknown } | null)?.ready;
    if (Array.isArray(ready) && ready.length > 0) {
      this.say(`Now ready to claim: ${clean(ready.join(", "), 300)}.`);
    }
    return EXIT.merged;
  }
}
