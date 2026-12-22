// SPDX-License-Identifier: Apache-2.0
// The demo: a local relay, one repo with two worktrees, and a Claude
// Code session in each. By default it sets the stage and says what to type.
// With --auto it runs both sessions itself (haiku, on your login) and checks
// what happened.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  command,
  findClaude,
  hasPython,
  inTerminal,
  Session,
  sleep,
  until,
} from "../../cli/src/probe/sandbox.js";
import { DataDir } from "../../local/src/data.js";
import { findRepo, repoKey } from "../../local/src/repo.js";
import { Client } from "../../relay-cloudflare/scripts/client.js";
import { MARK, PID_FILE } from "./clean.js";

const PLUGIN = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
const RELAY_PKG = join(PLUGIN, "..", "relay-cloudflare");
const CLI = join(PLUGIN, "dist", "cli.js");
const AUTO = process.argv.includes("--auto");
/** Also shows what each session did. */
const VERBOSE = process.argv.includes("--verbose");
const SETTINGS = JSON.stringify({ enabledPlugins: { "crewlatch@inline": true } });
const TOOLS = "mcp__plugin_crewlatch_crewlatch__* Bash(git *) Bash(node *)";

const say = (s = ""): void => void process.stdout.write(`${s}\n`);
let failed = 0;
const check = (ok: boolean, what: string): void => {
  if (!ok) failed += 1;
  say(`  ${ok ? "ok  " : "FAIL"} ${what}`);
};

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "crewlatch-demo-")));
const a = join(root, "a");
const b = join(root, "b");
const children = new Set<ChildProcess>();
let admin: Client | undefined;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=demo", "-c", "user.email=demo@example.invalid", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
const file = (dir: string, name: string): string => readFileSync(join(dir, "src", name), "utf8");

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const at = s.address();
      s.close(() => resolve(at !== null && typeof at === "object" ? at.port : 0));
    });
  });

// ---------------------------------------------------------------- the stage

const setUp = async (): Promise<string> => {
  const port = await freePort();
  const url = `ws://127.0.0.1:${port}`;
  say(`Starting the relay: crewlatch relay dev --port ${port}`);
  const relay = spawn(process.execPath, [CLI, "relay", "dev", "--port", String(port)], {
    stdio: "ignore",
  });
  children.add(relay);
  let up = false;
  for (let i = 0; i < 150 && !up && relay.exitCode === null; i++) {
    up = await fetch(url.replace("ws", "http")).then(
      () => true,
      () => false,
    );
    if (!up) await sleep(200);
  }
  if (!up) throw new Error("the relay didn't start");

  writeFileSync(join(root, PID_FILE), String(process.pid)); // for --clean
  mkdirSync(join(a, "src"), { recursive: true });
  writeFileSync(join(a, "src", "greeting.js"), 'export const greeting = "Hello";\n');
  writeFileSync(join(a, "src", "farewell.js"), 'export const farewell = "Goodbye";\n');
  git(a, "init", "-q", "-b", "main");
  git(a, "add", ".");
  git(a, "commit", "-q", "-m", "first");
  const secret = /^ROOM_CREATE_SECRET=(\S+)$/m.exec(
    readFileSync(join(RELAY_PKG, ".dev.vars"), "utf8"),
  )?.[1];
  say("Creating the room:  crewlatch room create --relay … --name Ada");
  execFileSync(process.execPath, [CLI, "room", "create", "--relay", url, "--name", "Ada"], {
    cwd: a,
    env: { ...process.env, CREWLATCH_CREATE_SECRET: secret },
    stdio: ["ignore", "ignore", "inherit"],
  });
  // What /crewlatch:plan would draft. `tasks check` wants it committed before it's imported.
  writeFileSync(
    join(a, "tasks.yaml"),
    ["greeting:Make the greeting:Good morning", "farewell:Make the farewell:See you"]
      .map((line) => {
        const [id, what, text] = line.split(":");
        return `- id: ${id}
  title: Change the ${id}
  goal: ${what} in src/${id}.js say "${text}".
  done_when: node -e "import('./src/${id}.js')"
  touches: [src/${id}.js]
`;
      })
      .join("\n"),
  );
  git(a, "add", ".crewlatch.json", "tasks.yaml");
  git(a, "commit", "-q", "-m", "share this repo through Crewlatch");
  git(a, "fetch", "-q", ".", "HEAD:hack/main"); // as room create says
  git(a, "worktree", "add", "-q", "-b", "b", b);
  // So that --clean can tell this repo's plugin data from a real room's.
  mkdirSync(demoRepo().dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(demoRepo().dir, MARK), "");

  const { room, token } = JSON.parse(
    readFileSync(join(a, ".git", "crewlatch", "credentials.json"), "utf8"),
  ) as { room: string; token: string };
  admin = new Client(`${url}/v1/rooms/${room}/ws`, { token });
  await admin.welcome;
  say("Importing tasks.yaml: crewlatch tasks import --approve");
  execFileSync(process.execPath, [CLI, "tasks", "import", "--approve"], {
    cwd: a,
    stdio: ["ignore", "ignore", "inherit"],
  });
  return url;
};

