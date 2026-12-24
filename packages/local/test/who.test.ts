// SPDX-License-Identifier: Apache-2.0
// Which agent a session is, for the commands that session runs in its shell.
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readWho, sessionOf, writeWho } from "../src/who.js";
import { World } from "./support/world.js";

const DAY = 86_400_000;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "crewlatch-who-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const files = (): string[] => readdirSync(join(dir, "crewlatch", "sessions")).sort();

describe("who a session is", () => {
  it("is remembered per session, only for this user, and for a month", () => {
    expect(readWho(dir, "s-1")).toBeNull();
    writeWho(dir, "s-1", "a_one", 0);
    writeWho(dir, "s-2", "a_two", 20 * DAY);
    expect([readWho(dir, "s-1"), readWho(dir, "s-2")]).toEqual(["a_one", "a_two"]);
    if (process.platform !== "win32") {
      expect(statSync(join(dir, "crewlatch", "sessions", "s-1.json")).mode & 0o777).toBe(0o600);
    }
    writeFileSync(join(dir, "crewlatch", "sessions", "bad.json"), "{");
    writeWho(dir, "s-2", "a_three", 31 * DAY);
    expect(files()).toEqual(["s-2.json"]);
    expect(readWho(dir, "s-2")).toBe("a_three");
  });

  it("takes nothing but a session id for a file name", () => {
    writeWho(dir, "../../evil", "a_one", 0);
    expect(readWho(dir, "../../evil")).toBeNull();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("knows a person's own terminal by the missing variable", () => {
    expect(sessionOf({ CLAUDE_CODE_SESSION_ID: "s-1", CLAUDECODE: "1" })).toBe("s-1");
    expect(sessionOf({ CLAUDECODE: "1" })).toBeNull();
    expect(sessionOf({ CLAUDE_CODE_SESSION_ID: "" })).toBeNull();
  });

  it("is written by the session's own process, and follows /clear", async () => {
    const w = await World.create();
    try {
      const p = await w.online("s-1");
      const common = join(w.root, ".git");
      expect(readWho(common, "s-1")).toBe(p.agent.agentId);
      p.session = "s-2";
      await p.hook("session_start", { source: "clear" });
      await p.hook("prompt");
      expect(readWho(common, "s-2")).toBe(p.agent.agentId);
    } finally {
      await w.stop();
    }
  });
});
