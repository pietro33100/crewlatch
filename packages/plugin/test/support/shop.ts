// SPDX-License-Identifier: Apache-2.0
// Our package as if it were published: an npm registry on 127.0.0.1 that has
// nothing else, and a GitHub that is a folder, by git's `insteadOf`. So people's
// real commands run, and nothing leaves this machine.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { inTerminal, until } from "../../../cli/src/probe/sandbox.js";
import { npmPack, packPlugin } from "../../scripts/pack.ts";
import { CLAUDE } from "./claude.js";
import { PLUGIN } from "./plugins.js";

const GITHUB = "pietro33100/crewlatch";
const windows = process.platform === "win32";
type Json = Record<string, unknown>;

export interface Said {
  code: number | null;
  out: string;
}

export const git = (cwd: string, ...args: string[]): string => {
  const who = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  return execFileSync("git", [...who, ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
};

export class Shop {
  readonly dir = realpathSync.native(mkdtempSync(join(tmpdir(), "crewlatch-shop-")));
  private readonly versions = new Map<string, { manifest: Json; tgz: Buffer }>();
  private readonly server: Server;
  private readonly running = new Set<ChildProcess>();
  /** What npm asked the registry for. */
  readonly asked: string[] = [];
  private url = "";

  private constructor() {
    this.server = createServer((req, res) => {
      const path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
      this.asked.push(`${req.method} ${path}`);
      const tgz = this.versions.get(/^\/crewlatch\/-\/crewlatch-(.+)\.tgz$/.exec(path)?.[1] ?? "");
      if (path === "/crewlatch") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(this.packument()));
      } else if (tgz !== undefined) {
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(tgz.tgz);
      } else {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end("{}");
      }
    });
  }
  /** Opens with today's package in it, and the marketplace of this repo. */
  static async open(): Promise<Shop> {
    const s = new Shop();
    await new Promise<void>((r) => s.server.listen(0, "127.0.0.1", r));
    s.url = `http://127.0.0.1:${(s.server.address() as AddressInfo).port}`;
    await packPlugin(join(s.dir, "first", "package"));
    s.publish(join(s.dir, "first", "package"));
    return s;
  }

  private packument(): Json {
    const versions = [...this.versions].map(([v, { manifest, tgz }]) => {
      const integrity = `sha512-${createHash("sha512").update(tgz).digest("base64")}`;
      const tarball = `${this.url}/crewlatch/-/crewlatch-${v}.tgz`;
      return [v, { ...manifest, dist: { tarball, integrity } }];
    });
    const latest = [...this.versions.keys()].at(-1);
    return {
      name: "crewlatch",
      "dist-tags": { latest },
      versions: Object.fromEntries(versions),
    };
  }

  /** As the release does it: the package on npm, then the marketplace that names its version. */
  private publish(dir: string): void {
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Json;
    this.versions.set(String(manifest.version), { manifest, tgz: readFileSync(npmPack(dir)) });
    const hub = join(this.dir, "github");
    const file = join(hub, ".claude-plugin", "marketplace.json");
    mkdirSync(dirname(file), { recursive: true });
    const ours = join(PLUGIN, "..", "..", ".claude-plugin", "marketplace.json");
    const market = JSON.parse(readFileSync(ours, "utf8")) as {
      plugins: Array<{ source: { version: string } }>;
    };
    for (const p of market.plugins) p.source.version = String(manifest.version);
    writeFileSync(file, JSON.stringify(market));
    if (this.versions.size === 1) git(hub, "init", "-q", "-b", "main");
    git(hub, "add", "-A");
    git(hub, "commit", "-q", "-m", String(manifest.version));
  }
  /** The same package once more, as a later version. */
  publishAs(version: string): void {
    const to = join(this.dir, version, "package");
    cpSync(join(this.dir, "first", "package"), to, { recursive: true });
    for (const f of ["package.json", join(".claude-plugin", "plugin.json")]) {
      const was = JSON.parse(readFileSync(join(to, f), "utf8")) as Json;
      writeFileSync(join(to, f), JSON.stringify({ ...was, version }));
    }
    this.publish(to);
  }

  /** One person's machine: a home, a Claude Code configuration and an npm cache of their own. */
  env(name: string, more: Record<string, string> = {}): NodeJS.ProcessEnv {
    const home = join(this.dir, name);
    mkdirSync(home, { recursive: true });
    const hub = join(this.dir, "github").replaceAll("\\", "/");
    const from = [`https://github.com/${GITHUB}`, `git@github.com:${GITHUB}`];
    const config = from
      .flatMap((u) => [`${u}.git`, u])
      .map((u) => `[url "${hub}"]\n\tinsteadOf = ${u}\n`);
    const who = `[user]\n\tname = ${name}\n\temail = ${name}@example.invalid\n`;
    writeFileSync(join(home, ".gitconfig"), `${who}${config.join("")}`);
    const drop = /^(CLAUDE|ANTHROPIC|MCP_|AWS_|GOOGLE_|OTEL_|CREWLATCH_|npm_|GIT_|PATH$)/i;
    return {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !drop.test(k))),
      PATH: `${dirname(CLAUDE)}${delimiter}${process.env.PATH ?? process.env.Path ?? ""}`,
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: join(home, "claude"),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
      ANTHROPIC_AUTH_TOKEN: "crewlatch-stub",
      GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      npm_config_registry: this.url,
      npm_config_cache: join(home, "npm"),
      npm_config_userconfig: join(home, "npmrc"),
      npm_config_update_notifier: "false",
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
      ...more,
    };
  }

  /** Runs a command line, with nobody at the terminal. */
  run(line: string, cwd: string, env: NodeJS.ProcessEnv): Promise<Said> {
    // Our own words only: npx and claude are .cmd files on Windows, which need a shell.
    const c = spawn(line, { cwd, env, shell: true, stdio: ["ignore", "pipe", "pipe"] });
    return this.done(c);
  }
  /** The same with a person there, who answers each question in turn. */
  async typed(
    line: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    answers: ReadonlyArray<readonly [question: string, answer: string]>,
  ): Promise<Said> {
    const c = inTerminal("/bin/sh", ["-c", line], cwd, env);
    let out = "";
    c.stdout?.on("data", (d) => {
      out += String(d);
    });
    const done = this.done(c);
    for (const [question, answer] of answers) {
      const ended = () => c.exitCode !== null;
      if (!(await until(() => out.includes(question) || ended(), 60_000)) || ended()) {
        c.kill();
        throw new Error(`"${question}" was never asked:\n${out}`);
      }
      c.stdin?.write(`${answer}\r`);
      out = out.slice(out.indexOf(question) + question.length);
    }
    return done;
  }
  private done(c: ChildProcess): Promise<Said> {
    this.running.add(c);
    let out = "";
    for (const s of [c.stdout, c.stderr]) {
      s?.on("data", (d) => {
        out += String(d);
      });
    }
    return new Promise((resolve) => {
      c.once("error", () => resolve({ code: null, out }));
      c.once("close", (code) => {
        this.running.delete(c);
        resolve({ code, out });
      });
    });
  }

  async close(): Promise<void> {
    for (const c of this.running) c.kill("SIGKILL");
    this.server.closeAllConnections();
    await new Promise((r) => this.server.close(r));
    rmSync(this.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
export const quoted = (s: string): string => (windows ? `"${s}"` : `'${s}'`);
