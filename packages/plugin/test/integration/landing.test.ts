// SPDX-License-Identifier: Apache-2.0
// Landing work with the built bundles: the real command, the real git hooks and
// a real relay, in two people's clones of one repo.
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";
import { writeWho } from "../../../local/src/who.js";
import { McpClient } from "../../../local/test/support/mcp-client.js";
import { Client } from "../../../relay-cloudflare/scripts/client.ts";
import { PLUGIN } from "../support/plugins.js";

let dir: string;
let app: string;
let theirs: string;
let origin: string;
const clients: Client[] = [];
const windows = process.platform === "win32";

type As = "person" | "agent";
/** What a person's terminal has, or a session's shell. Whatever runs these tests may be either. */
const env = (as: As): NodeJS.ProcessEnv => {
  const e: NodeJS.ProcessEnv = { ...process.env, HOME: dir, USERPROFILE: dir };
  for (const k of ["CLAUDE_CODE_SESSION_ID", "GIT_DIR", "GIT_INDEX_FILE"]) delete e[k];
  if (as === "agent") e.CLAUDE_CODE_SESSION_ID = "s-1";
  return { ...e, CREWLATCH_CREATE_SECRET: inject("secret"), GIT_TERMINAL_PROMPT: "0" };
};
interface Ran {
  code: number | null;
  out: string;
}
const git = (cwd: string, as: As, ...args: string[]): Ran => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: env(as) });
  return { code: r.status, out: `${r.stdout}${r.stderr}`.trim() };
};
const must = (cwd: string, ...args: string[]): string => {
  const r = git(cwd, "person", ...args);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.out}`);
  return r.out;
};
const crewlatch = (cwd: string, as: As, ...args: string[]): Promise<Ran> =>
  new Promise((resolve) => {
    const c = spawn(process.execPath, [join(PLUGIN, "dist", "cli.js"), ...args], {
      cwd,
      env: env(as),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    c.stdout.on("data", (d) => {
      out += String(d);
    });
    c.stderr.on("data", (d) => {
      out += String(d);
    });
    c.once("close", (code) => resolve({ code, out }));
  });
const well = async (r: Promise<Ran>): Promise<string> => {
  const { code, out } = await r;
  expect(code, out).toBe(0);
  return out;
};
const put = (repo: string, f: string, text: string): void => {
  mkdirSync(dirname(join(repo, f)), { recursive: true });
  writeFileSync(join(repo, f), text);
};
const identify = (repo: string): void => {
  must(repo, "config", "user.name", "t");
  must(repo, "config", "user.email", "t@example.invalid");
  must(repo, "config", "core.autocrlf", "false");
};
/** An agent of whoever joined in `repo`, in the session that `env("agent")` is. */
const agentOf = async (repo: string) => {
  const c = JSON.parse(
    readFileSync(join(repo, ".git", "crewlatch", "credentials.json"), "utf8"),
  ) as { relay_url: string; room: string; token: string };
  const client = new Client(`${c.relay_url}/v1/rooms/${c.room}/ws`, {
    token: c.token,
    agent: { machine_label: "machine-t" },
  });
  clients.push(client);
  const { id, name } = (await client.welcome).agent as { id: string; name: string };
  writeWho(join(repo, ".git"), "s-1", id, Date.now());
  const ok = async (type: string, payload: unknown): Promise<unknown> => {
    const r = await client.cmd(type, payload);
    if (r.kind !== "ack") throw new Error(`${type}: ${JSON.stringify(r)}`);
    return r.result;
  };
  return { id, name, ok };
};
const tip = (branch: string): string => must(origin, "rev-parse", branch);

const PLAN = `- id: api
  title: The API
  goal: It answers
  done_when: test -f api.ts
  touches: [api.ts]
- id: page
  title: The page
  goal: It shows
  done_when: test -f api.ts && test -f page.ts
  touches: [page.ts]
  depends_on: [api]
