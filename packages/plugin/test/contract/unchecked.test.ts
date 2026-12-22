// SPDX-License-Identifier: Apache-2.0
// The edit gate when something is slow, in the real Claude Code (A17): a short
// delay no longer lets an edit through, and a long one is told and counted.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Sandbox, until } from "../../../cli/src/probe/sandbox.js";
import { type Body, type Script, startStub } from "../../../cli/src/probe/stub.js";
import { CLAUDE } from "../support/claude.js";
import { PLUGIN } from "../support/plugins.js";
import { makeRoom, type TestRoom } from "../support/room.js";

const ACCEPT = ["--permission-mode", "acceptEdits", "edit it"];
const texts = (b: Body | undefined): string => JSON.stringify(b?.messages ?? []);
const write = (sb: Sandbox, path: string) => ({
  tool: "Write",
  input: { file_path: join(sb.proj, path), content: "mine\n" },
});
const inRoom = async (sb: Sandbox): Promise<void> => {
  const dir = join(sb.data.repo(sb.key).dir, "sessions");
  const there = (): boolean => existsSync(dir) && readdirSync(dir).length > 0;
  if (!(await until(there, 20_000))) throw new Error("our agent never reached the room");
};
/** What `crewlatch doctor --stats` prints for this repo. */
const stats = (sb: Sandbox): string =>
  execFileSync(process.execPath, [join(PLUGIN, "dist", "cli.js"), "doctor", "--stats"], {
    cwd: sb.proj,
    encoding: "utf8",
    env: { ...process.env, CLAUDE_CONFIG_DIR: sb.config },
  });
/** Stops our server for `ms`, as a machine under great load would. */
const freeze = (sb: Sandbox, ms: number): void => {
  const pid = sb.data.runs()[0]?.pid;
  if (pid === undefined) throw new Error("no server to stop");
  process.kill(pid, "SIGSTOP");
  setTimeout(() => process.kill(pid, "SIGCONT"), ms);
};
const run = async (
  room: TestRoom,
  script: (sb: () => Sandbox) => Script,
  use: (sb: Sandbox, requests: Body[]) => void | Promise<void>,
): Promise<void> => {
  let sb: Sandbox | undefined;
  const box = (): Sandbox => sb as Sandbox;
  const stub = await startStub(script(box));
  sb = new Sandbox(CLAUDE, PLUGIN, stub, process.env, room);
  try {
    await sb.print(ACCEPT);
    await use(sb, stub.requests);
  } catch (e) {
    const own = join(sb.data.repo(sb.key).dir, "metrics.jsonl");
    if (existsSync(own)) console.error(readFileSync(own, "utf8"));
    throw e;
  } finally {
    await stub.close();
    sb.remove();
    room.close();
  }
};

describe.concurrent("an edit while something is slow", () => {
  // Windows can't stop a process and let it go on.
  it.skipIf(process.platform === "win32")(
    "is still refused if our server is held up for 2 s",
    async () => {
      const room = await makeRoom();
      const bo = await room.teammate(["src/**"]);
      await run(
        room,
        (sb) => async (_, n) => {
          if (n > 0) return [{ text: "blocked" }];
          await inRoom(sb());
          freeze(sb(), 2_000);
          return [write(sb(), "src/held.ts")];
        },
        (sb, requests) => {
          expect(texts(requests[1])).toContain(`src/held.ts is leased by ${bo.name} (Bo) until`);
          expect(existsSync(join(sb.proj, "src/held.ts"))).toBe(false);
          expect(stats(sb)).toMatch(/Edits refused\s+1\n\s+Edits NOT CHECKED\s+0\n/);
        },
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "goes on after 5 s, and Claude hears who holds that file",
    async () => {
      const room = await makeRoom();
      const bo = await room.teammate(["src/**"]);
      await run(
        room,
        (sb) => async (_, n) => {
          if (n > 0) return [{ text: "oh" }];
          await inRoom(sb());
          freeze(sb(), 5_800);
          return [write(sb(), "src/held.ts")];
        },
        (sb, requests) => {
          expect(existsSync(join(sb.proj, "src/held.ts"))).toBe(true);
          expect(texts(requests[1])).toContain(
            `src/held.ts was edited before its lease could be checked, and ${bo.name} (Bo) holds it`,
          );
          expect(stats(sb)).toMatch(/Edits NOT CHECKED\s+1 \(1 Claude Code stopped waiting\)/);
        },
      );
    },
  );

  it("is named when the room wasn't connected yet at launch", async () => {
    const room = await makeRoom();
    // A relay that takes the call and says nothing.
    const held: Socket[] = [];
    const slow = createServer((c) => {
      held.push(c);
      c.on("error", () => {});
    });
    await new Promise<void>((r) => slow.listen(0, "127.0.0.1", r));
    const relay = `ws://127.0.0.1:${(slow.address() as AddressInfo).port}`;
    try {
      await run(
        { ...room, relay },
        (sb) => (_, n) => (n > 0 ? [{ text: "noted" }] : [write(sb(), "src/early.ts")]),
        (sb, requests) => {
          expect(existsSync(join(sb.proj, "src/early.ts"))).toBe(true);
          expect(texts(requests[1])).toContain(
            "src/early.ts was edited before its lease could be checked (the room wasn't connected yet)",
          );
          expect(stats(sb)).toMatch(/NOT CHECKED\s+1 \(1 the room wasn't connected yet\)/);
        },
      );
    } finally {
      for (const c of held) c.destroy();
      slow.close();
    }
  });
});
