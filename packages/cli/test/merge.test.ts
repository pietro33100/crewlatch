// SPDX-License-Identifier: Apache-2.0
// `crewlatch merge` (spec §9, §11): the real relay engine, real git, a bare
// origin. After every test: no push was forced, and origin only moved forwards.
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeWho } from "../../local/src/who.js";
import { git } from "./support/bench.js";
import { INTEGRATION, Landing } from "./support/landing.js";

let l: Landing;
afterEach(() => {
  const bad = l.problems();
  l.remove();
  expect(bad).toEqual([]);
});
const until = async (f: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 1_000; i++) {
    if (f()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`never happened: ${what}`);
};
const messages = () => l.state.messages.map((m) => ({ type: m.type, to: m.to, text: m.text }));

describe("a clean merge", () => {
  it("lands two tasks that ask at once, one after the other", async () => {
    l = await Landing.start(
      [
        { id: "api", touches: ["api.ts"] },
        { id: "page", touches: ["page.ts"] },
        { id: "both", depends_on: ["api", "page"] },
      ],
      { test_cmd: "test -f base.ts", files: { "base.ts": "base\n" } },
    );
    const bo = await l.join("Bo");
    await l.work(l.ada, "api", { "api.ts": "api\n" });
    await l.work(bo, "page", { "page.ts": "page\n" });
    const [a, b] = await Promise.all([l.merge(l.ada, "api"), l.merge(bo, "page")]);
    expect([a.code, b.code], a.out + b.out).toEqual([0, 0]);
    expect([...l.landed].sort()).toEqual(["the plan", "work on api", "work on page"]);
    // A straight line: no merge commits.
    expect(git(l.origin, "rev-list", "--merges", INTEGRATION)).toBe("");
    expect([l.show("api.ts"), l.show("page.ts")]).toEqual(["api", "page"]);
    expect([l.task("api").status, l.task("page").status]).toEqual(["merged", "merged"]);
    expect(l.task("both").status).toBe("ready");
    expect(l.state.leases).toEqual({});
    expect(l.state.slot).toEqual({ holder: null, expires_at: null, queue: [] });
    const tips = [l.task("api").merged_sha, l.task("page").merged_sha];
    expect(tips).toContain(l.tip);
    const last = a.out.includes("Now ready to claim") ? a : b;
    expect(last.out).toContain("Now ready to claim: both.");
    expect(last.out).toMatch(/Running test_cmd: test -f base\.ts\n {2}passed in \d+ s\n/);
    expect(last.out).toMatch(/Merged \w+ into hack\/main as [0-9a-f]{7} \(1 file\)\./);
    // Again is no mistake: a background command may be run twice.
    expect(await l.merge(l.ada, "api")).toMatchObject({ code: 0 });
    expect(l.pushes).toBe(2);
  });

  it("lands several commits, tells who leases a changed file, and can be done from a session", async () => {
    l = await Landing.start([{ id: "api" }], { files: { "base.ts": "base\n" } });
    const bo = await l.join("Bo");
    await l.work(l.ada, "api", { "src/a.ts": "one\n" });
    l.write(l.repo, { "src/a.ts": "two\n", "src/b.ts": "b\n" });
    l.commit(l.repo, "more on api");
    git(l.repo, "mv", "base.ts", "src/moved.ts");
    l.commit(l.repo, "move the base");
    await bo.ok("lease_acquire", { patterns: ["src/b.ts"], mode: "exclusive" });
    l.env.CLAUDE_CODE_SESSION_ID = "s-1";
    writeWho(join(l.repo, ".git"), "s-1", l.ada.agent.id, Date.now());
    expect(await l.merge(l.ada, "api")).toMatchObject({ code: 0 });
    expect(l.landed).toEqual(["the plan", "work on api", "more on api", "move the base"]);
    // Whoever works on a moved file knows it by its old name.
    const merged = JSON.stringify(l.hub.relay.store.dump()).replaceAll("\\", "");
    expect(merged).toContain('"files":["base.ts","src/a.ts","src/b.ts","src/moved.ts"]');
    expect(messages()).toMatchObject([{ type: "rebase_needed", to: `agent:${bo.agent.name}` }]);
  });

  it("reminds the author of a contract that the task was to publish", async () => {
    l = await Landing.start([
      { id: "api", contracts_out: ["user", "session"] },
      { id: "types", contracts_out: ["user"] },
    ]);
    await l.work(l.ada, "types", { "t.ts": "t\n" });
    const cmd = { name: "user", summary: "a user", pointer: "t.ts", task: "types" };
    await l.ada.ok("contract_publish", cmd);
    expect((await l.merge(l.ada, "types")).out).not.toContain("contract");
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    const r = await l.merge(l.ada, "api");
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      "It was to publish the contract session, and hasn't. Publish it now, with the contract tool.",
    );
  });

  it("takes an empty commit for a task that needed no change", async () => {
    l = await Landing.start([{ id: "api" }]);
    await l.ada.ok("claim_task", { id: "api" });
    git(l.repo, "switch", "-q", "-c", "task/api");
    const none = await l.merge(l.ada, "api");
    expect(none.code).toBe(1);
    expect(none.out).toContain("task/api has no commits of its own");
    expect(l.task("api").status).toBe("claimed");
    git(l.repo, "commit", "-q", "--allow-empty", "-m", "nothing to do");
    expect(await l.merge(l.ada, "api")).toMatchObject({ code: 0 });
    expect(l.task("api").status).toBe("merged");
  });
});

