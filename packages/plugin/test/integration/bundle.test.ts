// SPDX-License-Identifier: Apache-2.0
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";
import { DataDir } from "../../../local/src/data.js";
import { writeCredentials } from "../../../local/src/repo.js";
import { LINES } from "../../../local/src/shim.js";
import { WAKE_LINE } from "../../../local/src/wake.js";
import { McpClient } from "../../../local/test/support/mcp-client.js";
import { PLUGIN } from "../support/plugins.js";
import { makeRoom, type TestRoom } from "../support/room.js";

const dist = (name: string): string => join(PLUGIN, "dist", name);
let dir: string;
let repo: string;
let data: DataDir;
let room: TestRoom | undefined;
let children: ChildProcess[];
beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "crewlatch-bundle-")));
  repo = join(dir, "app");
  mkdirSync(repo);
  data = new DataDir(join(dir, "data"));
  children = [];
  git(repo, "init", "-q", "-b", "main");
  git(repo, "commit", "-q", "--allow-empty", "-m", "first");
});
afterEach(async () => {
  room?.close();
  room = undefined;
  for (const c of children) {
    if (c.exitCode === null && c.signalCode === null) {
      const gone = new Promise((r) => c.once("exit", r));
      c.kill("SIGKILL");
      await gone;
    }
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const git = (cwd: string, ...args: string[]): void => {
  const who = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  execFileSync("git", [...who, ...args], { cwd, stdio: "ignore" });
};
const join_ = (r: TestRoom, at = repo): void => {
  writeFileSync(join(at, ".crewlatch.json"), JSON.stringify({ relay: r.relay, room: r.room }));
  writeCredentials(join(at, ".git"), {
    relay_url: r.relay,
    room: r.room,
    member_id: r.member_id,
    token: r.token,
    machine_label: "machine-a",
  });
};

interface Server {
  mcp: McpClient;
  child: ChildProcess;
  stderr: () => string;
  exited: Promise<number | null>;
}
/** Starts dist/local.js the way .mcp.json does. This process plays Claude Code. */
const serve = (): Server => {
  const child = spawn(process.execPath, [dist("local.js")], {
    cwd: repo,
    env: { ...process.env, CLAUDE_PLUGIN_DATA: data.root, CLAUDE_PROJECT_DIR: repo },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  let err = "";
  child.stderr?.on("data", (d) => {
    err += String(d);
  });
  if (child.stdout === null || child.stdin === null) throw new Error("no pipes");
  return {
    child,
    mcp: new McpClient(child.stdout, child.stdin),
    stderr: () => err,
    exited: new Promise((resolve) => child.once("exit", (code) => resolve(code))),
  };
};
/** Runs a command hook the way hooks.json does. */
const hook = (name: string, input: object, pid = process.pid) => {
  const r = spawnSync(process.execPath, [dist(name)], {
    input: JSON.stringify(input),
    encoding: "utf8",
    env: { ...process.env, CLAUDE_PLUGIN_DATA: data.root, CLAUDE_PID: String(pid) },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
/** The Stop waiter, which may stay. `now` says how it ended, or that it is still there. */
const waiter = (session: string) => {
  const c = spawn(process.execPath, [dist("waiter.js")], {
    env: { ...process.env, CLAUDE_PLUGIN_DATA: data.root, CLAUDE_PID: String(process.pid) },
    stdio: ["pipe", "ignore", "pipe"],
  });
  children.push(c);
  let err = "";
  c.stderr?.on("data", (d) => {
    err += String(d);
  });
  c.stdin?.end(JSON.stringify({ session_id: session, cwd: repo }));
  const end = new Promise<{ code: number | null; err: string }>((r) =>
    c.once("close", (code) => r({ code, err })),
  );
  const now = (ms: number) =>
    Promise.race([end, new Promise((r) => setTimeout(r, ms, "still waiting"))]);
  return { end, now };
};
const at = (path: string): Record<string, string> => ({
  path: join(repo, path),
  session: "s-1",
  cwd: repo,
});

describe("dist/local.js", () => {
  it("gates edits against a real relay, over real pipes, from its worker thread", async () => {
    room = await makeRoom();
    join_(room);
    const bo = await room.teammate(["src/held/**"]);
    const s = serve();
    await s.mcp.initialize();
    expect(await s.mcp.tools()).toEqual([
      "room_status",
      "claim_task",
      "task_update",
      "lease",
      "send",
      "inbox",
      "contract",
    ]);
    const context = JSON.stringify(await s.mcp.hook("prompt", { session: "s-1", cwd: repo }));
    expect(context).toContain(bo.name);

    const denied = JSON.stringify(await s.mcp.hook("pre_edit", at("src/held/a.ts")));
    expect(denied).toContain(`src/held/a.ts is leased by ${bo.name} (Bo) until`);
    // An unleased file: allowed, and leased for real. The same call again changes nothing.
    const both = [
      s.mcp.hook("pre_edit", at("src/new.ts")),
      s.mcp.hook("pre_edit", at("src/new.ts")),
    ];
    expect(await Promise.all(both)).toEqual([{}, {}]);
    await vi.waitFor(() =>
      expect(bo.client.events.filter((e) => e.type === "lease_acquired").length).toBe(2),
    );
    expect(
      await bo.client.cmd("lease_acquire", { patterns: ["src/new.ts"], mode: "exclusive" }),
    ).toMatchObject({ kind: "err", code: "conflict" });

    // The end of the session: gone at once, tidily, and the room hears of it.
    const t = performance.now();
    s.child.stdin?.end();
    expect(await s.exited).toBe(0);
    expect(performance.now() - t).toBeLessThan(1_000);
    expect(data.readRun(process.pid)).toBeNull();
    // If the relay missed it, the agent would look online for two minutes more (`staleMs`).
    await vi.waitFor(
      () => expect(JSON.stringify(bo.client.events.at(-1))).toMatch(/agent_(offline|status)/),
      { timeout: 10_000 },
    );
    expect(s.stderr()).toBe("");
  });

  it("wakes an idle session for an urgent message only, within a moment", async () => {
    room = await makeRoom();
    join_(room);
    const bo = await room.teammate(["elsewhere/**"]);
    const s = serve();
    await s.mcp.initialize();
    await s.mcp.hook("prompt", { session: "s-1", cwd: repo, text: "hello" });
    const me = /You are ([a-z-]+)/.exec(await s.mcp.call("room_status"))?.[1];
    await s.mcp.hook("stop", { session: "s-1" });
    const w = waiter("s-1");
    expect(await w.now(800)).toBe("still waiting");
    const send = (text: string, priority: string) =>
      bo.client.cmd("send", { to: `agent:${me}`, type: "question", text, priority });
    await send("no hurry", "normal");
    expect(await w.now(500)).toBe("still waiting");
    const t = performance.now();
    await send("quick, please", "urgent");
    expect(await w.end).toEqual({ code: 2, err: `${WAKE_LINE}\n` });
    expect(performance.now() - t).toBeLessThan(1_000);
    const text = `<task-notification>\n<summary>${WAKE_LINE}</summary>`;
    const told = JSON.stringify(await s.mcp.hook("prompt", { session: "s-1", cwd: repo, text }));
    expect(told.indexOf("quick, please")).toBeGreaterThan(0);
    expect(told.indexOf("quick, please")).toBeLessThan(told.indexOf("no hurry"));
  });

  it("claims a task and shows it in room_status", async () => {
    room = await makeRoom();
    join_(room);
    const spec = { id: "t1", title: "T1", goal: "Do it", done_when: "true", touches: ["src/a/**"] };
    await room.import([spec]);
    const s = serve();
    await s.mcp.initialize();
    expect(await s.mcp.call("claim_task")).toContain(
      "Claimed t1. Its branch couldn't be made here. Before you edit, make task/t1",
    );
    expect(await s.mcp.call("room_status")).toMatch(/Your tasks:\n- t1 /);
  });

  it("stops on SIGTERM, and stays quiet and idle in a repo without Crewlatch", async () => {
    const s = serve();
    await s.mcp.initialize();
    expect(await s.mcp.tools()).toEqual([]);
    expect(await s.mcp.hook("pre_edit", at("a.ts"))).toEqual({});
    expect(existsSync(data.root)).toBe(false);
    s.child.kill("SIGTERM");
    const code = await s.exited;
    if (process.platform !== "win32") expect(code).toBe(0); // Windows just ends it
    expect(s.stderr()).toBe("");
  });

  it("keeps the gate when the relay goes away, and says nothing on stdout but MCP", async () => {
    room = await makeRoom();
    join_({ ...room, relay: "ws://127.0.0.1:1" });
    const s = serve();
    await s.mcp.initialize();
    await s.mcp.hook("prompt", { session: "s-1", cwd: repo });
    const t = performance.now();
    expect(await s.mcp.hook("pre_edit", at("a.ts"))).toEqual({});
    expect(performance.now() - t).toBeLessThan(200);
    expect(
      JSON.stringify(await s.mcp.hook("pre_bash", { ...at(""), cmd: "git push -f" })),
    ).toContain("Force pushes are blocked");
    for (const line of s.mcp.lines) expect(JSON.parse(line)).toMatchObject({ jsonrpc: "2.0" });
  });
});

describe("the command hooks", () => {
  const start = (session: string, source = "startup") => ({
    session_id: session,
    source,
    cwd: repo,
  });

  it("give context at launch, tell a crash from a goodbye, and cost nothing elsewhere", async () => {
    expect(hook("session-start.js", start("s-1"))).toEqual({ code: 0, out: "", err: "" });
    expect(hook("waiter.js", start("s-1"))).toEqual({ code: 0, out: "", err: "" });

    room = await makeRoom();
    join_(room);
    const s = serve();
    await s.mcp.initialize();
    hook("session-start.js", start("s-1")); // the note that brings the agent online
    await s.mcp.hook("prompt", { session: "s-1", cwd: repo });
    await s.mcp.hook("stop", { session: "s-1" });
    const first = waiter("s-1");
    expect(await first.now(800)).toBe("still waiting");
    await s.mcp.hook("prompt", { session: "s-1", cwd: repo, text: "more" });
    expect(await first.end).toEqual({ code: 0, err: "" });
    await s.mcp.hook("stop", { session: "s-1" });
    const second = waiter("s-1");
    expect(await second.now(800)).toBe("still waiting");
    s.child.stdin?.end();
    await s.exited;
    expect(await second.now(1_000)).toEqual({ code: 0, err: "" });
    expect(hook("waiter.js", start("s-1")).code).toBe(0);

    // The next launch of the same session is told who it is.
    const again = hook("session-start.js", start("s-1", "resume"));
    const { hookSpecificOutput: h } = JSON.parse(again.out) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(h.hookEventName).toBe("SessionStart");
    expect(h.additionalContext).toContain("[crewlatch");

    const s2 = serve();
    await s2.mcp.initialize();
    await s2.mcp.hook("prompt", { session: "s-1", cwd: repo });
    s2.child.kill("SIGKILL");
    await s2.exited;
    expect(hook("waiter.js", start("s-1"))).toEqual({ code: 2, out: "", err: `${LINES.dead}\n` });
    expect(hook("waiter.js", start("s-1")).code).toBe(0); // said once
  });

  // Windows has no signals: there, every kill is a SIGKILL.
  describe.skipIf(process.platform === "win32")("when the server is sent a signal", () => {
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const running = async (): Promise<Server> => {
      room = await makeRoom();
      join_(room);
      const s = serve();
      await s.mcp.initialize();
      hook("session-start.js", start("s-1"));
      await s.mcp.hook("prompt", { session: "s-1", cwd: repo });
      return s;
    };

    it("says so after a plain kill, though the server left tidily", async () => {
      const s = await running();
      s.child.kill("SIGTERM");
      expect(await s.exited).toBe(0);
      expect(hook("waiter.js", start("s-1"))).toEqual({
        code: 2,
        out: "",
        err: `${LINES.dead}\n`,
      });
    });

    it("stays quiet when Claude Code closes it: SIGINT, then SIGTERM (F18)", async () => {
      const s = await running();
      s.child.kill("SIGINT");
      await pause(100);
      const t = performance.now();
      s.child.kill("SIGTERM");
      expect(await s.exited).toBe(0);
      expect(performance.now() - t).toBeLessThan(350); // SIGKILL would follow at 400
      expect(hook("waiter.js", start("s-1"))).toEqual({ code: 0, out: "", err: "" });
    });

    it("goes on protecting edits after a SIGINT that nothing follows", async () => {
      const s = await running();
      const bo = await (room as TestRoom).teammate(["src/held/**"]);
      await vi.waitFor(async () =>
        expect(JSON.stringify(await s.mcp.hook("pre_edit", at("src/held/a.ts")))).toContain(
          bo.name,
        ),
      );
      s.child.kill("SIGINT");
      await pause(1_200);
      expect(JSON.stringify(await s.mcp.hook("pre_edit", at("src/held/a.ts")))).toContain(bo.name);
      await s.mcp.hook("stop", { session: "s-1" });
      const w = waiter("s-1");
      expect(await w.now(800)).toBe("still waiting");
      s.child.kill("SIGTERM"); // long after: a kill, not a goodbye
      await s.exited;
      expect(await w.end).toEqual({ code: 2, err: `${LINES.dead}\n` });
    });
  });
});

describe("the crewlatch command", () => {
  const crewlatch = (cwd: string, ...args: string[]) => {
    const env = { ...process.env, CREWLATCH_CREATE_SECRET: inject("secret"), HOME: dir };
    // Through the wrapper people run. A .cmd file needs a shell.
    const windows = process.platform === "win32";
    const bin = join(PLUGIN, "bin", windows ? "crewlatch.cmd" : "crewlatch");
    const r = spawnSync(windows ? `"${bin}"` : bin, args, {
      cwd,
      env: { ...env, USERPROFILE: dir },
      encoding: "utf8",
      shell: windows,
    });
    return { code: r.status, out: r.stdout + r.stderr };
  };

  it("ends quietly when nobody reads its output, as in `| head`", async () => {
    const child = spawn(process.execPath, [dist("cli.js"), "--help"], {
      cwd: repo,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    child.stdout?.destroy();
    let err = "";
    child.stderr?.on("data", (d) => {
      err += String(d);
    });
    await new Promise((r) => child.once("close", r));
    expect(err).toBe("");
  });

  it("creates a room and brings a second clone into it", () => {
    const made = crewlatch(repo, "room", "create", "--relay", inject("relay"), "--name", "Ada");
    expect(made).toMatchObject({ code: 0 });
    const code = /Invite code: (\S+)/.exec(made.out)?.[1] ?? "";
    git(repo, "add", ".crewlatch.json");
    git(repo, "commit", "-q", "-m", "room");
    git(dir, "clone", "-q", repo, "theirs");
    const theirs = join(dir, "theirs");
    expect(crewlatch(theirs, "join", code, "--name", "Bo")).toMatchObject({ code: 0 });
    expect(crewlatch(repo, "invite")).toMatchObject({ code: 0 });
    const creds = readFileSync(join(theirs, ".git", "crewlatch", "credentials.json"), "utf8");
    expect(JSON.parse(creds)).toMatchObject({ relay_url: inject("relay") });
    expect(crewlatch(theirs, "frobnicate").code).toBe(64);
  });
});
