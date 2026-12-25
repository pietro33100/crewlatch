// SPDX-License-Identifier: Apache-2.0
// A throwaway place to run the real `claude` with one plugin: its own config
// directory, its own repo, and none of the user's settings, plugins or keys.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DataDir } from "../../../local/src/data.js";
import { findRepo, repoKey, writeCredentials } from "../../../local/src/repo.js";
import { command, type Env } from "../claude.js";
import type { Stub } from "./stub.js";

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export const until = async (cond: () => boolean, ms: number, every = 50): Promise<boolean> => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) return false;
    await sleep(every);
  }
  return true;
};

export const claudeVersion = (claude: string): string | null => {
  const [cmd, args, shell] = command(claude, ["--version"]);
  try {
    const out = execFileSync(cmd, args, {
      encoding: "utf8",
      timeout: 20_000,
      shell,
      windowsHide: true,
    });
    return /^(\d+\.\d+\.\d+[0-9A-Za-z.+-]*)/.exec(out.trim())?.[1] ?? null;
  } catch {
    return null;
  }
};

export interface Room {
  relay: string;
  room: string;
  member_id: string;
  token: string;
}
/** A room that isn't there: enough for the hooks to run, and nothing to talk to. */
const NOWHERE: Room = {
  relay: "ws://127.0.0.1:1",
  room: "r_probe",
  member_id: "m_probe",
  token: "probe",
};

export interface RunResult {
  code: number | null;
  out: string;
  err: string;
}

export class Sandbox {
  readonly root: string;
  readonly proj: string;
  readonly config: string;
  readonly debugLog: string;
  private readonly running = new Set<ChildProcess>();

  constructor(
    readonly claude: string,
    readonly plugin: string,
    readonly stub: Stub,
    readonly env: Env,
    room: Room = NOWHERE,
  ) {
    this.root = realpathSync.native(mkdtempSync(join(tmpdir(), "crewlatch-probe-")));
    this.proj = join(this.root, "proj");
    this.config = join(this.root, "config");
    this.debugLog = join(this.root, "debug.log");
    mkdirSync(this.proj);
    mkdirSync(this.config);
    // `defaultEnabled: false` applies to --plugin-dir too (F40).
    const settings = { enabledPlugins: { "crewlatch@inline": true } };
    writeFileSync(join(this.config, "settings.json"), JSON.stringify(settings));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: this.proj, stdio: "ignore" });
    writeFileSync(
      join(this.proj, ".crewlatch.json"),
      JSON.stringify({ relay: room.relay, room: room.room }),
    );
    writeCredentials(join(this.proj, ".git"), {
      relay_url: room.relay,
      room: room.room,
      member_id: room.member_id,
      token: room.token,
      machine_label: "probe",
    });
  }

  get key(): string {
    return repoKey(findRepo(this.proj)?.commonDir ?? "");
  }

  /** Where the plugin keeps its state in here. Claude Code makes it on first use. */
  get dataRoot(): string {
    const parent = join(this.config, "plugins", "data");
    const names = existsSync(parent) ? readdirSync(parent) : [];
    return join(parent, names.find((n) => n.startsWith("crewlatch")) ?? "crewlatch-inline");
  }
  get data(): DataDir {
    return new DataDir(this.dataRoot);
  }

  childEnv(): NodeJS.ProcessEnv {
    const drop = /^(CLAUDE|ANTHROPIC|MCP_|AWS_|GOOGLE_|OTEL_|CREWLATCH_)/i;
    return {
      ...Object.fromEntries(Object.entries(this.env).filter(([k]) => !drop.test(k))),
      CLAUDE_CONFIG_DIR: this.config,
      ANTHROPIC_BASE_URL: this.stub.url,
      ANTHROPIC_AUTH_TOKEN: "crewlatch-probe",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
    };
  }

  private args(more: string[]): string[] {
    return ["--plugin-dir", this.plugin, "--debug-file", this.debugLog, ...more];
  }

  /** One `claude -p` run. */
  async print(args: string[], ms = 60_000, cwd = this.proj): Promise<RunResult> {
    const [cmd, all, shell] = command(this.claude, ["-p", ...this.args(args)]);
    const c = spawn(cmd, all, {
      cwd,
      env: this.childEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      shell,
      windowsHide: true,
    });
    this.running.add(c);
    const r: RunResult = { code: null, out: "", err: "" };
    c.stdout?.on("data", (d) => {
      r.out += String(d);
    });
    c.stderr?.on("data", (d) => {
      r.err += String(d);
    });
    const timer = setTimeout(() => c.kill("SIGKILL"), ms);
    r.code = await new Promise((resolve) => {
      c.once("error", () => resolve(null));
      c.once("close", (code) => resolve(code));
    });
    clearTimeout(timer);
    this.running.delete(c);
    return r;
  }

  /** An interactive session in a pseudo-terminal. */
  interactive(args: string[] = []): Session {
    const c = inTerminal(this.claude, this.args(args), this.proj, this.childEnv());
    this.running.add(c);
    c.once("exit", () => this.running.delete(c));
    return new Session(c);
  }

  debug(): string {
    return existsSync(this.debugLog) ? readFileSync(this.debugLog, "utf8") : "";
  }

  remove(): void {
    for (const c of this.running) c.kill("SIGKILL");
    try {
      rmSync(this.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Left in the temp folder, which the system clears.
    }
  }
}