describe("waiting and stopping", () => {
  it("leaves the queue when the wait is over", async () => {
    l = await Landing.start([{ id: "api" }, { id: "page" }]);
    const bo = await l.join("Bo");
    await l.work(bo, "page", { "b.ts": "b\n" });
    await bo.ok("task_update", { id: "page", action: "submit" });
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    const r = await l.merge(l.ada, "api", { wait: 0.01 });
    expect(r.code).toBe(3);
    expect(r.out).toContain("Waiting for the merge slot: number 1 in line, page is merging.");
    expect(l.state.slot).toMatchObject({ holder: "page", queue: [] });
    expect(l.task("api").status).toBe("claimed");
  });

  it("gives the slot back when it is interrupted, and ends the check", async () => {
    l = await Landing.start([{ id: "api", done_when: "touch ../started; sleep 300" }]);
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    const m = l.merging(l.ada, "api");
    await until(() => existsSync(join(l.dir, "started")), "the check has started");
    const second = await l.merge(l.ada, "api");
    expect(second.out).toContain("a merge is already running in this checkout");
    l.interrupt();
    expect(await m.done).toMatchObject({ code: 1 });
    expect(m.r.out).toContain("Stopped. To start again:");
    expect(l.state.slot.holder).toBeNull();
    expect(l.task("api")).toMatchObject({ status: "claimed", note: "the merge was stopped" });
  });

  it("keeps the slot for as long as its checks run", async () => {
    // It gives up by itself after a minute or so: a test run that is cut short leaves it behind.
    const wait =
      "touch ../started; n=0; while ! test -f ../go && test $n -lt 1200; do n=$((n+1)); sleep 0.05; done";
    l = await Landing.start([{ id: "api", done_when: wait }]);
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const m = l.merging(l.ada, "api");
      await until(() => existsSync(join(l.dir, "started")), "the check has started");
      // 16 minutes, and the slot lasts 10.
      for (let i = 0; i < 4; i++) {
        await l.pass(4);
        expect(l.state.slot.holder).toBe("api");
        vi.advanceTimersByTime(60_000);
        await l.hub.settle();
      }
      writeFileSync(join(l.dir, "go"), "");
      expect(await m.done, m.r.out).toMatchObject({ code: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("looks at the checkout again once it has the slot", async () => {
    l = await Landing.start([{ id: "api" }, { id: "page" }]);
    const bo = await l.join("Bo");
    await l.work(bo, "page", { "b.ts": "b\n" });
    await bo.ok("task_update", { id: "page", action: "submit" });
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    const m = l.merging(l.ada, "api");
    await until(() => l.state.slot.queue.includes("api"), "api is queued");
    l.write(l.repo, { "meanwhile.ts": "x\n" });
    await bo.ok("slot_bounce", { task_id: "page", reason: "other", note: "not yet" });
    expect(await m.done).toMatchObject({ code: 1 });
    expect(m.r.out).toContain("  meanwhile.ts\ncrewlatch: the files above aren't committed");
    expect(l.state.slot.holder).toBeNull();
    expect(l.pushes).toBe(0);
    rmSync(join(l.repo, "meanwhile.ts"));
    expect(await l.merge(l.ada, "api")).toMatchObject({ code: 0 });
  });

  it("stops when the task is taken away", async () => {
    l = await Landing.start([{ id: "api" }, { id: "page" }]);
    const bo = await l.join("Bo");
    await l.work(bo, "page", { "b.ts": "b\n" });
    await bo.ok("task_update", { id: "page", action: "submit" });
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    const m = l.merging(l.ada, "api");
    await until(() => l.state.slot.queue.includes("api"), "api is queued");
    expect(await l.run(["tasks", "cancel", "api"])).toBe(0);
    expect(await m.done).toMatchObject({ code: 1 });
    expect(m.r.out).toContain("api is cancelled now, so it left the merge queue");
  });
});

describe("what it refuses", () => {
  it("won't touch a checkout that isn't ready, or a task that isn't yours", async () => {
    l = await Landing.start([{ id: "api" }, { id: "page" }, { id: "free" }]);
    const bo = await l.join("Bo");
    await l.work(bo, "page", { "b.ts": "b\n" });
    await l.work(l.ada, "api", { "a.ts": "a\n" });
    const says = async (id: string, text: string): Promise<void> => {
      const r = await l.merge(l.ada, id);
      expect(r.code).toBe(1);
      expect(r.out).toContain(text);
    };
    await says("nothing", "there's no task with that id");
    await says("free", "free is ready, and only a claimed task can be merged");
    await says("page", `page is claimed by ${bo.agent.name}, who works for Bo`);
    l.write(l.repo, { "untracked.ts": "x\n" });
    await says("api", "  untracked.ts\ncrewlatch: the files above aren't committed");
    git(l.repo, "stash", "-q", "-u");
    git(l.repo, "switch", "-q", INTEGRATION);
    await says("api", "task/api isn't checked out here. First: git switch task/api");
    git(l.repo, "switch", "-q", "task/api");
    const other = await l.another(l.ada);
    l.env.CLAUDE_CODE_SESSION_ID = "s-2";
    writeWho(join(l.repo, ".git"), "s-2", other.agent.id, Date.now());
    await says("api", `${l.ada.agent.name}, another session of yours`);
    l.env.CLAUDE_CODE_SESSION_ID = undefined;
    await l.ada.leave();
    await says("api", "isn't open. Resume it, then merge");
    expect(l.task("api").status).toBe("claimed");
    expect(l.pushes).toBe(0);
    // Each was refused before it got in anyone's way.
    expect(JSON.stringify(l.hub.relay.store.dump())).not.toContain("task_queued");
    expect(await l.run(["merge"])).toBe(64);
  });
});
