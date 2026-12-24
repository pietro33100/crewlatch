// SPDX-License-Identifier: Apache-2.0
// The push token (spec §9, A20): one use, one commit, and only while the task
// it was issued for still holds the merge slot it held then.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { numRuns } from "../../../core/test/helpers.js";
import type { FakeConn, Frame } from "../support/node-host.js";
import { evts, MIN, TestRelay, task } from "../support/relay.js";

const SHAS = ["a".repeat(40), "b".repeat(40), "c".repeat(64)] as const;
const BRANCH = "hack/main";

interface Side {
  /** The agent's own connection, and its member's (the CLI). */
  agent: FakeConn;
  cli: FakeConn;
  id: string;
  task: string;
}
/** Ada's agent has t1 and Bo's has t2. */
const setup = async (opts = {}) => {
  const r = new TestRelay(opts);
  const c = await r.createRoom();
  const bo = await r.join(c.invite.code);
  const watcher = (await r.connect(c.token, {})).conn;
  await r.ok(watcher, "task_import", { tasks: [task("t1"), task("t2")], approve: true });
  const side = async (token: string, id: string): Promise<Side> => {
    const { conn, welcome } = await r.connect(token);
    await r.ok(conn, "claim_task", { id });
    const cli = (await r.connect(token, {})).conn;
    return { agent: conn, cli, id: (welcome.agent as { id: string }).id, task: id };
  };
  return { r, c, watcher, sides: [await side(c.token, "t1"), await side(bo.token, "t2")] as const };
};
type Room = Awaited<ReturnType<typeof setup>>;

const issue = (r: TestRelay, s: Side, sha: string, id?: string): Promise<Frame> =>
  r.cmd(s.cli, "slot_token", { task_id: s.task, sha }, id, s.id);
const check = (r: TestRelay, s: Side, token: string, sha: string, branch = BRANCH, id?: string) =>
  r.cmd(s.cli, "push_check", { token, branch, sha }, id);
const submit = (r: TestRelay, s: Side) =>
  r.ok(s.agent, "task_update", { id: s.task, action: "submit" });
const tokenOf = (f: Frame): string => (f.result as { token: string }).token;
const refused = { kind: "err", code: "forbidden" };

