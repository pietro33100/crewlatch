// SPDX-License-Identifier: Apache-2.0
// The hooks end to end, short of Claude Code itself: a real repo, the real
// relay engine, and two or more agents getting in each other's way.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClientHandlers } from "../src/client/client.js";
import { GATE_MS, LEASE_MS } from "../src/gate.js";
import { directLink } from "../src/link.js";
import type { HookOutput } from "../src/output.js";
import { BUDGET } from "../src/render.js";
import { task } from "./support/relay-imports.js";
import { contextOf, git, type Proc, reasonOf, World } from "./support/world.js";

let w: World;
afterEach(async () => {
  vi.useRealTimers();
  await w.stop();
});
const leasesOf = (p: Proc) =>
  Object.values(w.state.leases).filter((l) => l.holder === p.agent.agentId);
const claim = async (p: Proc, id: string, touches: string[]): Promise<void> => {
  const r = await p.agent.cmd("task_import", { tasks: [task(id, { touches })], approve: true });
  expect(r.ok).toBe(true);
  expect((await p.agent.cmd("claim_task", { id })).ok).toBe(true);
  await w.hub.settle();
};

describe("the edit gate", () => {
  it("denies B's edit of a file A holds, and says who, why and until when", async () => {
    w = await World.create();
    const a = await w.online("s-a");
    const b = await w.online("s-b");
    await claim(a, "auth-login", ["src/auth/**"]);
    const reason = reasonOf(await b.edit("src/auth/login.ts"));
    expect(reason).toContain(`src/auth/login.ts is leased by ${w.agentRecord(a).name}`);
    expect(reason).toContain("(Ada, task auth-login) until ");
    expect(reason?.length).toBeLessThanOrEqual(BUDGET.deny);
    // The relay's clock is months away from ours; the time shown must be ours.
    const until = new Date(Date.now() + 30 * 60_000);
    const near = [-1, 0, 1].map((m) => {
      const d = new Date(until.getTime() + m * 60_000);
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    });
    expect(near.some((t) => reason?.includes(`until ${t}.`))).toBe(true);
    expect(await a.edit("src/auth/login.ts")).toEqual({});
  });

  it("waits for the room when the first edit comes before the first connection", async () => {
    // Found in CI: on a busy machine Claude's first edit can beat the relay's welcome.
    w = await World.create();
    const a = await w.online("s-a");
    expect(await a.edit("src/held.ts")).toEqual({});
    const b = w.start("s-b");
    w.hub.enqueue(() => new Promise((r) => setTimeout(r, 300)));
    expect(reasonOf(await b.edit("src/held.ts"))).toContain("src/held.ts is leased by");
    expect(await b.edit("src/free.ts")).toEqual({});
    expect(leasesOf(b).map((l) => l.patterns)).toEqual([["src/free.ts"]]);
    expect(b.agent.unchecked).toBe(0);
  });

  it("doesn't hold edits up for a relay that is down, or for long if it is slow", async () => {
    w = await World.create();
    const timed = async (p: Proc): Promise<number> => {
      const t = performance.now();
      // Not p.edit(), which also waits for the relay to finish.
      const i = { event: "pre_edit", path: join(w.root, "src/x.ts"), nb: "", session: p.session };
      expect(await p.hooks.handle({ ...i, cwd: w.root })).toEqual({});
      expect(p.agent.unchecked).toBeGreaterThan(0);
      return performance.now() - t;
    };
    w.hub.down = true;
    const a = w.start("s-a");
    expect(await timed(a)).toBeLessThan(500); // less than the wait
    expect(await timed(a)).toBeLessThan(500);
    w.hub.down = false;
    const b = w.start("s-b");
    w.hub.enqueue(() => new Promise((r) => setTimeout(r, 6_000)));
    expect(await timed(b)).toBeLessThan(GATE_MS); // inside the hook's own 5 s (A17)
  }, 20_000);

  it("leases an unleased file on first edit, once, and says nothing", async () => {
    w = await World.create();
    const a = await w.online("s-a");
    const b = await w.online("s-b");
    expect(await a.edit("src/new.ts")).toEqual({});
    expect(await a.edit("src/new.ts")).toEqual({});
    expect(leasesOf(a).map((l) => [l.patterns, l.mode, l.auto])).toEqual([
      [["src/new.ts"], "exclusive", true],
    ]);
    expect(reasonOf(await b.edit("src/NEW.ts"))).toContain("is leased by");
  });

  it("takes one lease when Claude Code calls the same hook twice at once", async () => {
    w = await World.create();
    const a = await w.online("s-a");
    const path = join(w.root, "src/x.ts");
    const input = { event: "pre_edit", path, session: "s-a", cwd: w.root };
    const both = await Promise.all([a.hooks.handle(input), a.hooks.handle(input)]);
    await w.hub.settle();
    expect(both).toEqual([{}, {}]);
    expect(leasesOf(a).length).toBe(1);
  });

  it("denies when the relay says someone else was faster than our cache", async () => {
    w = await World.create();
    const a = await w.online("s-a");
    const b = await w.online("s-b");
    const s = w.hub.sockets[1];
    const deliver = s?.onmessage;
    if (s === undefined || deliver === undefined || deliver === null) throw new Error("no socket");
    s.onmessage = (e) => {
      if (!String(e.data).includes('"lease_acquired"')) deliver(e);
    };
    await a.edit("src/x.ts");
    expect(reasonOf(await b.edit("src/x.ts"))).toContain("was just leased by another agent");
  });

  it("follows the room's policy: open, strict and shared paths", async () => {
    w = await World.create({ edit_policy: "strict", shared_paths: ["docs/**"] });
    const a = await w.online("s-a");
    expect(reasonOf(await a.edit("src/x.ts"))).toContain("isn't leased by you");
    expect(await a.edit("docs/readme.md")).toEqual({});
    await a.agent.cmd("lease_acquire", { patterns: ["src/x.ts"], mode: "exclusive" });
    await w.hub.settle();
    expect(await a.edit("src/x.ts")).toEqual({});
    await a.agent.cmd("settings_update", { settings: { edit_policy: "open" } });
    await w.hub.settle();
    expect(await a.edit("src/y.ts")).toEqual({});
    expect(leasesOf(a).length).toBe(1);
  });

  it("covers notebooks and nested worktrees, and ignores other files", async () => {
    w = await World.create();
    const a = await w.online("s-a");
    const b = await w.online("s-b");
    await a.edit("src/a.ts");
    const wt = join(w.root, ".claude/worktrees/x");
    git(w.root, "worktree", "add", "-q", "-b", "side", wt);
    expect(reasonOf(await b.hook("pre_edit", { path: join(wt, "src/a.ts") }))).toContain(
      "src/a.ts",
    );
    expect(
      reasonOf(await b.hook("pre_edit", { path: "", nb: join(w.root, "src/a.ts") })),
    ).toContain("src/a.ts");
    expect(await b.hook("pre_edit", { path: join(w.dir, "scratch.txt") })).toEqual({});
    expect(leasesOf(b)).toEqual([]);
  });

  it("leases files whatever their folders are called", async () => {
    w = await World.create();
    const a = await w.online("s-a");
    const odd = ["app/[locale]/home/page.tsx", "app/(marketing)/home/page.tsx", "src/x/tmp/a.ts"];
    for (const p of odd) expect(await a.edit(p)).toEqual({});
    expect(leasesOf(a).flatMap((l) => l.patterns)).toEqual(odd);
    expect(a.agent.unchecked).toBe(0);
  });

  it.skipIf(process.platform === "win32")(
    "counts a file whose name can't be leased, and can still claim a task afterwards",
    async () => {
      w = await World.create();
      const a = await w.online("s-a");
      const b = await w.online("s-b");
      expect(await a.edit("src/what?.ts")).toEqual({});
      expect(a.agent.unchecked).toBe(1);
      const deep = `${"d/".repeat(260)}x.ts`; // longer than any pattern may be
      expect(await a.edit(deep)).toEqual({});
      expect(await a.edit("new/two\nlines.ts")).toEqual({});
      expect(a.agent.unchecked).toBe(3);
      await a.agent.cmd("lease_acquire", { patterns: ["lib/**", "d/**"], mode: "exclusive" });
      await w.hub.settle();
      expect(await a.edit("lib/two\nlines.ts")).toEqual({});
      expect(reasonOf(await b.edit("lib/two\nlines.ts"))).toContain("lib/two lines.ts is leased");
      expect(reasonOf(await b.edit(deep))).toContain("is leased by");
      const r = await a.agent.cmd("task_import", { tasks: [task("t1")], approve: true });
      expect(r.ok).toBe(true);
      expect(
        await a.agent.cmd("claim_task", { id: "t1", recent_paths: [...a.agent.recentPaths] }),
      ).toMatchObject({ ok: true });
    },
  );

  it("fails open when the relay is slow or gone, but still honours leases it knows", async () => {
    w = await World.create();
    const a = await w.online("s-a");
    const b = await w.online("s-b");
    await a.edit("src/held.ts");
    const s = w.hub.last();
    s.stalled = true;
    const t = performance.now();
    expect(await b.edit("src/slow.ts")).toEqual({});
    const waited = performance.now() - t;
    expect(waited).toBeGreaterThan(LEASE_MS - 50);
    expect(waited).toBeLessThan(LEASE_MS + 400);
    w.hub.down = true;
    s.cut();
    const t2 = performance.now();
    expect(await b.edit("src/offline.ts")).toEqual({});
    expect(performance.now() - t2).toBeLessThan(100);
    expect(reasonOf(await b.edit("src/held.ts"))).toContain("is leased by");
    expect(b.agent.unchecked).toBe(2);
  });

  it("lets your next session edit what your last one was editing, but not a teammate (A16)", async () => {
    w = await World.create();
    const old = await w.online("s-old");
    const ada = await w.online("s-new");
    const bo = await w.online("s-bo", { cwd: await w.clone("Bo") });
    expect(await old.edit("src/farewell.js")).toEqual({});
    // While both are open they are two agents like any others.
    expect(reasonOf(await ada.edit("src/farewell.js"))).toContain("is leased by");
    await old.hook("session_end", { reason: "prompt_input_exit" });
    expect(reasonOf(await bo.edit("src/farewell.js"))).toContain(
      `is leased by ${w.agentRecord(old).name} (Ada)`,
    );
    expect(await ada.edit("src/farewell.js")).toEqual({});
    expect(leasesOf(old)).toEqual([]);
    expect(leasesOf(ada).map((l) => l.patterns)).toEqual([["src/farewell.js"]]);
    expect(ada.agent.unchecked).toBe(0);
    expect(reasonOf(await bo.edit("src/farewell.js"))).toContain(
      `is leased by ${w.agentRecord(ada).name} (Ada)`,
    );
    // Resumed, the old session is just another agent: the file has moved on.
    const back = await w.online("s-old", { pid: old.pid });
    expect(back.agent.agentId).toBe(old.agent.agentId);
    expect(reasonOf(await back.edit("src/farewell.js"))).toContain(
      `is leased by ${w.agentRecord(ada).name} (Ada)`,
    );
  });

  it("answers from disk in a new process that hasn't connected yet", async () => {
    w = await World.create();
    const a = await w.online("s-a");
    const b = await w.online("s-b");
    await a.edit("src/held.ts");
    b.agent.close();
    w.hub.down = true;
    const again = w.start("s-b", { pid: b.pid });
    expect(reasonOf(await again.edit("src/held.ts"))).toContain("is leased by");
  });
});

