// SPDX-License-Identifier: Apache-2.0
// The rooms of one relay: a folder with a database file for each, opened when
// somebody asks and closed when nothing is left to do.
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EngineOptions } from "../../relay-cloudflare/src/engine/engine.js";
import type { HttpReply } from "../../relay-cloudflare/src/engine/host.js";
import { Room } from "./room.js";
import { NodeStore } from "./store.js";
import type { Schedule } from "./timer.js";

/**
 * Exactly the ids that the relay makes (engine/ids.ts). Ids become file names,
 * and on macOS and Windows `r_abc` and `R_ABC` are the same file: taking both
 * would put two engines on one room.
 */
const ROOM_ID = /^r_[0-9a-hjkmnp-tv-z]{16}$/;
const FILE = /^(r_[0-9a-hjkmnp-tv-z]{16})\.db$/;

/** After a failed write: soon, and then once a minute if that didn't help. */
const REOPEN_MS = 1_000;
const REOPEN_AGAIN_MS = 60_000;
/** The same line about the same room is logged once in this time. */
const SAY_AGAIN_MS = 60_000;

/** Another process has this data folder. */
export class FolderInUse extends Error {}

export interface RoomsOptions {
  dataDir: string;
  now(): number;
  schedule: Schedule;
  engine: EngineOptions;
  log(line: string): void;
  maxQueued: number;
  idleMs: number;
}

/**
 * Two processes on one room would each keep a state of their own, so a folder
 * is one process's. SQLite holds the lock, and the system lets go of it
 * however the process ends.
 */
const lockFolder = (dir: string): DatabaseSync => {
  const db = new DatabaseSync(join(dir, "relay.lock"), { timeout: 0 });
  try {
    db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;");
    return db;
  } catch (e) {
    db.close();
    if (((e as { errcode?: number }).errcode ?? 0) % 256 === 5) {
      throw new FolderInUse("another relay is using this data folder");
    }
    throw e;
  }
};

export class Rooms {
  private readonly open = new Map<string, Room>();
  private readonly retries = new Map<string, () => void>();
  /** When a room last broke, and when a line was last logged. Few: only what goes wrong. */
  private readonly broke = new Map<string, number>();
  private readonly said = new Map<string, number>();
  private readonly dir: string;
  private readonly lock: DatabaseSync;
  private stopped = false;

  constructor(private readonly o: RoomsOptions) {
    this.dir = join(o.dataDir, "rooms");
    // Messages and token hashes are in here: for this user only. The folder
    // around it may be one that was there before, so its rights are its owner's.
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
    this.lock = lockFolder(o.dataDir);
  }

  /** Opens every room once: leases and grace periods may have run out while the relay was down. */
  async start(): Promise<void> {
    for (const f of readdirSync(this.dir).sort()) {
      const id = FILE.exec(f)?.[1];
      if (id === undefined || this.stopped) continue;
      this.wake(id);
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  /** The room, or null if there is none. Throws if its file can't be used. */
  get(id: string): Room | null {
    if (this.stopped) throw new Error("the relay is stopping");
    if (!ROOM_ID.test(id)) return null;
    const known = this.open.get(id);
    if (known !== undefined) return known;
    if (!existsSync(this.file(id))) return null;
    try {
      return this.find(id);
    } catch (e) {
      this.say(id, `room ${id}: can't be opened`);
      throw e;
    }
  }

  private find(id: string): Room | null {
    // SQLite would throw away the log of a file that was emptied, and that may
    // be all there is left of the room.
    const log = statSync(`${this.file(id)}-wal`, { throwIfNoEntry: false });
    if (statSync(this.file(id)).size === 0 && log !== undefined && log.size > 0) {
      throw new Error("emptied, with its log still there");
    }
    const room = this.load(id);
    if (room.engine.exists()) return room;
    if (room.store.exec("SELECT name FROM sqlite_master LIMIT 1").length > 0) {
      room.end();
      this.open.delete(id);
      throw new Error("a database, but not a room's");
    }
    // Empty: the relay died while making it, and nobody ever got its token.
    this.remove(room);
    this.o.log(`room ${id}: removed; it was never finished`);
    return null;
  }

  async create(id: string, body: Record<string, unknown>): Promise<HttpReply> {
    if (this.stopped) throw new Error("the relay is stopping");
    if (!ROOM_ID.test(id)) throw new Error("not one of this relay's ids");
    try {
      // SQLite gives its -wal and -shm files the same rights as this one.
      closeSync(openSync(this.file(id), "wx", 0o600));
      const room = this.load(id);
      try {
        return await room.create(body);
      } finally {
        if (!room.engine.exists()) this.remove(room);
      }
    } catch (e) {
      this.say("", "a room couldn't be made");
      throw e;
    }
  }

  loaded(): Room[] {
    return [...this.open.values()];
  }

  /** Drops a room's sockets and memory, and opens it again from its file. */
  restart(id: string, delayMs = REOPEN_MS): void {
    this.open.get(id)?.end();
    this.open.delete(id);
    if (delayMs === 0) this.wake(id);
    else this.later(id, delayMs);
  }

  /** A write failed. If the last fresh start didn't help either, the next one can wait. */
  private broken(id: string): void {
    const now = this.o.now();
    const last = this.broke.get(id);
    this.broke.set(id, now);
    this.say(id, `room ${id}: a write failed; opening it again`);
    const again = last !== undefined && now - last < 2 * REOPEN_AGAIN_MS;
    this.restart(id, again ? REOPEN_AGAIN_MS : REOPEN_MS);
  }

  private say(id: string, line: string): void {
    const now = this.o.now();
    const key = `${id} ${line}`;
    const last = this.said.get(key);
    if (last !== undefined && now >= last && now - last < SAY_AGAIN_MS) return;
    this.said.set(key, now);
    this.o.log(line);
  }

  async stop(close: { code: number; reason: string }): Promise<void> {
    this.stopped = true;
    for (const cancel of this.retries.values()) cancel();
    this.retries.clear();
    for (const room of this.loaded()) {
      await room.settled();
      room.end(close);
    }
    this.open.clear();
    this.lock.close();
  }

  private file(id: string): string {
    return join(this.dir, `${id}.db`);
  }

  private load(id: string): Room {
    const store = NodeStore.open(this.file(id));
    try {
      const room = new Room(id, store, {
        now: this.o.now,
        schedule: this.o.schedule,
        engine: this.o.engine,
        log: this.o.log,
        maxQueued: this.o.maxQueued,
        idleMs: this.o.idleMs,
        onBroken: () => this.broken(id),
        onIdle: (r) => {
          r.end();
          this.open.delete(id);
        },
      });
      this.open.set(id, room);
      return room;
    } catch (e) {
      store.close();
      throw e;
    }
  }

  private wake(id: string): void {
    try {
      this.get(id)?.wake();
    } catch {
      this.later(id, REOPEN_AGAIN_MS);
    }
  }

  private later(id: string, ms: number): void {
    if (this.stopped) return;
    this.retries.get(id)?.();
    const cancel = this.o.schedule(this.o.now() + ms, () => {
      this.retries.delete(id);
      this.wake(id);
    });
    this.retries.set(id, cancel);
  }

  private remove(room: Room): void {
    room.end();
    this.open.delete(room.id);
    for (const end of ["", "-wal", "-shm"]) rmSync(`${this.file(room.id)}${end}`, { force: true });
  }
}
