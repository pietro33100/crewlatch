// SPDX-License-Identifier: Apache-2.0
// The private socket between the Stop hook's waiter and the local process
// (A4, A11). At each Stop it answers one question: did this turn's own Stop hook
// reach this process? Then a waiter that stays is kept on the line until there
// is a reason to wake Claude, or a new turn begins. The waiter prints only its
// own fixed lines, so nothing read from here can reach Claude. The socket's name
// is random and kept in a private file, so no one else can guess it or sit on it.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Held } from "./wake.js";

/** macOS allows 104 bytes for a socket path. */
const MAX_PATH = 100;
const MAX_LINE = 1_024;
/** The Stop hook runs beside the waiter, so its own call may be a moment behind. */
export const DEAF_GRACE_MS = 2_000;

/** A Stop hook this old belongs to an earlier turn. */
const SAME_STOP_MS = 10_000;

/** `deaf`: no hook has ever arrived. `lost`: they did, but this turn's didn't. */
export type Answer = "ok" | "deaf" | "lost";
export type Heard = "stop" | "before" | "never";
/** How a wait on the line ends. `cut`: the other side went away without a word. */
export type Ending = "wake" | "bye" | "cut";

/** Where waiters that stay on the line go (wake.ts). */
export interface Line {
  hold(h: Held): void;
  drop(h: Held): void;
}

/**
 * Which hooks have reached this process. Claude Code runs the waiter and our
 * Stop hook together, so each waiter must find a Stop of its own. An older hook
 * proves nothing: when the server dies during a call, Claude Code starts another
 * one for that call, and may never call it again (F7).
 */
export class HookLog {
  private seen = false;
  private stops: number[] = [];
  constructor(private readonly now: () => number = Date.now) {}

  note(event: string): void {
    this.seen = true;
    if (event === "stop") this.stops.push(this.now());
  }
  /** Answers one waiter. */
  take(): Heard {
    const from = this.now() - SAME_STOP_MS;
    this.stops = this.stops.filter((t) => t >= from);
    if (this.stops.shift() !== undefined) return "stop";
    return this.seen ? "before" : "never";
  }
}

export class WaitSocket {
  private server: Server | null = null;
  private path: string | null = null;
  private readonly open = new Set<Socket>();

  constructor(
    private readonly heard: () => Heard,
    private readonly onDeaf: () => void,
    private readonly graceMs = DEAF_GRACE_MS,
    private readonly line: Line | null = null,
  ) {}

  /**
   * Picks the socket's address and starts listening on it. The address comes
   * back at once, so it can be on file before this process answers its first
   * hook. Returns null, or calls `onFail` later, if there can't be a socket.
   */
  listen(onFail: () => void = () => {}): string | null {
    const path = this.choose();
    if (path === null) return null;
    this.path = path;
    const server = createServer((s) => this.serve(s));
    this.server = server;
    server.once("error", onFail);
    server.listen(path, () => {
      server.removeListener("error", onFail);
      server.on("error", () => {});
    });
    server.unref();
    return path;
  }

  private choose(): string | null {
    const name = randomBytes(12).toString("hex");
    if (process.platform === "win32") return `\\\\.\\pipe\\crewlatch-${name}`;
    for (const base of [tmpdir(), "/tmp"]) {
      if (base.length + 24 > MAX_PATH) continue;
      try {
        return join(mkdtempSync(join(base, "crewlatch-")), "s"); // the directory is 0700
      } catch {
        // Try the next one.
      }
    }
    return null;
  }

  private serve(s: Socket): void {
    this.open.add(s);
    let got = "";
    const end = (): void => {
      this.open.delete(s);
      s.destroy();
    };
    s.setTimeout(this.graceMs + 3_000, end);
    s.on("error", end);
    s.on("close", () => this.open.delete(s));
    s.setEncoding("utf8");
    s.on("data", (chunk: string) => {
      got += chunk;
      if (got.length > MAX_LINE) end();
      else if (got.includes("\n")) {
        s.removeAllListeners("data");
        s.resume(); // or its end would go unnoticed
        this.answer(s);
      }
    });
  }

  private answer(s: Socket): void {
    const until = Date.now() + this.graceMs;
    const look = (): void => {
      const heard = this.heard();
      if (s.destroyed) return;
      if (heard === "stop") this.keep(s);
      else if (Date.now() < until) setTimeout(look, 50);
      else if (heard === "before") s.end('{"lost":1}\n');
      else {
        this.onDeaf();
        s.end('{"deaf":1}\n');
      }
    };
    look();
  }

  /** All is well. A waiter that has no more to ask hangs up now; the others stay. */
  private keep(s: Socket): void {
    if (this.line === null) {
      s.end('{"ok":1}\n');
      return;
    }
    const { line } = this;
    s.write('{"ok":1}\n');
    s.setTimeout(0);
    s.unref();
    const h: Held = {
      wake: () => void s.end('{"wake":1}\n'),
      bye: () => void s.end('{"bye":1}\n'),
    };
    s.on("close", () => line.drop(h));
    line.hold(h);
  }

  close(): void {
    for (const s of this.open) s.destroy();
    this.server?.close();
    this.server = null;
    if (this.path === null || process.platform === "win32") return;
    try {
      rmSync(dirname(this.path), { recursive: true, force: true });
    } catch {
      // An empty directory in the temp folder; the OS clears it.
    }
  }
}

/**
 * The waiter's side. Asks once, and with `stay` holds the line after "ok" until
 * the process says something or goes away. `gone` when nothing answers.
 */
export const askFront = (
  path: string,
  o: { timeoutMs?: number; stay?: boolean } = {},
): Promise<Answer | "gone" | Ending> =>
  new Promise((resolve) => {
    let got = "";
    let held = false;
    const s = connect(path);
    const done = (a: Answer | "gone" | Ending): void => {
      s.destroy();
      resolve(a);
    };
    const lost = (): void => done(held ? "cut" : "gone");
    s.setTimeout(o.timeoutMs ?? DEAF_GRACE_MS + 2_000, lost);
    s.on("error", lost);
    s.on("close", lost);
    s.on("connect", () => s.write('{"wait":1}\n'));
    s.setEncoding("utf8");
    s.on("data", (chunk: string) => {
      got = (got + chunk).slice(0, MAX_LINE);
      for (let end = got.indexOf("\n"); end >= 0; end = got.indexOf("\n")) {
        const line = got.slice(0, end);
        got = got.slice(end + 1);
        if (line === '{"ok":1}' && !held && o.stay === true) {
          held = true;
          s.setTimeout(0);
        } else if (line === '{"ok":1}' && !held) return done("ok");
        else if (line === '{"deaf":1}' && !held) return done("deaf");
        else if (line === '{"lost":1}' && !held) return done("lost");
        else if (line === '{"wake":1}' && held) return done("wake");
        else if (line === '{"bye":1}' && held) return done("bye");
        else return lost();
      }
    });
  });