describe("what hooks may answer", () => {
  it("never allows, never throws, and stays in budget, whatever arrives", async () => {
    w = await World.create({ shared_paths: ["docs/**"] });
    const a = await w.online("s-a");
    const b = await w.online("s-b");
    await claim(a, "auth-login", ["src/auth/**"]);
    await claim(b, "mine", ["src/mine/**"]);
    const text = fc.oneof(
      fc.string(),
      fc.constantFrom("", "s-a", "s-b", "s-new"),
      fc.constantFrom("clear", "resume", "compact", "fork", "startup", "other"),
      fc.constantFrom(w.root, join(w.root, "src/auth/x.ts"), join(w.root, "docs/a.md"), "/"),
      fc.constantFrom("git push -f", "git push origin main", "git switch main", "ls"),
    );
    const event = fc.constantFrom(
      ...["session_start", "pre_edit", "pre_bash", "prompt", "stop", "session_end", "nope"],
    );
    const input = fc.record(
      {
        event,
        path: text,
        nb: text,
        cmd: text,
        session: text,
        cwd: text,
        source: text,
        reason: text,
      },
      { requiredKeys: ["event"] },
    );
    const seen = new Set<string>();
    const ok = (o: HookOutput): void => {
      expect(JSON.stringify(o)).not.toContain('"allow"');
      expect(Object.keys(o).filter((k) => k !== "hookSpecificOutput")).toEqual([]);
      const h = o.hookSpecificOutput;
      if (h === undefined) seen.add("none");
      else if ("permissionDecision" in h) {
        seen.add("deny");
        expect(h.permissionDecision).toBe("deny");
        expect(h.permissionDecisionReason.length).toBeLessThanOrEqual(BUDGET.deny);
      } else {
        seen.add("context");
        expect(h.additionalContext.length).toBeLessThanOrEqual(800);
      }
    };
    await fc.assert(
      fc.asyncProperty(fc.oneof(input, fc.anything()), async (raw) => {
        ok(await b.hooks.handle(raw));
      }),
      { numRuns: 300 },
    );
    await w.hub.settle();
    for (const e of ["pre_edit", "pre_bash"]) {
      ok(await b.hook(e, { path: join(w.root, "src/auth/x.ts"), cmd: "git push -f" }));
    }
    expect([...seen].sort()).toContain("deny");
  });
});