describe("slot_token", () => {
  it("is given to the slot's holder, for one push of one commit to the integration branch", async () => {
    const { r, sides } = await setup();
    const [ada] = sides;
    await submit(r, ada);
    const got = await issue(r, ada, SHAS[0]);
    expect(got).toMatchObject({ kind: "ack", result: { task_id: "t1", sha: SHAS[0] } });
    const token = tokenOf(got);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    expect(await check(r, ada, token, SHAS[1])).toMatchObject(refused);
    expect(await check(r, ada, token, SHAS[0], "main")).toMatchObject(refused);
    expect(await check(r, ada, `${token}x`, SHAS[0])).toMatchObject(refused);
    // None of those used it up.
    expect(await check(r, ada, token, SHAS[0])).toMatchObject({ kind: "ack" });
    expect(await check(r, ada, token, SHAS[0])).toMatchObject(refused);
  });

  it("is refused to anyone who doesn't hold a live slot", async () => {
    const { r, sides, watcher } = await setup();
    const [ada, bo] = sides;
    const conflict = { kind: "err", code: "conflict" };
    expect(await issue(r, ada, SHAS[0])).toMatchObject(conflict); // only claimed
    await submit(r, ada);
    await submit(r, bo);
    expect(await issue(r, bo, SHAS[0])).toMatchObject(conflict); // only queued
    const other = await r.cmd(bo.cli, "slot_token", { task_id: "t1", sha: SHAS[0] }, "x", bo.id);
    expect(other).toMatchObject({ kind: "err", code: "forbidden" }); // someone else's task
    const nobody = await r.cmd(watcher, "slot_token", { task_id: "t1", sha: SHAS[0] });
    expect(nobody).toMatchObject({ kind: "err", code: "bad_request" }); // a person, for no agent
    const short = await r.cmd(
      ada.cli,
      "slot_token",
      { task_id: "t1", sha: "abc1234" },
      "y",
      ada.id,
    );
    expect(short).toMatchObject({ kind: "err", code: "bad_request" });
    r.clock.advance(10 * MIN); // the slot has run out, though no alarm has rung yet
    expect(await issue(r, ada, SHAS[0])).toMatchObject(conflict);
  });

  it("dies with the slot, also if the same task gets it again", async () => {
    const { r, sides } = await setup();
    const [ada] = sides;
    await submit(r, ada);
    const token = tokenOf(await issue(r, ada, SHAS[0]));
    await r.ok(ada.agent, "slot_bounce", { task_id: "t1", reason: "tests" });
    expect(await check(r, ada, token, SHAS[0])).toMatchObject(refused);
    await submit(r, ada);
    expect(r.engine.state.slot.holder).toBe("t1");
    expect(await check(r, ada, token, SHAS[0])).toMatchObject(refused);
    // Renewing it is not losing it.
    const next = tokenOf(await issue(r, ada, SHAS[0]));
    r.clock.advance(9 * MIN);
    await r.ok(ada.agent, "slot_renew", { task_id: "t1" });
    r.clock.advance(9 * MIN);
    expect(await check(r, ada, next, SHAS[0])).toMatchObject({ kind: "ack" });
  });

  it("works for the member it was given to, and a new one replaces it", async () => {
    const { r, sides } = await setup();
    const [ada, bo] = sides;
    await submit(r, ada);
    const first = tokenOf(await issue(r, ada, SHAS[0]));
    const second = tokenOf(await issue(r, ada, SHAS[0]));
    expect(second).not.toBe(first);
    expect(await check(r, ada, first, SHAS[0])).toMatchObject(refused);
    expect(await check(r, bo, second, SHAS[0])).toMatchObject(refused);
    expect(await check(r, ada, second, SHAS[0])).toMatchObject({ kind: "ack" });
  });

  it("is shown once: a retry of the command gets its answer without it", async () => {
    const { r, sides } = await setup();
    const [ada] = sides;
    await submit(r, ada);
    const got = await issue(r, ada, SHAS[0], "once");
    const again = await issue(r, ada, SHAS[0], "once");
    expect(again).toMatchObject({ kind: "ack", result: { task_id: "t1", token: null } });
    // A retried check gets its first answer, too: the push it allowed is that one.
    const ok = await check(r, ada, tokenOf(got), SHAS[0], BRANCH, "c1");
    expect(await check(r, ada, tokenOf(got), SHAS[0], BRANCH, "c1")).toEqual(ok);
  });

  it("survives the room's hibernation", async () => {
    const { r, sides } = await setup();
    const [ada] = sides;
    await submit(r, ada);
    const token = tokenOf(await issue(r, ada, SHAS[0]));
    r.restart();
    expect(await check(r, ada, token, SHAS[0])).toMatchObject({ kind: "ack" });
    r.restart();
    expect(await check(r, ada, token, SHAS[0])).toMatchObject(refused);
  });
});

// ------------------------------------------------------------- the property

const who = fc.constantFrom(0 as const, 1 as const);
const sha = fc.constantFrom(...SHAS);
const step = fc.oneof(
  { weight: 3, arbitrary: fc.record({ op: fc.constant("submit" as const), who }) },
  { weight: 4, arbitrary: fc.record({ op: fc.constant("issue" as const), who, sha }) },
  {
    weight: 6,
    arbitrary: fc.record({
      op: fc.constant("check" as const),
      who,
      sha,
      /** Which token, counted back from the newest. */
      nth: fc.constantFrom(0, 0, 0, 1, 2),
      branch: fc.constantFrom(BRANCH, BRANCH, BRANCH, "main"),
      /** Presented by whom it was given to, for its own commit. */
      right: fc.boolean(),
    }),
  },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("bounce" as const), who }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("merge" as const), who, sha }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("renew" as const), who }) },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant("wait" as const),
      min: fc.integer({ min: 1, max: 11 }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("alarm" as const) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("restart" as const) }) },
);

