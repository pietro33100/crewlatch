// SPDX-License-Identifier: Apache-2.0
// `crewlatch merge` when the rebase stops: the real relay engine, real git, a bare
// origin. After every test: no push was forced, and origin only moved forwards.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { processAlive } from "../../local/src/shim.js";
import { git } from "./support/bench.js";
import { INTEGRATION, Landing } from "./support/landing.js";

let l: Landing;
afterEach(() => {
  vi.unstubAllEnvs();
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
const branch = (repo: string): string => git(repo, "symbolic-ref", "--short", "HEAD");
const messages = () => l.state.messages.map((m) => ({ type: m.type, to: m.to, text: m.text }));

describe("a conflict", () => {
  const conflict = async () => {
    l = await Landing.start([{ id: "api" }, { id: "page" }, { id: "other" }], {
      files: { "shared.ts": "start\n" },
    });
    const bo = await l.join("Bo");
    const before = await l.work(l.ada, "api", { "shared.ts": "from ada\n", "ada.ts": "ada\n" });
    await l.work(bo, "page", { "shared.ts": "from bo\n" });
    expect(await l.merge(bo, "page")).toMatchObject({ code: 0 });
    return { bo, before, r: await l.merge(l.ada, "api") };
  };

  it("is handed to the author, who resolves it and goes on", async () => {
    const { bo, r } = await conflict();
    expect(r.code).toBe(4);
    expect(r.out).toContain(`shared.ts (also changed by page, ${bo.agent.name})`);
    expect(r.out).toMatch(/the merge slot is yours until \d\d:\d\d/);
    expect(l.state.slot.holder).toBe("api");
    const early = await l.merge(l.ada, "api");
    expect(early.code).toBe(4);
    expect(early.out).toContain("still have to be resolved and added:\n  shared.ts\n");
    git(l.repo, "add", "shared.ts"); // with the markers still in it
    const marked = await l.merge(l.ada, "api");
    expect(marked.code).toBe(4);
    expect(marked.out).toContain("still have conflict markers in them:\n  shared.ts\n");
    l.write(l.repo, { "shared.ts": "from both\n" });
    const unstaged = await l.merge(l.ada, "api");
    expect(unstaged.code).toBe(4);
    expect(unstaged.out).toContain("weren't added (git add):\n  shared.ts\n");
    git(l.repo, "add", "shared.ts");
    const done = await l.merge(l.ada, "api");
    expect(done.code, done.out).toBe(0);
    expect(l.show("shared.ts")).toBe("from both");
    expect(l.landed).toEqual(["the plan", "work on page", "work on api"]);
    expect(branch(l.repo)).toBe("task/api");
  });

  it("is bounced with --abort: the branch is back, the slot is free, the other author knows", async () => {
    const { bo, before } = await conflict();
    const r = await l.merge(l.ada, "api", { abort: true });
    expect(r.code, r.out).toBe(0);
    expect(branch(l.repo)).toBe("task/api");
    expect(git(l.repo, "rev-parse", "HEAD")).toBe(before);
    expect(git(l.repo, "status", "--porcelain")).toBe("");
    expect(l.state.slot.holder).toBeNull();
    expect(l.task("api")).toMatchObject({
      status: "claimed",
      note: "rebase conflict in shared.ts",
    });
    expect(messages().at(-1)).toEqual({
      type: "heads_up",
      to: `agent:${bo.agent.name}`,
      text: "api can't be merged: it conflicts with your page in shared.ts, and I couldn't resolve that. What did your change need there?",
    });
    expect(r.out).toContain(`Told ${bo.agent.name}, whose page it conflicts with.`);
    expect(await l.merge(l.ada, "api", { abort: true })).toMatchObject({ code: 0 });
  });

  it("frees the slot when nobody resolves it in time, and can still be finished", async () => {
    const { bo } = await conflict();
    git(bo.repo, "fetch", "-q");
    await l.work(bo, "other", { "other.ts": "other\n" });
    const waiting = l.merge(bo, "other");
    await until(() => l.state.slot.queue.includes("other"), "other is queued");
    await l.pass(11);
    expect(await waiting).toMatchObject({ code: 0 });
    expect(l.task("api").status).toBe("claimed");
    l.write(l.repo, { "shared.ts": "from both\n" });
    git(l.repo, "add", "shared.ts");
    const done = await l.merge(l.ada, "api");
    expect(done.code, done.out).toBe(0);
    expect(l.landed).toEqual(["the plan", "work on page", "work on other", "work on api"]);
  });

  it("gives the author the slot's whole time, however long the merge took to get there", async () => {
    await conflict();
    expect(await l.merge(l.ada, "api", { abort: true })).toMatchObject({ code: 0 });
    const { clock } = l.hub.relay;
    const out = (line: string): void => {
      if (line.startsWith("Rebasing onto")) clock.advance(5 * 60_000);
    };
    const r = await l.merging(l.ada, "api", {}, { out }).done;
    expect(r.code).toBe(4);
    expect(l.state.slot).toMatchObject({ holder: "api", expires_at: clock.t + 10 * 60_000 });
  });

  it("doesn't put away what someone changes at the last moment", async () => {
    l = await Landing.start([{ id: "api" }], { files: { "a.ts": "start\n" } });
    await l.work(l.ada, "api", { "a.ts": "ada\n" });
    git(l.repo, "config", "rebase.autoStash", "true");
    const bo = await l.join("Bo");
    l.write(bo.repo, { "b.ts": "b\n" });
    l.commit(bo.repo, "outside the flow");
    git(bo.repo, "push", "-q", "origin", INTEGRATION);
    const said: string[] = [];
    const out = (line: string): void => {
      said.push(line);
      if (line.startsWith("Rebasing onto")) l.write(l.repo, { "a.ts": "not committed\n" });
    };
    const r = await l.merging(l.ada, "api", {}, { out }).done;
    expect(r.code).toBe(1);
    expect(said.join("\n")).toContain("The rebase failed. git said:");
    expect(readFileSync(join(l.repo, "a.ts"), "utf8")).toBe("not committed\n");
    expect([branch(l.repo), l.state.slot.holder]).toEqual(["task/api", null]);
    expect(l.landed.at(-1)).toBe("outside the flow");
  });

  it("leaves a rebase alone that isn't its own", async () => {
    l = await Landing.start([{ id: "api" }], { files: { "shared.ts": "start\n" } });
    await l.work(l.ada, "api", { "shared.ts": "ada\n" });
    git(l.repo, "switch", "-q", "-c", "elsewhere", `origin/${INTEGRATION}`);
    l.write(l.repo, { "shared.ts": "elsewhere\n" });
    l.commit(l.repo, "elsewhere");
    git(l.repo, "switch", "-q", "task/api");
    expect(() => git(l.repo, "rebase", "elsewhere")).toThrow();
    for (const abort of [false, true]) {
      const r = await l.merge(l.ada, "api", { abort });
      expect(r.code).toBe(1);
      expect(existsSync(join(l.repo, ".git", "rebase-merge"))).toBe(true);
    }
    expect(l.task("api").status).toBe("claimed");
  });
});

describe("a lockfile", () => {
  const ran = `node -e "require('node:fs').writeFileSync('../script-ran', '')"`;
  const pkg = (deps: Record<string, string>, dev: Record<string, string>): string =>
    `${JSON.stringify(
      {
        name: "app",
        version: "1.0.0",
        dependencies: deps,
        // npm would run these even when it only writes the lockfile.
        scripts: { preinstall: ran, postinstall: ran, prepare: ran, d: "4", e: "5" },
        devDependencies: dev,
      },
      null,
      2,
    )}\n`;
  const lib = (name: string) => `${JSON.stringify({ name, version: "1.0.0" })}\n`;
  const npm = async (repo: string): Promise<void> => {
    const { regenerate } = await import("../src/merge/lockfile.js");
    if (!(await regenerate(repo, "package-lock.json", process.platform))) throw new Error("npm");
  };
  const locks = async (extra: Record<string, string>) => {
    await prepared(extra);
    return l.merge(l.ada, "api");
  };
  const prepared = async (extra: Record<string, string>) => {
    const base = { "libs/a/package.json": lib("a"), "libs/b/package.json": lib("b") };
    l = await Landing.start([{ id: "api" }, { id: "page" }], {
      files: { ...base, "package.json": pkg({}, {}), ".gitignore": "node_modules\n", ...extra },
    });
    await npm(l.repo);
    l.commit(l.repo, "lock");
    l.git("push", "-q", "origin", INTEGRATION);
    const bo = await l.join("Bo");
    for (const [p, id, body, more] of [
      [l.ada, "api", pkg({ a: "file:libs/a" }, {}), "from ada\n"],
      [bo, "page", pkg({}, { b: "file:libs/b" }), "from bo\n"],
    ] as const) {
      await p.ok("claim_task", { id });
      git(p.repo, "fetch", "-q");
      git(p.repo, "switch", "-q", "-c", `task/${id}`, `origin/${INTEGRATION}`);
      const also = Object.fromEntries(Object.keys(extra).map((f) => [f, more]));
      l.write(p.repo, { "package.json": body, ...also });
      await npm(p.repo);
      l.commit(p.repo, `work on ${id}`);
    }
    expect(await l.merge(bo, "page")).toMatchObject({ code: 0 });
  };
  /**
   * An npm that hangs, and that no polite request ends. Its process id is in the file. It ends
   * after two minutes, for a test run that is cut short.
   */
  const hanging = (): string => {
    const [bin, pid] = [join(l.dir, "bin"), join(l.dir, "npm-pid")];
    mkdirSync(bin);
    const text = `process.on("SIGTERM", () => {});
      require("node:fs").writeFileSync(${JSON.stringify(pid)}, String(process.pid));
      setTimeout(() => {}, 120_000);`;
    writeFileSync(join(bin, "hang.cjs"), text);
    writeFileSync(join(bin, "npm.cmd"), '@node "%~dp0hang.cjs"\r\n');
    writeFileSync(join(bin, "npm"), '#!/bin/sh\nexec node "$(dirname -- "$0")/hang.cjs"\n');
    chmodSync(join(bin, "npm"), 0o755);
    vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
    return pid;
  };
  const gone = async (pid: string): Promise<void> => {
    const n = Number(readFileSync(pid, "utf8"));
    expect(n).toBeGreaterThan(1);
    await vi.waitFor(() => expect(processAlive(n)).toBe(false), 5_000);
  };
  const both = (): void => {
    const lock = JSON.parse(l.show("package-lock.json")) as { packages: Record<string, unknown> };
    expect(Object.keys(lock.packages)).toEqual(expect.arrayContaining(["libs/a", "libs/b"]));
  };

  it("is written again by its package manager when only that conflicts", async () => {
    const r = await locks({});
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("Wrote package-lock.json again");
    both();
    expect(existsSync(join(l.dir, "script-ran"))).toBe(false);
  }, 60_000);

  it("is left for the merge when something else conflicts too", async () => {
    const r = await locks({ "shared.ts": "start\n" });
    expect(r.code, r.out).toBe(4);
    expect(r.out).toContain("Leave this one alone");
    l.write(l.repo, { "shared.ts": "from both\n" });
    git(l.repo, "add", "shared.ts");
    const done = await l.merge(l.ada, "api");
    expect(done.code, done.out).toBe(0);
    both();
  }, 60_000);

  it("isn't waited for without end", async () => {
    l = await Landing.start([], { files: { "package.json": "{}\n" } });
    const pid = hanging();
    const { regenerate } = await import("../src/merge/lockfile.js");
    const o = { ms: 4_000, graceMs: 200 }; // Node has to have started by then
    const r = await regenerate(l.repo, "package-lock.json", process.platform, o);
    expect(r).toBe(false);
    await gone(pid);
  });

  it("doesn't keep a merge from being stopped, and can be written later", async () => {
    await prepared({});
    const pid = hanging();
    const m = l.merging(l.ada, "api");
    await until(() => existsSync(pid) && readFileSync(pid, "utf8") !== "", "npm started");
    l.interrupt();
    expect(await m.done).toMatchObject({ code: 1 });
    expect(m.r.out).toContain("Stopped.");
    expect(l.state.slot.holder).toBeNull();
    await gone(pid);
    vi.unstubAllEnvs();
    const done = await l.merge(l.ada, "api");
    expect(done.code, done.out).toBe(0);
    both();
  }, 60_000);
});
