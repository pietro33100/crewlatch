// SPDX-License-Identifier: Apache-2.0
// A whole room on this machine: a real git repo joined to a real relay engine,
// and as many Claude Code "processes" (LocalAgent + Hooks) as a test needs.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalAgent, type OpenLink } from "../../src/agent.js";
import { DataDir } from "../../src/data.js";
import { Hooks } from "../../src/hooks.js";
import { directLink } from "../../src/link.js";
import { Metrics } from "../../src/metrics.js";
import type { HookOutput } from "../../src/output.js";
import { type Credentials, findRepo, writeCredentials } from "../../src/repo.js";
import { EngineRelay } from "./engine-relay.js";
import type { TestRelay } from "./relay-imports.js";

export const git = (cwd: string, ...args: string[]): void => {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd,
    stdio: "ignore",
  });
};

export interface Proc {
  agent: LocalAgent;
  hooks: Hooks;
  pid: number;
  /** Calls the hook as Claude Code would, with this process's current session. */
  hook(event: string, input?: Record<string, string>): Promise<HookOutput>;
  edit(path: string): Promise<HookOutput>;
  session: string;
  onReady: number;
}

export const reasonOf = (o: HookOutput): string | null => {
  const h = o.hookSpecificOutput;
  return h !== undefined && "permissionDecision" in h ? h.permissionDecisionReason : null;
};
export const contextOf = (o: HookOutput): string | null => {
  const h = o.hookSpecificOutput;
  return h !== undefined && "additionalContext" in h ? h.additionalContext : null;
};

export class World {
  readonly hub = new EngineRelay();
  readonly dir = realpathSync.native(mkdtempSync(join(tmpdir(), "crewlatch-world-")));
  readonly root = join(this.dir, "app");
  readonly data = new DataDir(join(this.dir, "data"));
  room!: Awaited<ReturnType<TestRelay["createRoom"]>>;
  private readonly procs: Proc[] = [];
  private pids = 1_000;
  private skew = 0;
  private stuck: Array<() => void> = [];
  private readonly now = (): number => Date.now() + this.skew;

  /** Time passes, here and at the relay, whose clock otherwise stands still. */
  advance(ms: number): void {
    this.skew += ms;
    this.hub.relay.clock.t += ms;
  }

  static async create(
    settings: Record<string, unknown> = {},
    opts: { joined?: boolean } = {},
  ): Promise<World> {
    const w = new World();
    w.room = await w.hub.relay.createRoom(settings);
    mkdirSync(join(w.root, "src"), { recursive: true });
    git(w.root, "init", "-q", "-b", "main");
    git(w.root, "commit", "-q", "--allow-empty", "-m", "first");
    if (opts.joined !== false) w.join();
    return w;
  }

  /** What `room create` and `join` leave behind. */
  join(root = this.root, who: { member_id: string; token: string } = this.room): void {
    writeFileSync(
      join(root, ".crewlatch.json"),
      JSON.stringify({ relay: "ws://127.0.0.1:1", room: this.room.room_id }),
    );
    const creds: Credentials = {
      relay_url: "ws://127.0.0.1:1",
      room: this.room.room_id,
      member_id: who.member_id,
      token: who.token,
      machine_label: "machine-1a2b",
    };
    writeCredentials(findRepo(root)?.commonDir ?? "", creds);
  }

  /** A teammate's own clone, joined to the room as them; use it as a process's `cwd`. */
  async clone(name: string): Promise<string> {
    const root = join(this.dir, name);
    git(this.dir, "clone", "-q", this.root, root);
    mkdirSync(join(root, "src"), { recursive: true });
    this.join(root, await this.hub.relay.join(this.room.invite.code, name));
    return root;
  }

  /** The relay answers nothing more until the test is over. */
  stick(): void {
    this.hub.enqueue(() => new Promise((r) => this.stuck.push(r)));
  }

  /** Starts a Claude Code process. `pid` lets a test restart one in place. */
  start(session: string, opts: { pid?: number; cwd?: string; openLink?: OpenLink } = {}): Proc {
    const pid = opts.pid ?? ++this.pids;
    const cwd = opts.cwd ?? this.root;
    let ready = 0;
    const agent = new LocalAgent({
      cwd,
      data: this.data,
      claudePid: pid,
      openLink: opts.openLink ?? directLink(this.hub.open),
      now: this.now,
      onReady: () => {
        ready += 1;
      },
    });
    agent.ccVersion = "2.1.355";
    const hooks = new Hooks(agent, new Metrics(() => null), this.now);
    const proc: Proc = {
      agent,
      hooks,
      pid,
      session,
      get onReady() {
        return ready;
      },
      hook: async (event, input = {}) => {
        const out = await hooks.handle({ event, session: proc.session, cwd, ...input });
        await this.hub.settle();
        return out;
      },
      edit: (path) => proc.hook("pre_edit", { path: join(cwd, path), tool: "Edit" }),
    };
    this.procs.push(proc);
    return proc;
  }

  /** Starts a process and gives it its first prompt, so it is online. */
  async online(session: string, opts: Parameters<World["start"]>[1] = {}): Promise<Proc> {
    const p = this.start(session, opts);
    await p.hook("prompt");
    return p;
  }

  get state() {
    return this.hub.relay.engine.state;
  }
  agentRecord(p: Proc) {
    const a = this.state.agents[p.agent.agentId ?? ""];
    if (a === undefined) throw new Error("that process has no agent");
    return a;
  }

  async stop(): Promise<void> {
    for (const p of this.procs) p.agent.close();
    for (const go of this.stuck) go();
    await this.hub.settle();
    rmSync(this.dir, { recursive: true, force: true });
  }
}