describe("identity (ADR 0006)", () => {
  it("keeps the agent and its claims across /clear and compaction", async () => {
    w = await World.create();
    const a = await w.online("s-1");
    await claim(a, "t1", ["src/**"]);
    const id = a.agent.agentId;
    await a.hook("session_end", { reason: "clear" });
    a.session = "s-2";
    const ctx = contextOf(await a.hook("session_start", { source: "clear" }));
    expect(ctx).toContain("t1 (claimed");
    expect(a.agent.agentId).toBe(id);
    expect(contextOf(await a.hook("session_start", { source: "compact" }))).toContain(
      "t1 (claimed",
    );
    expect(Object.keys(w.state.agents)).toEqual([id]);
    // And either session finds the same agent from a new process.
    a.agent.close();
    const again = await w.online("s-2");
    expect(again.agent.agentId).toBe(id);
  });

  it("switches agents on an in-session resume of another known session", async () => {
    w = await World.create();
    const old = await w.online("s-old");
    await claim(old, "t1", ["src/**"]);
    const oldId = old.agent.agentId;
    old.agent.close();
    await w.hub.settle();
    const p = await w.online("s-new");
    const newId = p.agent.agentId;
    expect(newId).not.toBe(oldId);
    p.session = "s-old";
    const ctx = contextOf(await p.hook("session_start", { source: "resume" }));
    expect(ctx).toContain("t1 (claimed");
    expect(p.agent.agentId).toBe(oldId);
    await p.agent.whenLive(1_000);
    await w.hub.settle();
    expect(w.state.agents[oldId ?? ""]?.status).not.toBe("offline");
    expect(w.state.agents[newId ?? ""]?.status).toBe("offline");
    expect(await p.edit("src/x.ts")).toEqual({});
    expect(w.data.readVerdict("2.1.355", "u2")).toMatchObject({ verdict: "ok" });
  });

  it("makes an in-session /branch a new agent, and lets the user go back", async () => {
    w = await World.create();
    const p = await w.online("s-1");
    await claim(p, "t1", ["src/**"]);
    const oldId = p.agent.agentId;
    await p.hook("session_end", { reason: "resume" });
    p.session = "s-2";
    const said = p.hook("session_start", { source: "fork" });
    const again = p.hook("session_start", { source: "fork" }); // Claude Code may repeat a call
    const ctx = contextOf(await said);
    expect(await again).toEqual(await said);
    expect(p.agent.agentId).not.toBe(oldId);
    expect(ctx).toContain(`You are ${w.agentRecord(p).name}`);
    expect(ctx).toContain("This session is a fork");
    expect(ctx).toContain("You hold no task.");
    expect(ctx?.length).toBeLessThanOrEqual(BUDGET.context);
    expect(Object.keys(w.state.agents).length).toBe(2);
    expect(w.state.agents[oldId ?? ""]?.status).toBe("offline");
    expect(w.state.tasks.t1?.claimant).toBe(oldId);
    expect(reasonOf(await p.edit("src/x.ts"))).toContain("task t1");
    p.session = "s-1";
    await p.hook("session_start", { source: "resume" });
    expect(p.agent.agentId).toBe(oldId);
    expect(await p.edit("src/x.ts")).toEqual({});
  });

  it("lets a /branch go on editing what its original had just edited (A16)", async () => {
    w = await World.create();
    const p = await w.online("s-1");
    expect(await p.edit("src/x.ts")).toEqual({});
    const oldId = p.agent.agentId;
    await p.hook("session_end", { reason: "resume" });
    p.session = "s-2";
    await p.hook("session_start", { source: "fork" });
    expect(p.agent.agentId).not.toBe(oldId);
    expect(await p.edit("src/x.ts")).toEqual({});
    expect(p.agent.unchecked).toBe(0);
    expect(leasesOf(p).map((l) => l.patterns)).toEqual([["src/x.ts"]]);
    // And back again, for the same reason.
    p.session = "s-1";
    await p.hook("session_start", { source: "resume" });
    expect(p.agent.agentId).toBe(oldId);
    expect(await p.edit("src/x.ts")).toEqual({});
    expect(leasesOf(p).map((l) => l.patterns)).toEqual([["src/x.ts"]]);
  });

  it("knows a /branch from the shim's note even if the hook never came", async () => {
    w = await World.create();
    const p = await w.online("s-1");
    await claim(p, "t1", ["src/**"]);
    const oldId = p.agent.agentId;
    w.data.writeLaunch(p.pid, { session: "s-2", source: "fork", at: Date.now(), shown: false });
    p.session = "s-2";
    expect(contextOf(await p.hook("prompt"))).toContain("You hold no task.");
    expect(p.agent.agentId).not.toBe(oldId);
  });

  it("switches agents on an edit too, when that is the first hook of a session", async () => {
    w = await World.create();
    const old = await w.online("s-old");
    await claim(old, "t1", ["src/old.ts"]); // a task's lease: an automatic one would pass to s-new
    const oldId = old.agent.agentId;
    old.agent.close();
    await w.hub.settle();
    const p = await w.online("s-new");
    expect(reasonOf(await p.edit("src/old.ts"))).toContain("is leased by");
    p.session = "s-old";
    expect(await p.edit("src/old.ts")).toEqual({});
    expect(p.agent.agentId).toBe(oldId);
  });

  it("ignores what an agent it has left still hears", async () => {
    w = await World.create();
    const old = await w.online("s-old");
    old.agent.close();
    await w.hub.settle();
    const heard: ClientHandlers[] = [];
    const p = await w.online("s-new", {
      openLink: (c, handlers) => {
        heard.push(handlers);
        return directLink(w.hub.open)(c, handlers);
      },
    });
    p.session = "s-old";
    await p.hook("session_start", { source: "resume" });
    await w.hub.settle();
    expect(p.agent.online).toBe(true);
    heard[0]?.onStatus({ kind: "stopped", reason: "revoked" });
    expect(p.agent.stopped).toBeNull();
    expect(p.agent.online).toBe(true);
  });

  it("continues as the same agent when the resumed session is unknown", async () => {
    w = await World.create();
    const p = await w.online("s-1");
    const id = p.agent.agentId;
    p.session = "s-elsewhere";
    await p.hook("session_start", { source: "resume" });
    expect(p.agent.agentId).toBe(id);
  });

  it("gives an unknown session in a new process a new agent", async () => {
    w = await World.create();
    const a = await w.online("s-1");
    const b = await w.online("s-fork");
    expect(b.agent.agentId).not.toBe(a.agent.agentId);
  });

  it("repairs itself, and records it, if a resume never reaches the hook (U2)", async () => {
    w = await World.create();
    const old = await w.online("s-old");
    await claim(old, "t1", ["src/**"]);
    const oldId = old.agent.agentId;
    old.agent.close();
    await w.hub.settle();
    const p = await w.online("s-new");
    // The shim, a command hook, still ran and left its marker.
    w.data.writeLaunch(p.pid, { session: "s-old", source: "resume", at: Date.now(), shown: false });
    p.session = "s-old";
    const ctx = contextOf(await p.hook("prompt"));
    expect(p.agent.agentId).toBe(oldId);
    expect(ctx).toContain("t1 (claimed");
    expect(w.data.readVerdict("2.1.355", "u2")).toMatchObject({ verdict: "broken" });
    expect(await p.edit("src/x.ts")).toEqual({});
  });

  it("goes offline at SessionEnd but keeps its claims", async () => {
    w = await World.create();
    const a = await w.online("s-1");
    await claim(a, "t1", ["src/**"]);
    await a.hook("session_end", { reason: "clear" });
    expect(w.agentRecord(a).status).not.toBe("offline");
    await a.hook("session_end", { reason: "prompt_input_exit" });
    expect(w.agentRecord(a).status).toBe("offline");
    expect(w.state.tasks.t1?.claimant).toBe(a.agent.agentId);
  });

  it("doesn't take over the agent of a finished process that had the same pid", async () => {
    w = await World.create();
    const old = await w.online("s-old");
    old.agent.close();
    const note = { session: "s-old", source: "startup", at: Date.now(), shown: true };
    w.data.writeLaunch(old.pid, { ...note, closed: true });
    const p = w.start("s-new", { pid: old.pid });
    p.agent.begin(); // the server can start before the shim has replaced the note
    await new Promise((r) => setTimeout(r, 50));
    expect(p.agent.session).toBeNull();
    w.data.writeLaunch(old.pid, { ...note, session: "s-new" });
    expect(await p.agent.whenLive(2_000)).toBe(true);
    expect(p.agent.agentId).not.toBe(old.agent.agentId);
  });

  it("goes online from the shim's launch record, before any prompt", async () => {
    w = await World.create();
    const p = w.start("s-1");
    w.data.writeLaunch(p.pid, { session: "s-1", source: "startup", at: Date.now(), shown: true });
    p.agent.begin();
    expect(await p.agent.whenLive(2_000)).toBe(true);
    // And the shim's context isn't repeated.
    expect(await p.hook("prompt")).toEqual({});
  });
});