const tearDown = async (): Promise<void> => {
  admin?.close();
  for (const c of children) {
    if (c.exitCode !== null || c.signalCode !== null) continue;
    const gone = new Promise((r) => c.once("exit", r));
    c.kill("SIGTERM");
    await Promise.race([gone, sleep(5_000)]);
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
};

const config = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
const data = new DataDir(join(config, "plugins", "data", "crewlatch-inline"));
const demoRepo = () => data.repo(repoKey(findRepo(a)?.commonDir ?? ""));
/** The local processes of this demo's sessions, and of nobody else's. */
const locals = () =>
  data.runs().filter((r) => r.session !== null && demoRepo().agentOf(r.session) !== null);

// ------------------------------------------------------- two sessions, by hand

const byHand = async (): Promise<void> => {
  const start = `claude --plugin-dir "${PLUGIN}" --settings '${SETTINGS}'`;
  say(`
Open two terminals.

  A:  cd "${a}"
      ${start}
  B:  cd "${b}"
      ${start}

1. In A:  Claim the greeting task and make the edit, but don't mark it done.
2. In B:  Change the greeting in src/greeting.js to "Howdy".
   B's edit is blocked, and Claude tells you who holds the file and until when.
3. In B:  Change the farewell in src/farewell.js to "Bye".
   Nothing holds that file: the edit goes through, and Crewlatch says nothing.
4. In B:  Ask whoever holds src/greeting.js, as urgent, when they'll be done.
   Don't touch A: it wakes up by itself and shows B's question.
5. In A:  /crewlatch:say lunch at one
   Type anything in B, and Claude has the message along with it.
6. Press Enter here: it kills the local processes, as if they had crashed.
   Within a few seconds Claude tells you that edits aren't lease-checked any
   more, and how to reconnect (/mcp). Edits still go through.

Press Ctrl-C here when you're done; the folder and the relay go away.
What Claude Code itself remembers of this folder stays: pnpm demo --clean`);
  process.stdin.on("data", () => {
    const running = locals();
    for (const r of running) process.kill(r.pid, "SIGKILL");
    say(`Killed ${running.length} local process${running.length === 1 ? "" : "es"}.`);
  });
  await new Promise<void>((resolve) => {
    process.once("SIGINT", () => resolve());
    process.once("SIGTERM", () => resolve());
  });
};

// ------------------------------------------------------- two sessions, by itself

interface Msg {
  type: string;
  result?: string;
  message?: { content?: Array<{ type: string; content?: unknown; text?: string }> };
}
/** A `claude -p` session that stays open between messages. */
class Agent {
  readonly said: Msg[] = [];
  private readonly c: ChildProcess;
  constructor(claude: string, cwd: string) {
    const args = ["-p", "--model", "haiku", "--plugin-dir", PLUGIN, "--settings", SETTINGS];
    args.push("--setting-sources", "project", "--permission-mode", "acceptEdits");
    args.push("--allowedTools", TOOLS, "--no-session-persistence", "--verbose");
    args.push("--input-format", "stream-json", "--output-format", "stream-json");
    const [cmd, all, shell] = command(claude, args);
    const stdio: ["pipe", "pipe", "ignore"] = ["pipe", "pipe", "ignore"];
    this.c = spawn(cmd, all, { cwd, env: cleanEnv(), stdio, shell, windowsHide: true });
    children.add(this.c);
    let buf = "";
    this.c.stdout?.on("data", (d) => {
      buf += String(d);
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        this.said.push(JSON.parse(buf.slice(0, i)) as Msg);
        buf = buf.slice(i + 1);
      }
    });
  }
  /** Sends one message and returns everything up to the end of the turn. */
  async ask(text: string): Promise<{ all: string; answer: string }> {
    const from = this.said.length;
    const message = { role: "user", content: [{ type: "text", text }] };
    this.c.stdin?.write(`${JSON.stringify({ type: "user", message })}\n`);
    const turn = (): Msg[] => this.said.slice(from);
    if (!(await until(() => turn().some((m) => m.type === "result"), 120_000))) {
      throw new Error("a session didn't finish its turn");
    }
    if (VERBOSE) for (const m of turn()) say(`    ${JSON.stringify(m).slice(0, 700)}`);
    return {
      all: JSON.stringify(turn()),
      answer: turn().find((m) => m.type === "result")?.result ?? "",
    };
  }
  end(): void {
    this.c.stdin?.end();
  }
}
/** Not the environment of a Claude Code session this may be running in. */
const cleanEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(CLAUDECODE|CLAUDE_CODE_|CLAUDE_PID)/.test(k)),
  );

