// SPDX-License-Identifier: Apache-2.0
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { asRoomState, RoomCache } from "../src/cache.js";
import { DataDir, type RunFile } from "../src/data.js";

let dir: string;
let data: DataDir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "crewlatch-data-"));
  data = new DataDir(join(dir, "d"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const run = (over: Partial<RunFile> = {}): RunFile => ({
  pid: 7,
  socket: "/tmp/s",
  cc_version: "2.1.355",
  session: "s-1",
  started: 1,
  ...over,
});

describe("process files", () => {
  it("round-trips, privately, and a damaged file reads as nothing", () => {
    expect(data.readRun(1)).toBeNull();
    data.writeRun(1, run());
    expect(data.readRun(1)).toEqual(run());
    if (process.platform !== "win32") {
      expect(statSync(join(data.root, "run", "1.json")).mode & 0o777).toBe(0o600);
      expect(statSync(join(data.root, "run")).mode & 0o777).toBe(0o700);
    }
    writeFileSync(join(data.root, "run", "1.json"), "{");
    expect(data.readRun(1)).toBeNull();
    writeFileSync(join(data.root, "run", "1.json"), JSON.stringify({ ...run(), session: "../x" }));
    expect(data.readRun(1)).toBeNull();
  });

  it("removes only its own files", () => {
    const launch = { session: "s-1", source: "startup", at: 1, shown: true };
    data.writeRun(1, run({ pid: 8 }));
    data.writeLaunch(1, launch);
    data.removeRun(1, 7);
    expect([data.readRun(1)?.pid, data.readLaunch(1)]).toEqual([8, launch]);
    data.removeRun(1, 8);
    expect([data.readRun(1), data.readLaunch(1)]).toEqual([null, { ...launch, closed: true }]);
  });

  it("finds a live process by its session, whatever its pid", () => {
    data.writeRun(1, run({ pid: 7, session: "s-dead" }));
    data.writeRun(2, run({ pid: 8, session: "s-live" }));
    const alive = (p: number): boolean => p === 8;
    expect(data.findRun("s-live", alive)?.pid).toBe(8);
    expect(data.findRun("s-dead", alive)).toBeNull();
    expect(data.findRun("", alive)).toBeNull();
    expect(new DataDir(join(dir, "none")).findRun("s-live", alive)).toBeNull();
  });

  it("warns once per key, until cleared", () => {
    expect(data.claimWarning("12")).toBe(true);
    expect(data.claimWarning("12")).toBe(false);
    data.clearWarning("12");
    expect(data.claimWarning("12")).toBe(true);
    expect(data.claimWarning("../../x")).toBe(false);
  });

  it("sweeps files of dead processes and old session notes", () => {
    data.writeRun(1, run());
    data.writeRun(2, run());
    data.claimWarning("s-old");
    data.claimWarning("s-new");
    utimesSync(join(data.root, "run", "s-old.warned"), 1, 1);
    data.sweepRuns((p) => p === 2, Date.now());
    expect(readdirSync(join(data.root, "run")).sort()).toEqual(["2.json", "s-new.warned"]);
  });

  it("keeps going when the directory can't be written", () => {
    const said: string[] = [];
    writeFileSync(join(dir, "file"), "");
    const bad = new DataDir(join(dir, "file"), (l) => said.push(l));
    expect(bad.writeRun(1, run())).toBe(false);
    expect(bad.claimWarning("1")).toBe(false);
    expect(said[0]).toMatch(/^can't write to the data directory: E[A-Z]+$/);
  });
});

describe("what was seen of each Claude Code version", () => {
  const note = (verdict: "ok" | "broken", by: "session" | "probe"): void =>
    data.noteVerdict("2.1.355", "u2", { verdict, by }, 5);
  it("lets a session record a failure, but only a probe clear one", () => {
    note("ok", "session");
    expect(data.readVerdict("2.1.355", "u2")?.verdict).toBe("ok");
    note("broken", "session");
    note("ok", "session");
    expect(data.readVerdict("2.1.355", "u2")?.verdict).toBe("broken");
    note("ok", "probe");
    expect(data.readVerdict("2.1.355", "u2")).toEqual({ verdict: "ok", by: "probe", at: 5 });
    expect(data.readVerdict("2.1.356", "u2")).toBeNull();
  });
  it("ignores versions that aren't versions", () => {
    for (const v of ["..", "../x", "a/b", "", null]) {
      data.noteVerdict(v, "u1", { verdict: "ok", by: "probe" }, 1);
      expect(data.readVerdict(v ?? "", "u1")).toBeNull();
    }
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("one repo's data", () => {
  it("remembers sessions one file each, and forgets old ones", () => {
    const r = data.repo("k");
    const day = 86_400_000;
    r.remember("s-1", "A1", 0);
    r.remember("s-2", "A2", 40 * day);
    r.remember("../s", "A3", 40 * day);
    expect([r.agentOf("s-1"), r.agentOf("s-2"), r.agentOf("../s")]).toEqual(["A1", "A2", null]);
    mkdirSync(join(r.dir, "sessions"), { recursive: true });
    writeFileSync(join(r.dir, "sessions", "bad.json"), "nope");
    r.prune(41 * day);
    expect(readdirSync(join(r.dir, "sessions"))).toEqual(["s-2.json"]);
  });
  it("refuses to read a context by a path", () => {
    expect(data.repo("k").readContext("../../run/1")).toBeNull();
  });
});

describe("a state from outside", () => {
  it("is used only if it has the right shape and room, and never over a live one", () => {
    for (const v of [null, 1, [], {}, { settings: {} }]) expect(asRoomState(v)).toBeNull();
    const c = new RoomCache(() => 0);
    c.restore({ state: { room_id: "other" }, offset: 5 }, "r");
    c.restore(null, "r");
    expect([c.state, c.offset]).toEqual([null, 0]);
    expect(c.check("A1", "src/x.ts")).toBeNull();
    expect(c.leases("A1")).toEqual([]);
  });
});
