// SPDX-License-Identifier: Apache-2.0
// Spec §12: tokens are revocable. This is how a person does it.
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Bench, git } from "./support/bench.js";

let b: Bench;
let bo: string;
let code: string;
beforeEach(async () => {
  b = new Bench();
  await b.create();
  code = b.invite;
  bo = b.clone("bo");
  await b.run(["join", code, "--name", "Bo"], bo);
});
afterEach(() => b.remove());
/** One more clone, now that the room's file is committed. */
const clone = (name: string): string => {
  git(b.dir, "clone", "-q", b.repo, name);
  return join(b.dir, name);
};
const idOf = (name: string): string =>
  Object.values(b.hub.relay.engine.state.members).find((m) => m.name === name)?.id ?? "";
const revoked = (id: string): boolean | undefined => b.hub.relay.engine.state.members[id]?.revoked;

describe("members", () => {
  it("shows who is in the room, and an admin the open invites, without their codes", async () => {
    expect(await b.run(["members"])).toBe(0);
    expect(b.out).toMatch(/^Ada +admin +m_\w+ +no agents online, you$/m);
    expect(b.out).toMatch(/^Bo +member +m_\w+ +no agents online$/m);
    expect(b.out).toMatch(
      /^Open invites:\n {2}i_\w+ +as a member, 9 uses left, for 24 more hours$/m,
    );
    expect(b.out).not.toContain(code);
    expect(await b.run(["members"], bo)).toBe(0);
    expect(b.out).toContain("Ada");
    expect(b.out).not.toContain("nvite");
  });
});

describe("members remove", () => {
  it("ends their access at once, and that of the invites they made", async () => {
    await b.run(["invite", "--admin"]);
    const admin = b.invite;
    const eve = clone("eve");
    await b.run(["join", admin, "--name", "Eve"], eve);
    await b.run(["invite"], eve);
    const back = b.invite;
    expect(await b.run(["members", "remove", "Eve"])).toBe(0);
    expect(b.out).toContain("Removed Eve");
    expect(b.out).toContain("To end one: crewlatch invite --cancel <its id>");
    expect(b.asked).toEqual([]); // nobody is there to answer
    expect(revoked(idOf("Eve"))).toBe(true);
    expect(await b.run(["tasks"], eve)).toBe(1);
    expect(b.out).toMatch(/doesn't accept this machine's token|you were removed/);
    expect(await b.run(["join", back, "--name", "Eve", "--replace"], eve)).toBe(1);
    expect(b.out).toContain("invalid or expired invite");
    await b.run(["members"]);
    expect(b.out).not.toContain("Eve");
  });

  it("offers to end the open invites, since they may know one: the one they came with", async () => {
    b.interactive = true;
    b.answers = ["y", "n"];
    expect(await b.run(["members", "remove", "Bo"])).toBe(0);
    expect(b.asked.at(-1)).toContain("End that invite as well? [y/N]");
    expect(b.out).toContain("Whoever knows an open invite can join with it, Bo too");
    expect(b.out).toMatch(/^ {2}i_\w+ {2}as a member, 9 uses left/m);
    expect(b.out).not.toContain("only come back with a new invite");
    b.interactive = false;
    expect(await b.run(["join", code, "--name", "Bo", "--replace"], bo)).toBe(0); // so it's true

    b.interactive = true;
    await b.run(["invite", "--admin"]);
    const other = b.invite;
    b.answers = ["y", "y"];
    expect(await b.run(["members", "remove", "Bo"])).toBe(0);
    expect(b.asked.at(-1)).toContain("End all 2 of them as well? [y/N]");
    expect(b.out).toContain("Bo can only come back with a new invite");
    b.interactive = false;
    for (const c of [code, other]) {
      expect(await b.run(["join", c, "--name", "Bo", "--replace"], bo)).toBe(1);
      expect(b.out).toContain("invalid or expired invite");
    }
  });

  it("needs an id where a name could mean two people", async () => {
    const other = clone("bo2");
    await b.run(["join", code, "--name", "Bo"], other);
    expect(await b.run(["members", "remove", "Bo"])).toBe(1);
    const ids = Object.values(b.hub.relay.engine.state.members).filter((m) => m.name === "Bo");
    for (const m of ids) expect(b.out).toContain(m.id);
    const [first, second] = ids.map((m) => m.id) as [string, string];
    expect(await b.run(["members", "remove", second])).toBe(0);
    expect([revoked(first), revoked(second)]).toEqual([false, true]);
    // With one Bo left, the name is clear again.
    expect(await b.run(["members", "remove", "Bo"])).toBe(0);
    expect(revoked(first)).toBe(true);
  });

  it("asks a person first, and only yes removes anyone", async () => {
    b.interactive = true;
    b.answers = ["n"];
    expect(await b.run(["members", "remove", "Bo"])).toBe(1);
    expect(b.asked.at(-1)).toContain("Remove Bo from the room? [y/N]");
    expect(revoked(idOf("Bo"))).toBe(false);
    b.answers = ["y"];
    expect(await b.run(["members", "remove", "Bo"])).toBe(0);
    expect(revoked(idOf("Bo"))).toBe(true);
  });

  it("is refused to Claude, to members, for oneself and for nobody", async () => {
    b.env.CLAUDE_CODE_SESSION_ID = "11111111-2222-4333-8444-555555555555";
    expect(await b.run(["members", "remove", "Bo"])).toBe(1);
    expect(b.out).toContain("only a person can run");
    delete b.env.CLAUDE_CODE_SESSION_ID;
    expect(await b.run(["members", "remove", "Ada"], bo)).toBe(1);
    expect(b.out).toContain("only an admin");
    expect(await b.run(["members", "remove", "Ada"])).toBe(1);
    expect(b.out).toContain("that's you");
    expect(await b.run(["members", "remove", "Zed"])).toBe(1);
    expect(b.out).toContain("nobody in the room");
    expect(await b.run(["members", "remove"])).toBe(64);
    expect(await b.run(["members", "delete", "Bo"])).toBe(64);
    expect(revoked(idOf("Ada")) === false && revoked(idOf("Bo")) === false).toBe(true);
  });
});

describe("invite --cancel", () => {
  it("ends an invite that got into the wrong hands", async () => {
    await b.run(["members"]);
    const id = /i_\w+/.exec(b.out)?.[0] ?? "";
    expect(await b.run(["invite", "--cancel", id], bo)).toBe(1);
    expect(await b.run(["invite", "--cancel", id])).toBe(0);
    expect(b.out).toContain("cancelled");
    const eve = clone("eve");
    expect(await b.run(["join", code, "--name", "Eve"], eve)).toBe(1);
    expect(b.out).toContain("invalid or expired invite");
    await b.run(["members"]);
    expect(b.out).not.toContain("Open invites");
    expect(await b.run(["invite", "--cancel", "i_nothing"])).toBe(1);
    expect(await b.run(["invite", "--cancel", "a b"])).toBe(64);
    expect(await b.run(["invite", "--cancel", id, "--admin"])).toBe(64);
  });
});