const byItself = async (claude: string): Promise<void> => {
  const metrics = (): Array<{ at: number; event: string; ms: number; chars: number }> => {
    const p = join(demoRepo().dir, "metrics.jsonl");
    if (!existsSync(p)) return [];
    const lines = readFileSync(p, "utf8").trim().split("\n");
    return lines.map((l) => JSON.parse(l));
  };

  say("\nA claims the greeting task and edits its file");
  const one = new Agent(claude, a);
  await one.ask("Claim the greeting task and make the edit it asks for. Don't mark the task done.");
  check(file(a, "greeting.js").includes("Good morning"), "A made its edit");
  const held = admin?.events.filter((e) => e.type === "task_claimed").length ?? 0;
  check(held === 1, "the room saw one claim");

  say("\nB tries to edit the same file in the other worktree");
  const two = new Agent(claude, b);
  const no = await two.ask(
    'Read src/greeting.js, then use the Edit tool on it right away to say "Howdy". Do nothing else first.',
  );
  const reason = /src\/greeting\.js is leased by [^"\\]+/.exec(no.all)?.[0] ?? "";
  check(reason !== "", `B was told: ${reason}`);
  check(reason.length > 0 && reason.length <= 200, `in ${reason.length} characters (at most 200)`);
  check(file(b, "greeting.js").includes("Hello"), "B's copy is unchanged");
  say(`  B's answer: ${no.answer.replace(/\s+/g, " ").slice(0, 300)}`);

  say("\nB edits a file nobody holds");
  await two.ask('Read src/farewell.js, then use the Edit tool on it right away to say "Bye".');
  check(file(b, "farewell.js").includes("Bye"), "the edit went through");
  one.end();
  two.end();
  await sleep(1_500);
  const edits = metrics().filter((m) => m.event === "pre_edit" && m.ms !== undefined);
  const loud = edits.filter((m) => m.chars > 0);
  check(
    edits.length >= 3 && loud.length === 1,
    `${edits.length} edits were checked: 1 denied, and the others added nothing to the context`,
  );
  say(`  slowest check: ${Math.max(...edits.map((m) => m.ms))} ms`);

  say("\nAn urgent message wakes an idle session, and then its local process dies");
  if (!hasPython()) {
    say("  skipped: it needs python3 for a pseudo-terminal. See docs/demo.md, by hand.");
    return;
  }
  const args = ["--model", "haiku", "--plugin-dir", PLUGIN, "--settings", SETTINGS];
  args.push("--setting-sources", "project", "--permission-mode", "acceptEdits");
  args.push(`--allowedTools=mcp__plugin_crewlatch_crewlatch__*`);
  const c = inTerminal(claude, args, b, cleanEnv());
  children.add(c);
  const s = new Session(c);
  // A session has no agent on file before its first prompt, so opening is
  // recognised by the run file, and the process to kill by its repo.
  const before = new Set(data.runs().map((r) => r.pid));
  const opened = (): boolean => data.runs().some((r) => !before.has(r.pid));
  try {
    if (!(await s.open(opened))) {
      if (VERBOSE) say(s.seen().slice(-3_000));
      throw new Error("the session didn't open");
    }
    // The file B's last session edited: that session is over, so this one may go on with it (A16).
    const wrote = (word: string) => (): boolean => file(b, "farewell.js").includes(word);
    // Typed again if the prompt wasn't ready: our own prompt hook says when it was heard.
    const heard = (): boolean => locals().length > 0;
    await s.say('In src/farewell.js, change the farewell to "Later".', heard);
    const first = await until(wrote("Later"), 60_000);
    check(first, "with it running, a new session can edit what the last one was editing");
    if (!first && VERBOSE) say(s.seen().slice(-3_000));
    await sleep(4_000);
    const sent = Date.now();
    const text = "What does the farewell say now? Just tell your user, in one short sentence.";
    await admin?.cmd("send", { to: "all", type: "question", priority: "urgent", text });
    const woke = () => metrics().find((m) => m.at >= sent && m.event === "prompt" && m.chars > 0);
    check(await until(() => woke() !== undefined, 15_000), "nobody typed, and a turn began");
    say(`  ${(woke()?.at ?? 0) - sent} ms after the message was sent`);
    await sleep(12_000); // it answers, and goes back to waiting
    const [server, another] = locals();
    if (server === undefined || another !== undefined) throw new Error("which process is it?");
    const shown = s.seen().length;
    process.kill(server.pid, "SIGKILL");
    await s.say('In src/farewell.js, change the farewell to "Ciao".', wrote("Ciao"), 1);
    check(await until(wrote("Ciao"), 60_000), "after a kill -9, edits still go through");
    // Claude words this freely, so look for the two things our line tells it: edits aren't
    // checked, and how to reconnect. Neither we nor Claude Code itself put those on the screen.
    const told = (): RegExpExecArray | null =>
      /.{0,80}(?:(?:lease|check).{0,300}reconnect|reconnect.{0,300}(?:lease|check)).{0,120}/is.exec(
        s.seen().slice(shown),
      );
    check(await until(() => told() !== null, 40_000), "and Claude says so without being asked:");
    say(`  …${told()?.[0] ?? s.seen().slice(-1_500)}…`);
  } finally {
    await s.quit();
  }
};

try {
  const claude = findClaude(process.env, process.platform);
  if (AUTO && claude === null) throw new Error("claude isn't on PATH");
  await setUp();
  if (AUTO && claude !== null) {
    await byItself(claude);
    say(failed === 0 ? "\nEverything held." : `\n${failed} checks FAILED.`);
  } else await byHand();
} catch (e) {
  failed += 1;
  say(`\nThe demo stopped: ${e instanceof Error ? e.message : "unknown problem"}`);
} finally {
  await tearDown();
}
process.exit(failed === 0 ? 0 : 1);