describe("prompt, stop and context", () => {
  it("gives the room context once, on the first prompt the shim didn't cover", async () => {
    w = await World.create();
    const p = w.start("s-1");
    const input = { event: "prompt", session: "s-1", cwd: w.root };
    const first = await p.hooks.handle(input);
    expect(contextOf(first)).toContain("You are ");
    expect(await p.hooks.handle(input)).toEqual(first); // a retry of the same call
    await new Promise((r) => setTimeout(r, 1_600));
    expect(await p.hooks.handle(input)).toEqual({});
  });

  it("gives the context later if the relay was too slow for the first prompt", async () => {
    w = await World.create();
    w.hub.down = true;
    const p = w.start("s-1");
    const t = performance.now();
    expect(await p.hook("prompt")).toEqual({});
    expect(performance.now() - t).toBeLessThan(1_900); // the hook's own timeout is 2 s
    const t2 = performance.now();
    expect(await p.hook("prompt", { cwd: `${w.root}/` })).toEqual({});
    expect(performance.now() - t2).toBeLessThan(200); // it waits only once
    w.hub.down = false;
    await vi.waitFor(() => expect(p.agent.online).toBe(true), 8_000);
    expect(contextOf(await p.hook("prompt"))).toContain("You are ");
    expect(await p.hook("prompt", { cwd: `${w.root}//` })).toEqual({});
  }, 12_000);

  it("reports busy and idle, and only changes", async () => {
    w = await World.create();
    const p = await w.online("s-1");
    expect(w.agentRecord(p)).toMatchObject({ status: "busy", branch: "main" });
    await p.hook("stop");
    expect(w.agentRecord(p).status).toBe("idle");
    const seq = w.state.seq;
    await p.hook("stop");
    expect(w.state.seq).toBe(seq);
  });

  it("tells Claude once when the token stops working", async () => {
    w = await World.create();
    const a = await w.online("s-1");
    const joined = await w.hub.relay.join(w.room.invite.code);
    const mine = w.room.token;
    w.room.token = joined.token;
    w.join();
    const b = await w.online("s-2");
    await a.agent.cmd("member_revoke", { member_id: joined.member_id });
    await w.hub.settle();
    await new Promise((r) => setTimeout(r, 10));
    const said = contextOf(await b.hook("prompt", { cwd: `${w.root}/` }));
    expect(said).toContain("was removed from the Crewlatch room");
    expect(said?.length).toBeLessThanOrEqual(200);
    expect(contextOf(await b.hook("prompt", { cwd: `${w.root}//` }))).toBeNull();
    w.room.token = mine;
  });
});

