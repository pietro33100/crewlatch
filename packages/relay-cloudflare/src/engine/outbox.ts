// SPDX-License-Identifier: Apache-2.0
// Outgoing frames and closes, in one ordered queue (ADR 0010).
//
// A handler's synchronous section commits, then enqueues what it reports. It
// then seals the queue (getting generation g), awaits the host's durable(),
// and flushes everything through g. So:
// - nothing reporting a commit leaves before that commit is durable, whether
//   or not the runtime's output gate covers WebSocket sends (undocumented);
// - every socket sees events in seq order even when handlers interleave at
//   their awaits, because the queue is flushed in the order it was filled.
// durable() resolves once every write so far is durable, so a later handler's
// flush may carry an earlier handler's frames; that one then finds nothing.
import { chunkFrame, FRAME_LIMITS } from "@crewlatch/core";
import type { Conn } from "./host.js";

type Item =
  | { gen: number; conn: Conn; text: string }
  | { gen: number; conn: Conn; close: { code: number; reason: string } };

const UNSEALED = Number.POSITIVE_INFINITY;

export class Outbox {
  private q: Item[] = [];
  private gen = 0;
  private parts = 0;

  /** Queues a frame; one over the part limit goes as ordered parts. */
  send(conn: Conn, text: string): void {
    const chunks = chunkFrame(text, FRAME_LIMITS.part, this.parts + 1);
    if (chunks.length > 1) this.parts += 1;
    for (const c of chunks) this.q.push({ gen: UNSEALED, conn, text: c });
  }

  close(conn: Conn, code: number, reason: string): void {
    this.q.push({ gen: UNSEALED, conn, close: { code, reason } });
  }

  /** Marks everything queued so far as generation g, and returns g. */
  seal(): number {
    this.gen += 1;
    for (const it of this.q) if (it.gen === UNSEALED) it.gen = this.gen;
    return this.gen;
  }

  /** Sends and closes, in order, everything sealed at or before g. */
  flushThrough(g: number): void {
    const keep: Item[] = [];
    let i = 0;
    for (; i < this.q.length; i++) {
      const it = this.q[i] as Item;
      if (it.gen > g) break;
      try {
        if ("text" in it) it.conn.send(it.text);
        else it.conn.close(it.close.code, it.close.reason);
      } catch {
        // The socket went away; its close (if any) is handled on its own.
      }
    }
    for (; i < this.q.length; i++) keep.push(this.q[i] as Item);
    this.q = keep;
  }

  /** Drops everything queued: after a failed durable(), none of it may be sent. */
  discard(): void {
    this.q = [];
  }

  get size(): number {
    return this.q.length;
  }
}
