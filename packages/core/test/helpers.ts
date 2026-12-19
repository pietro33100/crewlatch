// SPDX-License-Identifier: Apache-2.0
// Test harness: a room with a fixed cast, driven through execute().
import {
  type Actor,
  type ApplyResult,
  apply,
  type ExecuteResult,
  emptyIdem,
  emptyState,
  execute,
  type IdemStore,
  type RoomEvent,
  type RoomSettingsInput,
  type RoomState,
} from "../src/index.js";

export const T0 = Date.UTC(2026, 0, 1, 9, 0, 0);
export const SEC = 1_000;
export const MIN = 60 * SEC;
export const HOUR = 60 * MIN;

/** The fixed cast: m1 is admin. a1→m1, a2→m2, a3→m2, a4→m3. */
export const MEMBERS = ["m1", "m2", "m3"] as const;
export const AGENTS = ["a1", "a2", "a3", "a4"] as const;
/** a5 belongs to m3 but isn't connected by Room: walks use it as a never-seen agent id. */
export const AGENT_MEMBER: Record<string, string> = {
  a1: "m1",
  a2: "m2",
  a3: "m2",
  a4: "m3",
  a5: "m3",
};

export const SYSTEM: Actor = { kind: "system" };
export const agentActor = (agent: string): Actor => {
  const member = AGENT_MEMBER[agent];
  if (member === undefined) throw new Error(`unknown test agent ${agent}`);
  return { kind: "member", member_id: member, agent_id: agent };
};
export const memberActor = (member: string): Actor => ({ kind: "member", member_id: member });

export interface Step {
  actor: Actor;
  cmd: { id: string; type: string; payload: unknown };
  now: number;
  before: RoomState;
  result: ExecuteResult;
}

export const deepFreeze = <T>(o: T): T => {
  if (o !== null && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
};

export class Room {
  /** When set, the state is deep-frozen before every command, so any mutation of inputs throws. */
  static freeze = false;
  state: RoomState = emptyState();
  idem: IdemStore = emptyIdem();
  now = T0;
  log: RoomEvent[] = [];
  steps: Step[] = [];
  private n = 0;

  constructor(settings: RoomSettingsInput = {}, opts: { connect?: boolean } = {}) {
    this.ok(SYSTEM, "room_create", {
      room_id: "r_test",
      settings,
      admin: { member_id: "m1", name: "Ada" },
    });
    this.ok(SYSTEM, "member_join", { member_id: "m2", name: "Bo", role: "member" });
    this.ok(SYSTEM, "member_join", { member_id: "m3", name: "Cy", role: "member" });
    if (opts.connect !== false) {
      for (const a of AGENTS) this.connect(a);
    }
  }

  nextId(): string {
    this.n += 1;
    return `c${this.n}`;
  }

  /** Run one command through execute() and record it. */
  run(actor: Actor, type: string, payload: unknown, id: string = this.nextId()): ExecuteResult {
    const cmd = { id, type, payload };
    if (Room.freeze) {
      deepFreeze(this.state);
      deepFreeze(this.idem);
    }
    const before = this.state;
    const result = execute(this.state, this.idem, cmd, { actor, now: this.now });
    this.state = result.state;
    this.idem = result.idem;
    this.log.push(...result.events);
    this.steps.push({ actor, cmd, now: this.now, before, result });
    return result;
  }

  /** Like run(), but throws if the command was rejected. */
  ok(actor: Actor, type: string, payload: unknown): ExecuteResult {
    const r = this.run(actor, type, payload);
    if (!r.outcome.ok) {
      throw new Error(`${type} failed: ${r.outcome.error.code} ${r.outcome.error.message}`);
    }
    return r;
  }

  as(agent: string, type: string, payload: unknown): ExecuteResult {
    return this.run(agentActor(agent), type, payload);
  }

  okAs(agent: string, type: string, payload: unknown): ExecuteResult {
    return this.ok(agentActor(agent), type, payload);
  }

  admin(type: string, payload: unknown): ExecuteResult {
    return this.run(memberActor("m1"), type, payload);
  }

  connect(agent: string): ExecuteResult {
    return this.run(SYSTEM, "agent_connect", {
      agent_id: agent,
      member_id: AGENT_MEMBER[agent],
      machine_label: `machine-${agent}`,
      cc_version: "2.1.353",
    });
  }

  disconnect(agent: string): ExecuteResult {
    return this.run(SYSTEM, "agent_disconnect", { agent_id: agent });
  }

  tick(): ExecuteResult {
    return this.run(SYSTEM, "tick", {});
  }

  advance(ms: number): void {
    this.now += ms;
  }

  /** Import tasks as admin, approved. */
  tasks(specs: Array<Record<string, unknown>>, approve = true): ExecuteResult {
    return this.ok(memberActor("m1"), "task_import", { tasks: specs, approve });
  }
}

/** A minimal valid task spec. */
export const task = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  title: `Task ${id}`,
  goal: `Do ${id}`,
  done_when: "pnpm test",
  touches: [],
  depends_on: [],
  size: "M",
  priority: 1,
  ...extra,
});

/** apply() without idempotency, for unit tests that want the raw reducer path. */
export const applyOnce = (
  state: RoomState,
  actor: Actor,
  type: string,
  payload: unknown,
  now: number,
): ApplyResult => apply(state, { id: "x", type, payload }, { actor, now });

export const numRuns = (fallback = 200): number => {
  const v = Number(process.env.FC_NUM_RUNS);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};