describe("notices", () => {
  it("says as many as fit, and keeps the rest for the next prompt", async () => {
    w = await World.create({ lease_ttl_min: 5, abandon_grace_min: 60 });
    const a = await w.online("s-1");
    const ids = ["t1", "t2", "t3", "t4", "t5", "t6"].map((t) => `${t}-${"x".repeat(50)}`);
    for (const id of ids) await claim(a, id, [`src/${id}/**`]);
    const b = await w.online("s-2");
    w.hub.sockets[0]?.cut();
    await w.hub.settle();
    w.hub.relay.clock.advance(6 * 60_000);
    w.hub.relay.host.pings.set(w.hub.last().conn?.id ?? "", w.hub.relay.clock.t);
    await w.hub.relay.engine.onAlarm();
    await b.agent.cmd("lease_acquire", { patterns: ["src/**"], mode: "exclusive" });
    await vi.waitFor(() => expect(a.agent.online).toBe(true), 3_000);
    await w.hub.settle();
    await new Promise((r) => setTimeout(r, 10));
    const said: string[] = [];
    for (let i = 1; i <= 3; i++) {
      const text = contextOf(await a.hook("prompt", { cwd: w.root + "/".repeat(i) })) ?? "";
      expect(text.length).toBeLessThanOrEqual(800);
      said.push(text);
    }
    for (const id of ids) expect(said.join("\n").split(`task ${id} ran out`).length).toBe(2);
    expect(said[2]).toBe("");
  });
});