describe("over any sequence of commands", () => {
  it("a token passes at most once, and only for its commit while its slot is held", async () => {
    let passed = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { minLength: 4, maxLength: 40, size: "max" }),
        async (steps) => {
          const { r, watcher, sides }: Room = await setup();
          /** The only token that may pass, as a reader of the room's events would work it out. */
          let live: { token: string; sha: string; member: 0 | 1 } | null = null;
          const tokens: Array<{ token: string; sha: string; member: 0 | 1 }> = [];
          const sockets = [watcher, ...sides.flatMap((s) => [s.agent, s.cli])];
          const listen = (): void => {
            if (evts(watcher.take()).some((e) => e.type === "slot_released")) live = null;
          };
          listen();
          for (const s of steps) {
            r.clock.advance(100); // the rate limit isn't what this is about
            if (s.op === "wait") {
              r.clock.advance(s.min * MIN);
              for (const c of sockets) r.host.pings.set(c.id, r.clock.t);
            } else if (s.op === "alarm") await r.engine.onAlarm();
            else if (s.op === "restart") r.restart();
            else {
              const side = sides[s.who];
              if (s.op === "submit") {
                await r.cmd(side.agent, "task_update", { id: side.task, action: "submit" });
              } else if (s.op === "bounce") {
                await r.cmd(side.agent, "slot_bounce", { task_id: side.task, reason: "other" });
              } else if (s.op === "renew") {
                await r.cmd(side.agent, "slot_renew", { task_id: side.task });
              } else if (s.op === "merge") {
                const files = ["a.ts"];
                await r.cmd(side.agent, "slot_report_merged", {
                  task_id: side.task,
                  sha: s.sha,
                  files,
                });
              } else if (s.op === "issue") {
                const { slot } = r.engine.state;
                const holds = slot.holder === side.task && (slot.expires_at ?? 0) > r.clock.t;
                const got = await issue(r, side, s.sha);
                expect(got.kind).toBe(holds ? "ack" : "err");
                if (holds) {
                  live = { token: tokenOf(got), sha: s.sha, member: s.who };
                  tokens.push(live);
                }
              } else {
                const t = tokens.at(-1 - s.nth);
                if (t === undefined) continue;
                const { token } = t;
                const [sha, member] = s.right ? [t.sha, t.member] : [s.sha, s.who];
                const { slot } = r.engine.state;
                const may =
                  live !== null &&
                  live.token === token &&
                  live.sha === sha &&
                  live.member === member &&
                  s.branch === BRANCH &&
                  (slot.expires_at ?? 0) > r.clock.t;
                const got = await check(r, sides[member], token, sha, s.branch);
                expect(got.kind).toBe(may ? "ack" : "err");
                if (may) {
                  live = null;
                  passed += 1;
                }
              }
            }
            listen();
          }
          // Nobody else in the room ever sees one, and the store has only a hash.
          const { conn, welcome } = await r.connect((await joinAgain(r, watcher)).token, {});
          const seen = JSON.stringify([welcome, r.engine.state, r.store.dump(), conn.take()]);
          for (const t of tokens) expect(seen).not.toContain(t.token);
        },
      ),
      { numRuns: numRuns(150) },
    );
    expect(passed).toBeGreaterThan(20); // or the walks don't get anywhere
  });
});

const joinAgain = async (r: TestRelay, admin: FakeConn): Promise<{ token: string }> => {
  const i = (await r.ok(admin, "invite_create", {})) as { code: string };
  return r.join(i.code, "Cy");
};
