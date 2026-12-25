// SPDX-License-Identifier: Apache-2.0
// Landing work on a bench: a bare origin, people with their own clones, each
// with an agent in the room, and a record of every git command that was run.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RoomState } from "@crewlatch/core";
import type { EngineSocket } from "../../../local/test/support/engine-relay.js";
import { run } from "../../src/cli.js";
import type { Io } from "../../src/io.js";
import { type MergeOptions, merge } from "../../src/merge/merge.js";
import { Bench, git } from "./bench.js";

export const INTEGRATION = "hack/main";

export interface Person {
  repo: string;
  agent: { id: string; name: string };
  ok(type: string, payload: unknown): Promise<unknown>;
  /** The agent's connection ends, as when its session is closed. */
  leave(): Promise<void>;
}
export interface Result {
  code: number;
  out: string;
}
export interface TaskEntry {
  id: string;
  done_when?: string;
  touches?: string[];
  depends_on?: string[];
  contracts_out?: string[];
}

const plan = (tasks: readonly TaskEntry[]): string =>
  tasks
    .map((t) =>
      [
        `- id: ${t.id}`,
        `  title: Task ${t.id}`,
        "  goal: It works",
        `  done_when: ${JSON.stringify(t.done_when ?? "true")}`,
        `  touches: ${JSON.stringify(t.touches ?? [])}`,
        `  depends_on: ${JSON.stringify(t.depends_on ?? [])}`,
        `  contracts_out: ${JSON.stringify(t.contracts_out ?? [])}`,
        "",
      ].join("\n"),
    )
    .join("");

export class Landing extends Bench {
  readonly origin = join(this.dir, "origin.git");
  readonly trace = join(this.dir, "git-trace");
  ada!: Person;
  private interrupts = new Set<() => void>();

  /** A room whose plan is approved, committed and pushed. Ada has joined with one agent. */
  static async start(
    tasks: readonly TaskEntry[],
    o: { test_cmd?: string; files?: Record<string, string>; settings?: string[] } = {},
  ): Promise<Landing> {
    const l = new Landing();
    // Git writes each command there by itself, on every platform.
    process.env.GIT_TRACE = l.trace;
    git(l.dir, "init", "-q", "--bare", "-b", "main", l.origin);
    git(l.origin, "config", "core.logAllRefUpdates", "always");
    l.identify(l.repo);
    git(l.repo, "remote", "add", "origin", l.origin);
    await l.create("--branch", INTEGRATION, ...(o.settings ?? []));
    if ((l.git("symbolic-ref", "--short", "HEAD") as string) !== INTEGRATION) {
      l.git("switch", "-q", INTEGRATION);
    }
    const config = join(l.repo, ".crewlatch.json");
    if (o.test_cmd !== undefined) {
      const c = JSON.parse(readFileSync(config, "utf8")) as Record<string, unknown>;
      writeFileSync(config, JSON.stringify({ ...c, test_cmd: o.test_cmd }));
    }
    l.write(l.repo, { "tasks.yaml": plan(tasks), ...o.files });
    l.commit(l.repo, "the plan");
    l.git("push", "-q", "origin", "main", INTEGRATION);
    if (tasks.length > 0 && (await l.run(["tasks", "import", "--approve"])) !== 0) {
      throw new Error(l.out);
    }
    l.ada = await l.person(l.repo);
    return l;
  }