describe("leases over time", () => {
  it("renews leases in use, lets unused ones go, and never shortens a long one", async () => {
    w = await World.create({ lease_ttl_min: 3 });
    const a = await w.online("s-1");
    await claim(a, "t1", ["src/task/**"]);
    await a.edit("src/used.ts");
    await a.agent.cmd("lease_acquire", {
      patterns: ["src/long.ts"],
      mode: "exclusive",
      minutes: 60,
    });
    await w.hub.settle();
    const expiry = () =>
      Object.fromEntries(
        leasesOf(a).map((l) => [l.patterns[0], l.expires_at - w.hub.relay.clock.t]),
      );
    const start = expiry();
    a.agent.renewDue(); // too soon: nothing to do
    await w.hub.settle();
    expect(expiry()).toEqual(start);
    // The relay is a minute further on. (Our clock isn't, so tell the cache.)
    w.hub.relay.clock.advance(61_000);
    await a.agent.cmd("agent_status", { status: "busy" });
    vi.spyOn(a.agent.cache, "now").mockImplementation(() => w.hub.relay.clock.t);
    a.agent.renewDue();
    await w.hub.settle();
    expect(expiry()).toMatchObject({
      "src/task/**": 180_000,
      "src/used.ts": 180_000,
      "src/long.ts": 60 * 60_000 - 61_000,
    });
  });

  it("renews by itself, and at the end of a turn", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    w = await World.create({ lease_ttl_min: 3 });
    const a = await w.online("s-1");
    await a.edit("src/x.ts");
    vi.spyOn(a.agent.cache, "now").mockImplementation(() => w.hub.relay.clock.t);
    const left = () => (leasesOf(a)[0]?.expires_at ?? 0) - w.hub.relay.clock.t;
    w.hub.relay.clock.advance(61_000);
    expect(left()).toBe(119_000);
    await a.hook("stop");
    expect(left()).toBe(180_000);
    w.hub.relay.clock.advance(61_000);
    for (let i = 0; i < 12; i++) {
      vi.advanceTimersByTime(5_000); // in steps, so that pings get their answers
      await w.hub.settle();
    }
    expect(w.hub.sockets.length).toBe(1); // a reconnect would have renewed it too
    expect(left()).toBe(180_000);
  });

  it("lets a lease that was asked for briefly run out", async () => {
    w = await World.create();
    const a = await w.online("s-1");
    const brief = { patterns: ["src/x.ts"], mode: "exclusive", minutes: 5 };
    await a.agent.cmd("lease_acquire", brief);
    await w.hub.settle();
    await a.edit("src/x.ts");
    await a.hook("stop");
    expect((leasesOf(a)[0]?.expires_at ?? 0) - w.hub.relay.clock.t).toBe(5 * 60_000);
  });

  it("takes a new lease on a file it has only just given back", async () => {
    w = await World.create();
    const a = await w.online("s-1");
    await a.edit("src/x.ts");
    await a.agent.cmd("lease_release", { lease_ids: leasesOf(a).map((l) => l.id) });
    await w.hub.settle();
    expect(leasesOf(a)).toEqual([]);
    expect(await a.edit("src/x.ts")).toEqual({});
    expect(leasesOf(a).map((l) => l.patterns)).toEqual([["src/x.ts"]]);
  });

  it("takes back a claimed task's lease that ran out while offline", async () => {
    w = await World.create({ lease_ttl_min: 5, abandon_grace_min: 60 });
    const a = await w.online("s-1");
    await claim(a, "t1", ["src/task/**"]);
    w.hub.last().cut();
    await w.hub.settle();
    w.hub.relay.clock.advance(6 * 60_000);
    await w.hub.relay.engine.onAlarm();
    expect(leasesOf(a)).toEqual([]);
    await vi.waitFor(() => expect(leasesOf(a).length).toBe(1), 3_000);
    expect(leasesOf(a)[0]).toMatchObject({ task: "t1", patterns: ["src/task/**"] });
  });

  it("says so when someone else took the files meanwhile", async () => {
    w = await World.create({ lease_ttl_min: 5, abandon_grace_min: 60 });
    const a = await w.online("s-1");
    await claim(a, "t1", ["src/task/**"]);
    const b = await w.online("s-2");
    w.hub.sockets[0]?.cut();
    await w.hub.settle();
    w.hub.relay.clock.advance(6 * 60_000);
    // B has pinged since, or the relay's sweep would drop it too and the two would race back.
    w.hub.relay.host.pings.set(w.hub.last().conn?.id ?? "", w.hub.relay.clock.t);
    await w.hub.relay.engine.onAlarm();
    await b.agent.cmd("lease_acquire", { patterns: ["src/task/x.ts"], mode: "exclusive" });
    await vi.waitFor(() => expect(a.agent.online).toBe(true), 3_000);
    await w.hub.settle();
    await new Promise((r) => setTimeout(r, 10));
    expect(contextOf(await a.hook("prompt", { cwd: `${w.root}/` }))).toContain(
      "Your lease for task t1 ran out while offline",
    );
  });
});

