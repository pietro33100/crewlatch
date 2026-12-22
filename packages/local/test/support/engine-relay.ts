// SPDX-License-Identifier: Apache-2.0
// The real relay engine behind an in-memory WebSocket, so client tests speak
// the real protocol without a network. Tests can cut sockets or stall them.
import { PING, PONG } from "@crewlatch/core";
import type { ClientSocket } from "../../src/client/client.js";
import { type EngineRelayConn, TestRelay } from "./relay-imports.js";

export class EngineSocket implements ClientSocket {
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  conn: EngineRelayConn | null = null;
  readonly sentByClient: string[] = [];
  /** While true, nothing gets through either way: a half-open connection. */
  stalled = false;
  private read = 0;
  done = false;

  constructor(
    private readonly hub: EngineRelay,
    readonly url: string,
  ) {}

  send(text: string): void {
    if (this.done) throw new Error("send on a closed socket");
    this.sentByClient.push(text);
    if (this.stalled) return;
    this.hub.enqueue(async () => {
      if (this.done || this.conn === null) return;
      if (text === PING) {
        this.hub.relay.host.pings.set(this.conn.id, this.hub.relay.clock.t);
        if (!this.stalled) this.onmessage?.({ data: PONG });
      } else await this.hub.relay.engine.onFrame(this.conn, text);
    });
  }

  close(code = 1000, reason = ""): void {
    this.end(code, reason, true);
  }

  /** The network drops: both ends see a close, with no reason. */
  cut(): void {
    this.end(1006, "", true);
  }

  /** Delivers what the relay sent, then its close if it closed the socket. */
  flush(): void {
    const c = this.conn;
    if (c === null || this.done || this.stalled) return;
    while (!this.done && this.read < c.sent.length) {
      const data = c.sent[this.read++]; // not inside `?.()`, which would skip the increment
      this.onmessage?.({ data });
    }
    if (c.closed !== null) this.end(c.closed.code, c.closed.reason, false);
  }

  private end(code: number, reason: string, tellRelay: boolean): void {
    if (this.done) return;
    this.done = true;
    const c = this.conn;
    if (tellRelay && c !== null) {
      c.closed ??= { code, reason };
      this.hub.enqueue(() => this.hub.relay.engine.onClose(c, code));
    }
    this.onclose?.({ code, reason });
  }
}

export class EngineRelay {
  readonly relay = new TestRelay();
  readonly sockets: EngineSocket[] = [];
  /** While true, new sockets fail to connect. */
  down = false;
  private queue: Promise<void> = Promise.resolve();

  readonly open = (url: string): EngineSocket => {
    const s = new EngineSocket(this, url);
    this.sockets.push(s);
    this.enqueue(async () => {
      if (s.done) return; // closed while still connecting, which aborts it
      if (this.down) {
        s.onerror?.();
        s.cut();
        return;
      }
      const c = await this.relay.open();
      if (s.done) {
        c.closed ??= { code: 1006, reason: "" };
        await this.relay.engine.onClose(c, 1006);
        return;
      }
      s.conn = c;
      s.onopen?.();
    });
    return s;
  };

  /** Runs a step after the ones before it, then delivers whatever it produced. */
  enqueue(step: () => Promise<void>): void {
    this.queue = this.queue.then(step).then(() => {
      for (const s of [...this.sockets]) s.flush();
    });
  }

  /** Waits until nothing is in flight. */
  async settle(): Promise<void> {
    let seen: Promise<void>;
    do {
      seen = this.queue;
      await seen;
      await new Promise((r) => setImmediate(r));
    } while (seen !== this.queue);
  }

  last(): EngineSocket {
    const s = this.sockets.at(-1);
    if (s === undefined) throw new Error("no socket yet");
    return s;
  }
}
