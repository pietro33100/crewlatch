// SPDX-License-Identifier: Apache-2.0
// The command on a bench: a real git repo, the real relay engine behind a fake
// fetch and socket, a home directory of its own, and scripted answers.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EngineRelay } from "../../../local/test/support/engine-relay.js";
import { run } from "../../src/cli.js";
import type { DoctorDeps } from "../../src/doctor/doctor.js";
import type { Io } from "../../src/io.js";

export const RELAY = "ws://127.0.0.1:8787";
export const SECRET = "the-create-secret";

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    "git",
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "-c",
      "core.excludesFile=",
      ...args,
    ],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  ).trim();

export class Bench {
  readonly dir = realpathSync.native(mkdtempSync(join(tmpdir(), "crewlatch-cli-")));
  readonly home = join(this.dir, "home");
  readonly repo = join(this.dir, "app");
  readonly plugin = join(this.dir, "plugin");
  readonly hub = new EngineRelay();
  /** Every request: method, address and headers. */
  readonly requests: Array<{ url: string; auth: string | null; body: unknown }> = [];
  out = "";
  answers: string[] = [];
  asked: string[] = [];
  interactive = false;
  connectMs: number | undefined;
  env: Record<string, string | undefined> = {};
  /** As built from a checkout. Set it to a plain version for what we publish. */
  version = "0.1.0+dev";
  /** Stands in for `claude`: null is a machine without it. */
  claude: ((args: readonly string[], cwd: string) => { ok: boolean; out: string }) | null = null;
  /** Set to make the relay unreachable, or to answer something else. */
  respond: (() => Promise<Response>) | null = null;

  constructor() {
    for (const d of [this.home, this.repo, this.plugin]) mkdirSync(d);
    git(this.repo, "init", "-q", "-b", "main");
    git(this.repo, "commit", "-q", "--allow-empty", "-m", "first");
    this.env = { HOME: this.home, CREWLATCH_CREATE_SECRET: SECRET, PATH: process.env.PATH };
  }

  private readonly fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const auth = new Headers(init?.headers).get("Authorization");
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    this.requests.push({ url, auth, body });
    if (this.respond !== null) return this.respond();
    if (init?.redirect !== "error") throw new Error("a redirect could leak the secret");
    const { pathname } = new URL(url);
    const { engine } = this.hub.relay;
    if (pathname === "/v1/rooms") {
      if (auth !== `Bearer ${SECRET}`) {
        const message = "creating a room needs the relay's create secret";
        return Response.json({ code: "forbidden", message }, { status: 403 });
      }
      const r = await engine.create({ ...body, room_id: "r_cli" });
      return Response.json(r.body, { status: r.status });
    }
    const r = await engine.join(body);
    return Response.json(r.body, { status: r.status });
  };

  io(cwd = this.repo): Io {
    const ask = async (q: string): Promise<string> => {
      this.asked.push(q);
      return this.answers.shift() ?? "";
    };
    const line = (l: string): void => {
      this.out += `${l}\n`;
    };
    return {
      env: this.env,
      cwd,
      platform: process.platform,
      version: this.version,
      pluginRoot: this.plugin,
      claude: async (args, at) => this.claude?.(args, at) ?? null,
      out: line,
      err: line,
      interactive: this.interactive,
      ask,
      askSecret: ask,
      fetch: this.fetch as typeof fetch,
      open: this.hub.open,
      ...(this.connectMs === undefined ? {} : { connectMs: this.connectMs }),
    };
  }

  /** Runs one command and returns its exit code; what it printed is in `out`. */
  async run(args: string[], cwd = this.repo, deps?: DoctorDeps): Promise<number> {
    this.out = "";
    return run(args, this.io(cwd), deps);
  }

  create(...more: string[]): Promise<number> {
    return this.run(["room", "create", "--relay", RELAY, "--name", "Ada", ...more]);
  }
  get invite(): string {
    return /Invite code: (\S+)/.exec(this.out)?.[1] ?? "";
  }
  /** Another person's clone of the repo. */
  clone(name: string): string {
    git(this.repo, "add", ".crewlatch.json");
    git(this.repo, "commit", "-q", "-m", "room");
    git(this.dir, "clone", "-q", this.repo, name);
    return join(this.dir, name);
  }
  credentials(repo = this.repo): Record<string, string> {
    const p = join(repo, ".git", "crewlatch", "credentials.json");
    return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Record<string, string>) : {};
  }
  remove(): void {
    rmSync(this.dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
