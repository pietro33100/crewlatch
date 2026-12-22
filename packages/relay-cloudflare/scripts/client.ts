// SPDX-License-Identifier: Apache-2.0
// A minimal protocol v1 client on Node's built-in WebSocket, for the bench
// and the smoke test. It tracks last_seq and flags gaps and duplicates.
// (Part frames aren't reassembled: these scripts' rooms stay small.)

export type Frame = {
  kind: string;
  id?: string;
  type?: string;
  seq?: number;
  [k: string]: unknown;
};

let nextId = 0;
/** Command ids must be unique per member, not per connection: idempotency is keyed by (member, id). */
export const freshId = (prefix = "c"): string => {
  nextId += 1;
  return `${prefix}${process.pid}-${nextId}`;
};

export interface Hello {
  token: string;
  agent?: { machine_label: string };
  agent_id?: string;
  last_seq?: number;
}

export class Client {
  private ws: WebSocket;
  private replies = new Map<string, (f: Frame) => void>();
  lastSeq: number | null;
  readonly problems: string[] = [];
  readonly events: Frame[] = [];
  onEvt: (f: Frame, at: number) => void = () => {};
  readonly welcome: Promise<Frame>;
  closed: Promise<{ code: number; reason: string }>;

  constructor(url: string, hello: Hello) {
    this.lastSeq = hello.last_seq ?? null;
    this.ws = new WebSocket(url);
    this.closed = new Promise((resolve) =>
      this.ws.addEventListener("close", (e) => resolve({ code: e.code, reason: e.reason })),
    );
    this.welcome = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => {
        this.ws.send(JSON.stringify({ v: 1, kind: "hello", ...hello }));
      });
      this.ws.addEventListener("message", (e) => {
        const at = performance.now();
        const f = JSON.parse(String(e.data)) as Frame;
        if (f.kind === "welcome") {
          if (f.mode === "events") for (const ev of f.events as Frame[]) this.apply(ev);
          this.lastSeq = f.seq as number;
          resolve(f);
        } else if (f.kind === "evt") {
          this.apply(f);
          this.onEvt(f, at);
        } else if (f.id !== undefined) {
          this.replies.get(f.id)?.(f);
          this.replies.delete(f.id);
        } else {
          reject(new Error(`refused: ${String(e.data)}`));
        }
      });
      this.ws.addEventListener("error", () => reject(new Error("socket error")));
    });
  }

  /** `as`: a member's own connection may act for one of that member's agents. */
  cmd(type: string, payload: unknown, id = freshId(), as?: string): Promise<Frame> {
    const reply = new Promise<Frame>((resolve) => this.replies.set(id, resolve));
    this.ws.send(JSON.stringify({ v: 1, kind: "cmd", id, type, payload, as }));
    return reply;
  }

  close(): void {
    this.ws.close(1000, "done");
  }

  private apply(e: Frame): void {
    const seq = e.seq as number;
    if (this.lastSeq !== null && seq !== this.lastSeq + 1) {
      this.problems.push(`event ${seq} after ${this.lastSeq}`);
    }
    this.lastSeq = seq;
    this.events.push(e);
  }
}