  git(...args: string[]): string {
    return git(this.repo, ...args);
  }
  private identify(repo: string): void {
    git(repo, "config", "user.name", "t");
    git(repo, "config", "user.email", "t@example.invalid");
    git(repo, "config", "core.autocrlf", "false");
    git(repo, "config", "commit.gpgSign", "false");
  }
  write(repo: string, files: Record<string, string>): void {
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, f)), { recursive: true });
      writeFileSync(join(repo, f), text);
    }
  }
  commit(repo: string, message: string): string {
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", message);
    return git(repo, "rev-parse", "HEAD");
  }

  private async person(repo: string): Promise<Person> {
    const { relay } = this.hub;
    const { conn, welcome } = await relay.connect(this.credentials(repo).token ?? "");
    const { id, name } = welcome.agent as { id: string; name: string };
    return {
      repo,
      agent: { id, name },
      ok: async (type, payload) => {
        const r = await relay.ok(conn, type, payload);
        this.hub.enqueue(async () => {}); // so that everyone hears of it
        return r;
      },
      leave: async () => {
        conn.closed = { code: 1000, reason: "" };
        await relay.engine.onClose(conn, 1000);
      },
    };
  }
  /** Another person, with a clone and an agent. */
  async join(name: string): Promise<Person> {
    await this.run(["invite"]);
    const code = this.invite;
    git(this.dir, "clone", "-q", "-c", "core.autocrlf=false", "-b", INTEGRATION, this.origin, name);
    const repo = join(this.dir, name);
    this.identify(repo);
    if ((await this.run(["join", code, "--name", name], repo)) !== 0) throw new Error(this.out);
    return this.person(repo);
  }
  /** A second session of the same person, in the same checkout. */
  another(p: Person): Promise<Person> {
    return this.person(p.repo);
  }

  /** Claims a task and commits work on its branch, from the integration branch as `p` has it. */
  async work(p: Person, id: string, files: Record<string, string>): Promise<string> {
    await p.ok("claim_task", { id });
    git(p.repo, "switch", "-q", "-c", `task/${id}`, `origin/${INTEGRATION}`);
    this.write(p.repo, files);
    return this.commit(p.repo, `work on ${id}`);
  }

  merging(p: Person, id: string, o: Partial<MergeOptions> = {}, more: Partial<Io> = {}) {
    const r: Result = { code: -1, out: "" };
    const line = (l: string): void => {
      r.out += `${l}\n`;
    };
    const io: Io = {
      ...this.io(p.repo),
      out: line,
      err: line,
      onInterrupt: (f) => {
        this.interrupts.add(f);
        return () => this.interrupts.delete(f);
      },
      ...more,
    };
    const flags = o.abort === true ? ["--abort"] : [];
    const only = o.wait === undefined && o.testLimit === undefined;
    const code = only
      ? run(["merge", id, ...flags], io)
      : merge(io, { task: id, abort: false, wait: 5, testLimit: 15, ...o });
    return { r, done: code.then((c) => Object.assign(r, { code: c })) };
  }
  merge(...a: Parameters<Landing["merging"]>): Promise<Result> {
    return this.merging(...a).done;
  }
  interrupt(): void {
    for (const f of this.interrupts) f();
  }
  /** Time passes at the relay, and its alarm goes off. */
  async pass(minutes: number): Promise<void> {
    const { host, clock } = this.hub.relay;
    clock.advance(minutes * 60_000);
    for (const c of host.conns()) host.pings.set(c.id, clock.t); // everyone is still there
    this.hub.enqueue(() => this.hub.relay.engine.onAlarm());
    await this.hub.settle();
  }
  /** Sockets that lose the connection just before a command of this type goes out. */
  cutting(type: string): NonNullable<Io["open"]> {
    return (url) => {
      const s = this.hub.open(url) as EngineSocket;
      const send = s.send.bind(s);
      s.send = (text) => {
        if (text.includes(`"${type}"`)) {
          this.hub.down = true;
          s.cut();
        } else send(text);
      };
      return s;
    };
  }

  get state(): RoomState {
    return this.hub.relay.engine.state;
  }
  task(id: string) {
    const t = this.state.tasks[id];
    if (t === undefined) throw new Error(`no task ${id}`);
    return t;
  }
  /** What is on origin's integration branch: the subjects, oldest first. */
  get landed(): string[] {
    return git(this.origin, "log", "--reverse", "--format=%s", `main..${INTEGRATION}`).split("\n");
  }
  get tip(): string {
    return git(this.origin, "rev-parse", INTEGRATION);
  }
  show(path: string): string {
    return git(this.origin, "show", `${INTEGRATION}:${path}`);
  }
  /** Every push by a merge named one commit and one branch, and nothing was ever overwritten. */
  problems(): string[] {
    const bad: string[] = [];
    const trace = existsSync(this.trace) ? readFileSync(this.trace, "utf8") : "";
    const pushes = trace.split("\n").filter((l) => /\bbuilt-in: git\b.* push /.test(l));
    for (const p of pushes.filter((l) => l.includes("--porcelain"))) {
      const refspec = p.trim().split(" ").at(-1) ?? "";
      if (!/^[0-9a-f]{40}:refs\/heads\/hack\/main$/.test(refspec)) bad.push(p);
    }
    for (const p of pushes)
      if (/ (-f|--force\S*|--mirror|--delete|-d|\+\S+)( |$)/.test(p)) bad.push(p);
    const log = readFileSync(join(this.origin, "logs", "refs", "heads", INTEGRATION), "utf8");
    for (const l of log.trim().split("\n")) {
      const [from = "", to = ""] = l.split(" ");
      if (/^0+$/.test(from)) continue;
      try {
        git(this.origin, "merge-base", "--is-ancestor", from, to);
      } catch {
        bad.push(`not a fast-forward: ${from} to ${to}`);
      }
    }
    return bad;
  }
  /** How many pushes merges made. */
  get pushes(): number {
    return readFileSync(this.trace, "utf8")
      .split("\n")
      .filter((l) => /built-in: git push --porcelain/.test(l)).length;
  }
  override remove(): void {
    delete process.env.GIT_TRACE;
    super.remove();
  }
}