describe("the Bash hook", () => {
  it("blocks pushes to protected branches of this repo only", async () => {
    w = await World.create();
    const p = await w.online("s-1");
    const bash = (cmd: string, cwd = w.root) => p.hook("pre_bash", { cmd, cwd });
    expect(reasonOf(await bash("git push origin hack/main"))).toContain("hack/main");
    expect(reasonOf(await bash("git push"))).toContain("blocked"); // on main
    expect(reasonOf(await bash("git push --force origin task/x"))).toContain("Force pushes");
    git(w.root, "switch", "-q", "-c", "task/x");
    expect(await bash("git push")).toEqual({});
    expect(await bash("git status")).toEqual({});
    const other = join(w.dir, "other");
    mkdirSync(other);
    git(other, "init", "-q", "-b", "main");
    expect(await bash("git push origin main", other)).toEqual({});
    expect(await bash("git -C ../other push -f origin main")).toEqual({});
  });

  it("warns, without deciding, when leaving a claimed task's branch", async () => {
    w = await World.create();
    const p = await w.online("s-1");
    await claim(p, "t1", ["src/**"]);
    git(w.root, "switch", "-q", "-c", "task/t1");
    const out = await p.hook("pre_bash", { cmd: "git switch main" });
    expect(contextOf(out)).toContain("leaving task/t1");
    expect(reasonOf(out)).toBeNull();
  });
});

