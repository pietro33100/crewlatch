// SPDX-License-Identifier: Apache-2.0
// Drives the room engine the way the Durable Object does, on the Node host.
import { type EngineOptions, RoomEngine } from "../../src/engine/engine.js";
import { type FakeConn, type Frame, ManualClock, NodeHost, TestStore } from "./node-host.js";

export const T0 = Date.UTC(2026, 0, 1, 9, 0, 0);
export const SEC = 1_000;
export const MIN = 60 * SEC;
export const HOUR = 60 * MIN;

export interface Created {
  room_id: string;
  member_id: string;
  token: string;
  invite: { id: string; code: string; expires_at: number; uses: number };
}

let rooms = 0;

export class TestRelay {
  readonly store = new TestStore();
  readonly clock = new ManualClock(T0);
  host: NodeHost;
  engine: RoomEngine;
  private ids = 0;

  constructor(readonly opts: EngineOptions = {}) {
    this.host = new NodeHost(this.store, this.clock, 7);
    this.engine = new RoomEngine(this.host, opts);
  }

  /**
   * A new engine on the same database, as after an eviction. With
   * `keepSockets` (hibernation) the sockets and their metadata survive; without
   * (a deploy or crash) the runtime has dropped them and no close was delivered.
   */
  restart(opts: { keepSockets: boolean; clockBack?: number } = { keepSockets: true }): void {
    if (!opts.keepSockets) {
      for (const c of this.host.sockets) c.closed ??= { code: 1006, reason: "" };
    }
    if (opts.clockBack !== undefined) this.clock.t -= opts.clockBack;
    this.engine = new RoomEngine(this.host, this.opts);
  }

  async createRoom(settings: Record<string, unknown> = {}): Promise<Created> {
    rooms += 1;
    const r = await this.engine.create({ room_id: `r_${rooms}`, admin_name: "Ada", settings });
    if (r.status !== 201) throw new Error(`create failed: ${JSON.stringify(r.body)}`);
    return r.body as unknown as Created;
  }

  async join(code: string, name = "Bo"): Promise<{ member_id: string; token: string }> {
    const r = await this.engine.join({ invite: code, name });
    if (r.status !== 200) throw new Error(`join failed: ${JSON.stringify(r.body)}`);
    return r.body as { member_id: string; token: string };
  }

  async open(): Promise<FakeConn> {
    const c = this.host.open();
    await this.engine.onOpen(c);
    return c;
  }

  async send(conn: FakeConn, frame: Record<string, unknown> | string): Promise<Frame[]> {
    await this.engine.onFrame(conn, typeof frame === "string" ? frame : JSON.stringify(frame));
    return conn.take();
  }

  /** Opens a socket and says hello; returns the socket and its welcome. */
  async connect(
    token: string,
    hello: Record<string, unknown> = { agent: { machine_label: "machine-1a2b" } },
  ): Promise<{ conn: FakeConn; welcome: Frame }> {
    const conn = await this.open();
    const got = await this.send(conn, { v: 1, kind: "hello", token, ...hello });
    const welcome = got.find((f) => f.kind === "welcome");
    if (welcome === undefined) throw new Error(`no welcome: ${JSON.stringify(got)}`);
    return { conn, welcome };
  }

  nextId(): string {
    this.ids += 1;
    return `cmd-${this.ids}`;
  }

  /** Sends one command; returns its ack or err (events go to conn.take()). */
  async cmd(
    conn: FakeConn,
    type: string,
    payload: unknown,
    id: string = this.nextId(),
    as?: string,
  ): Promise<Frame> {
    await this.engine.onFrame(conn, JSON.stringify({ v: 1, kind: "cmd", id, type, payload, as }));
    const reply = conn
      .frames()
      .reverse()
      .find((f) => (f.kind === "ack" || f.kind === "err") && f.id === id);
    if (reply === undefined) throw new Error(`no reply to ${type}`);
    return reply;
  }

  async ok(conn: FakeConn, type: string, payload: unknown, id?: string): Promise<unknown> {
    const r = await this.cmd(conn, type, payload, id);
    if (r.kind !== "ack") throw new Error(`${type} failed: ${JSON.stringify(r)}`);
    return r.result;
  }
}

/** A minimal valid task spec. */
export const task = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: `Task ${id}`,
  goal: `Do ${id}`,
  done_when: "pnpm test",
  ...extra,
});

/** Evt frames in a list of frames. */
export const evts = (frames: Frame[]): Frame[] => frames.filter((f) => f.kind === "evt");