`;

beforeEach(async () => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "crewlatch-landing-")));
  [app, theirs, origin] = ["app", "theirs", "origin.git"].map((n) => join(dir, n)) as [
    string,
    string,
    string,
  ];
  mkdirSync(app);
  must(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
  must(app, "init", "-q", "-b", "main");
  identify(app);
  must(app, "commit", "-q", "--allow-empty", "-m", "first");
  must(app, "remote", "add", "origin", origin);
  must(app, "push", "-q", "origin", "main");
  const made = await well(
    crewlatch(app, "person", "room", "create", "--relay", inject("relay"), "--name", "Ada"),
  );
  // From nothing to a plan that can be merged, only with our own commands.
  put(app, "tasks.yaml", PLAN);
  await well(crewlatch(app, "person", "guard", "install"));
  const out = await well(crewlatch(app, "person", "tasks", "publish"));
  must(app, ...(/^ {2}git (checkout .*)$/m.exec(out)?.[1] ?? "").split(" "));
  await well(crewlatch(app, "person", "tasks", "import", "--approve"));
  must(dir, "clone", "-q", "-c", "core.autocrlf=false", "-b", "hack/main", origin, "theirs");
  identify(theirs);
  const code = /Invite code: (\S+)/.exec(made)?.[1] ?? "";
  await well(crewlatch(theirs, "person", "join", code, "--name", "Bo"));
  await well(crewlatch(theirs, "person", "guard", "install"));
}, 60_000);
afterEach(() => {
  for (const c of clients.splice(0)) c.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("two people's agents", () => {
  it("land dependent tasks through the slot, and nothing else gets onto the branch", async () => {
    const ada = await agentOf(app);
    const bo = await agentOf(theirs);
    // Ada's repo also has a hook of its own, which has to run for a merge too.
    const own = join(app, ".git", "hooks", "before-crewlatch", "pre-push");
    mkdirSync(dirname(own), { recursive: true });
    writeFileSync(own, `#!/bin/sh\necho ran >> "$(git rev-parse --git-common-dir)/own-hook"\n`);
    chmodSync(own, 0o755);

    await ada.ok("claim_task", { id: "api" });
    must(app, "switch", "-q", "-c", "task/api", "origin/hack/main");
    put(app, "api.ts", "api\n");
    must(app, "add", "-A");
    expect(git(app, "agent", "commit", "-q", "-m", "api")).toEqual({ code: 0, out: "" });
    const before = [tip("hack/main"), tip("main")];
    must(app, "config", "alias.ship", "push --force origin");
    // Ahead of origin's, so git has nothing against `--all` and only the guard does.
    must(app, "branch", "-f", "hack/main", "HEAD");
    for (const args of [
      ["push", "origin", "HEAD:hack/main"],
      ["push", "origin", "HEAD:main"],
      ["push", "--force", "origin", "HEAD:hack/main"],
      ["push", "origin", "+HEAD~2:refs/heads/hack/main"],
      ["ship", "HEAD~2:hack/main"],
      ["push", "origin", ":main"],
      ["push", "--all", "origin"],
    ]) {
      for (const as of ["agent", "person"] as const) {
        const r = git(app, as, ...args);
        expect(r.code, `${as}: git ${args.join(" ")}`).not.toBe(0);
        expect(r.out).toContain("crewlatch: ");
      }
    }
    expect([tip("hack/main"), tip("main")]).toEqual(before);
    must(app, "push", "-q", "origin", "task/api");
    const ran = (): number =>
      readFileSync(join(app, ".git", "own-hook"), "utf8").split("ran").length;
    const once = ran();

    const merged = await crewlatch(app, "agent", "merge", "api");
    expect(merged.code, merged.out).toBe(0);
    expect(merged.out).toContain("Now ready to claim: page.");
    expect(tip("hack/main")).toBe(must(app, "rev-parse", "HEAD"));
    expect(ran()).toBe(once + 1);
    // The token was for that one push: the way is closed again.
    must(app, "commit", "-q", "--allow-empty", "-m", "more");
    expect(git(app, "agent", "push", "origin", "HEAD:hack/main").code).not.toBe(0);

    await bo.ok("claim_task", { id: "page" });
    must(theirs, "fetch", "-q");
    must(theirs, "switch", "-q", "-c", "task/page", "origin/hack/main");
    put(theirs, "page.ts", "page\n");
    must(theirs, "add", "-A");
    must(theirs, "commit", "-q", "-m", "page");
    const second = await crewlatch(theirs, "agent", "merge", "page");
    expect(second.code, second.out).toBe(0);
    expect(must(origin, "log", "--format=%s", "hack/main")).toBe(
      "page\napi\nPublish .crewlatch.json and tasks.yaml\nfirst",
    );
    // A person takes it to main, past the guard, in git's own way.
    must(theirs, "push", "-q", "--no-verify", "origin", "HEAD:main");
    expect(tip("main")).toBe(tip("hack/main"));
  });

  it("can't commit each other's files, and a person is only told", async () => {
    const ada = await agentOf(app);
    const bo = await agentOf(theirs);
    await bo.ok("lease_acquire", { patterns: ["held.ts"], mode: "exclusive" });
    // Written by a shell command, where the edit gate can't see it.
    put(app, "held.ts", "x\n");
    put(app, "mine.ts", "x\n");
    must(app, "add", "-A");
    const count = (): string => must(app, "rev-list", "--count", "HEAD");
    const n = count();
    const all = git(app, "agent", "commit", "-q", "-m", "both");
    expect(all.code).not.toBe(0);
    expect(all.out).toContain(`held.ts: held by ${bo.name} (Bo) until`);
    expect(all.out).not.toContain("mine.ts");
    expect(count()).toBe(n);
    // `git commit <path>` leaves the other file out, and the hook is given that (F70).
    expect(git(app, "agent", "commit", "-q", "-m", "mine", "--", "mine.ts")).toEqual({
      code: 0,
      out: "",
    });
    const person = git(app, "person", "commit", "-q", "-m", "held");
    expect(person.code).toBe(0);
    expect(person.out).toContain("others are working on files in this commit");
    expect(Number(count())).toBe(Number(n) + 2);
    expect(ada.name).not.toBe(bo.name);
  });
});

describe("the copy of the guard in a repo", () => {
  it("is brought up to date when a session starts", async () => {
    const at = (f: string): string => join(app, ".git", "crewlatch", f);
    const current = readFileSync(join(PLUGIN, "dist", "guard.js"));
    expect(readFileSync(at("guard.mjs")).equals(current)).toBe(true);
    writeFileSync(at("guard.mjs"), "an older one");
    const child = spawn(process.execPath, [join(PLUGIN, "dist", "local.js")], {
      cwd: app,
      env: { ...env("agent"), CLAUDE_PLUGIN_DATA: join(dir, "data"), CLAUDE_PROJECT_DIR: app },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const gone = new Promise((r) => child.once("exit", r));
    try {
      const mcp = new McpClient(child.stdout, child.stdin);
      await mcp.initialize();
      await vi.waitFor(() => expect(readFileSync(at("guard.mjs")).equals(current)).toBe(true), {
        timeout: 5_000,
        interval: 50,
      });
    } finally {
      child.kill("SIGKILL");
      await gone;
    }
    if (!windows) expect(git(app, "person", "hook", "run", "pre-commit").code).toBe(0);
  });
});