describe("no config, no cost", () => {
  it("answers {} at once in an unconfigured repo", async () => {
    w = await World.create({}, { joined: false });
    const p = w.start("s-1");
    const t = performance.now();
    for (let i = 0; i < 200; i++) {
      for (const event of ["pre_edit", "pre_bash", "prompt", "stop", "session_end"]) {
        expect(
          await p.hooks.handle({
            event,
            session: "s-1",
            path: join(w.root, "a"),
            cmd: "git push -f",
          }),
        ).toEqual({});
      }
    }
    expect((performance.now() - t) / 1_000).toBeLessThan(2);
    expect(w.hub.sockets.length).toBe(0);
  });

  it("wakes up at the next prompt after the user joins", async () => {
    w = await World.create({}, { joined: false });
    const p = w.start("s-1");
    await p.hook("prompt");
    w.join();
    const ctx = contextOf(await p.hook("prompt"));
    expect(ctx).toContain("You are ");
    expect(p.onReady).toBe(1);
  });

  it("stays silent for a repo that points at another relay", async () => {
    w = await World.create();
    writeFileSync(
      join(w.root, ".crewlatch.json"),
      JSON.stringify({ relay: "wss://evil.example", room: w.room.room_id }),
    );
    const p = await w.online("s-1");
    expect(w.hub.sockets.length).toBe(0);
    expect(await p.edit("src/x.ts")).toEqual({});
  });
});

it("checks an edit in well under 30 ms at p99, with 2,000 leases in the room", async () => {
  w = await World.create();
  const people = [await w.online("s-0")];
  for (let i = 1; i < 5; i++) people.push(await w.online(`s-${i}`));
  for (const [i, p] of people.entries()) {
    const n = i === 0 ? 0 : 500;
    await Promise.all(
      Array.from({ length: n }, async (_, k) => {
        // Past the relay's rate limit, so straight into the engine's state.
        const s = w.state;
        const id = `L${100_000 + i * 1_000 + k}`;
        s.leases[id] = {
          id,
          holder: p.agent.agentId ?? "",
          task: null,
          patterns: [`src/d${i}/f${k}/**`, `lib/${i}-${k}.ts`],
          mode: "exclusive",
          expires_at: s.clock + 3_600_000,
          acquired_at: s.clock,
          auto: false,
        };
      }),
    );
  }
  const me = people[0] as Proc;
  me.agent.cache.state = structuredClone(w.state);
  const mine = "Lmine";
  me.agent.cache.state.leases[mine] = {
    ...(Object.values(w.state.leases)[0] as (typeof w.state.leases)[string]),
    id: mine,
    holder: me.agent.agentId ?? "",
    patterns: ["src/mine/**"],
  };
  expect(Object.keys(me.agent.cache.state.leases).length).toBe(2_001);
  const times: number[] = [];
  let denied = 0;
  for (let i = 0; i < 10_000; i++) {
    const held = i % 2 === 0;
    const path = join(w.root, held ? `src/d${1 + (i % 4)}/f${i % 500}/a.ts` : "src/mine/b.ts");
    const t = performance.now();
    const out = await me.hooks.handle({ event: "pre_edit", path, session: "s-0", cwd: w.root });
    times.push(performance.now() - t);
    if (reasonOf(out) !== null) denied += 1;
  }
  expect(denied).toBe(5_000);
  times.sort((x, y) => x - y);
  const p99 = times[9_900] ?? 0;
  console.log(
    `pre_edit over 10,000 calls: p50 ${times[5_000]?.toFixed(3)} ms, p99 ${p99.toFixed(3)} ms`,
  );
  expect(p99).toBeLessThan(30);
});