// Standard library only. Bytes from stdin are keystrokes; closing it ends the session.
const DRIVER = `
import fcntl, os, pty, select, signal, struct, sys, termios
pid, fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = "xterm-256color"
    os.environ.pop("TERM_PROGRAM", None)
    os.execvp(sys.argv[1], sys.argv[1:])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 160, 0, 0))
watch = [fd, 0]
while True:
    ready, _, _ = select.select(watch, [], [], 1)
    if fd in ready:
        try:
            out = os.read(fd, 65536)
        except OSError:
            break
        if not out:
            break
        os.write(1, out)
    if 0 in ready:
        keys = os.read(0, 65536)
        if keys:
            os.write(fd, keys)
        else:
            watch = [fd]
            os.kill(pid, signal.SIGTERM)
`;

/** Starts a program in a pseudo-terminal; wrap it in a `Session` to type into it. */
export const inTerminal = (
  program: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): ChildProcess =>
  spawn("python3", ["-I", "-c", DRIVER, program, ...args], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "ignore"],
  });

export interface Said {
  code: number | null;
  out: string;
}
/** Answers a program's questions in turn, and waits for its end. */
export const converse = async (
  c: ChildProcess,
  answers: ReadonlyArray<readonly [question: string, answer: string]>,
  ms = 60_000,
): Promise<Said> => {
  let out = "";
  let read = 0;
  c.stdout?.on("data", (d) => {
    out += String(d);
  });
  let over = false;
  const end = new Promise<number | null>((resolve) => {
    c.once("error", () => resolve(null));
    c.once("close", (code) => resolve(code));
  }).then((code) => {
    over = true;
    return code;
  });
  for (const [question, answer] of answers) {
    const asked = (): boolean => out.includes(question, read);
    if (!(await until(() => asked() || over, ms)) || !asked()) {
      c.kill();
      throw new Error(`"${question}" was never asked:\n${out}`);
    }
    read = out.indexOf(question, read) + question.length;
    c.stdin?.write(`${answer}\r`);
  }
  return { code: await end, out };
};

export const hasPython = (): boolean => {
  try {
    execFileSync("python3", ["-I", "-c", "import pty, termios"], {
      stdio: "ignore",
      timeout: 20_000,
    });
    return true;
  } catch {
    return false;
  }
};

const KEYS = { enter: "\r", down: "\x1b[B", "ctrl-c": "\x03", "ctrl-u": "\x15" } as const;
const ESC = "\x1b";
const CONTROL = [
  new RegExp(`${ESC}\\[[0-9;?<>=]*[ -/]*[@-~]`, "g"),
  new RegExp(`${ESC}[\\]P^_][^\\x07${ESC}]*(?:\\x07|${ESC}\\\\)`, "g"),
  new RegExp(`${ESC}.`, "g"),
];

export class Session {
  private raw = "";
  private readonly exited: Promise<void>;

  constructor(private readonly c: ChildProcess) {
    c.stdout?.on("data", (d) => {
      this.raw += String(d);
    });
    c.stdin?.on("error", () => {}); // it exited first
    this.exited = new Promise((resolve) => {
      c.once("exit", () => resolve());
      c.once("error", () => resolve());
    });
  }

  key(k: keyof typeof KEYS): void {
    this.c.stdin?.write(KEYS[k]);
  }
  /**
   * Types a line and Enter until `taken` is true. Keys typed before the prompt
   * is ready get lost, and on a busy machine that moment varies.
   */
  async say(line: string, taken: () => boolean, tries = 4): Promise<boolean> {
    for (let i = 0; i < tries; i++) {
      if (i > 0) this.key("ctrl-u"); // whatever is left of the last try
      this.c.stdin?.write(line);
      await sleep(500);
      this.key("enter");
      if (await until(taken, 5_000)) return true;
    }
    return false;
  }
  /** Everything shown so far, without spaces or control codes: the screen repaints in pieces. */
  seen(): string {
    return CONTROL.reduce((s, re) => s.replace(re, ""), this.raw).replace(/\s/g, "");
  }

  /** Answers the dialogs of a first launch until `started` is true. */
  async open(started: () => boolean, ms = 30_000): Promise<boolean> {
    const dialogs: Array<[RegExp, Array<keyof typeof KEYS>]> = [
      [/Choosethetextstyle/, ["enter"]],
      [/PressEntertocontinue/, ["enter"]],
      [/Trustthis(?:folder|repository)\?/, ["down", "enter"]], // it opens on "No, exit"
    ];
    const end = Date.now() + ms;
    while (!started()) {
      if (Date.now() > end || this.c.exitCode !== null) return false;
      const text = this.seen();
      const i = dialogs.findIndex(([re]) => re.test(text));
      const [d] = i < 0 ? [] : dialogs.splice(i, 1);
      if (d !== undefined) {
        await sleep(300);
        for (const k of d[1]) {
          this.key(k);
          await sleep(200);
        }
      }
      await sleep(100);
    }
    await sleep(700); // the prompt line appears a moment after the hooks have run
    return true;
  }

  async quit(): Promise<void> {
    this.key("ctrl-c");
    await sleep(300);
    this.key("ctrl-c");
    await Promise.race([this.exited, sleep(4_000)]);
    this.c.stdin?.end();
    await Promise.race([this.exited, sleep(2_000)]);
    if (this.c.exitCode === null) this.c.kill("SIGKILL");
  }
}
