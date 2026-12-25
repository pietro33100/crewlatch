// SPDX-License-Identifier: Apache-2.0
// The demo: a local relay, one repo with two worktrees, and a Claude
// Code session in each. By default it sets the stage and says what to type.
// With --auto it runs both sessions itself (haiku, on your login) and checks
// what happened.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findClaude } from "../../cli/src/claude.js";
import { hasPython, inTerminal, Session, sleep, until } from "../../cli/src/probe/sandbox.js";
import { DataDir } from "../../local/src/data.js";
import { findRepo, repoKey } from "../../local/src/repo.js";
import { Client } from "../../relay-cloudflare/scripts/client.js";
import { MARK, PID_FILE } from "./clean.js";
import {
  Agent,
  check,
  children,
  cleanEnv,
  endChildren,
  metricsIn,
  readRoom,
  SETTINGS,
  say,
  startRelay,
  tally,
  VERBOSE,
} from "./stage.js";

const PLUGIN = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
const CLI = join(PLUGIN, "dist", "cli.js");
const AUTO = process.argv.includes("--auto");
const BIN = join(PLUGIN, "bin", "crewlatch");
const TOOLS = `mcp__plugin_crewlatch_crewlatch__* Bash(git *) Bash(node *) Bash(crewlatch *) Bash(${BIN} *)`;

const SESSION = { plugin: PLUGIN, tools: TOOLS, model: "haiku" };

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "crewlatch-demo-")));
const a = join(root, "a");
const b = join(root, "b");
let admin: Client | undefined;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=demo", "-c", "user.email=demo@example.invalid", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
/** Our own command, as in a terminal of your own: some of them refuse to run for Claude. */
const crewlatch = (args: string[], env: NodeJS.ProcessEnv = {}): void =>
  void execFileSync(process.execPath, [CLI, ...args], {
    cwd: a,
    env: { ...cleanEnv(), ...env },
    stdio: ["ignore", "ignore", "inherit"],
  });
const file = (dir: string, name: string): string => readFileSync(join(dir, "src", name), "utf8");

// ---------------------------------------------------------------- the stage

const setUp = async (): Promise<string> => {
  const data = join(root, "relay"); // goes with the demo's folder
  const { url, secret } = await startRelay(CLI, data);

  writeFileSync(join(root, PID_FILE), String(process.pid)); // for --clean
  mkdirSync(join(a, "src"), { recursive: true });
  writeFileSync(join(a, "src", "greeting.js"), 'export const greeting = "Hello";\n');
  writeFileSync(join(a, "src", "farewell.js"), 'export const farewell = "Goodbye";\n');
  // No task covers this one.
  writeFileSync(join(a, "src", "thanks.js"), 'export const thanks = "Thanks";\n');
  git(a, "init", "-q", "-b", "main");
  git(a, "config", "user.name", "demo"); // for the sessions' own commits
  git(a, "config", "user.email", "demo@example.invalid");
  git(a, "add", ".");
  git(a, "commit", "-q", "-m", "first");
  git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(a, "remote", "add", "origin", join(root, "origin.git"));
  git(a, "push", "-q", "origin", "main");
  say("Creating the room:  crewlatch room create --relay … --name Ada");
  crewlatch(["room", "create", "--relay", url, "--name", "Ada"], {
    CREWLATCH_CREATE_SECRET: secret,
  });
  // What /crewlatch:plan would draft.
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
  say("Its git hooks:      crewlatch guard install");
  crewlatch(["guard", "install"]);
  say("The plan, for all:  crewlatch tasks publish");
  crewlatch(["tasks", "publish"]);
  git(a, "checkout", "-q", "origin/hack/main", "--", ".crewlatch.json", "tasks.yaml"); // as it says
  git(a, "switch", "-q", "--no-track", "-c", "a", "origin/hack/main");
  git(a, "worktree", "add", "-q", "--no-track", "-b", "b", b, "origin/hack/main");
  // So that --clean can tell this repo's plugin data from a real room's.
  mkdirSync(demoRepo().dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(demoRepo().dir, MARK), "");

  const { room, token } = JSON.parse(
    readFileSync(join(a, ".git", "crewlatch", "credentials.json"), "utf8"),
  ) as { room: string; token: string };
  admin = new Client(`${url}/v1/rooms/${room}/ws`, { token });
  await admin.welcome;
  say("The tasks:          crewlatch tasks import --approve");
  crewlatch(["tasks", "import", "--approve"]);
  return url;
};

const tearDown = async (): Promise<void> => {
  admin?.close();
  await endChildren();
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
3. In B:  No task covers this: change the text in src/thanks.js to "Cheers".
   Nothing holds that file: the edit goes through, and Crewlatch says nothing.
4. In B:  Ask whoever holds src/greeting.js, as urgent, when they'll be done.
   Don't touch A: it wakes up by itself and shows B's question.
5. In A:  /crewlatch:say lunch at one
   Type anything in B, and Claude has the message along with it.
6. In A:  That's right. Finish the task and land it.
   A commits and runs "crewlatch merge greeting", which rebases, checks and
   pushes. In a terminal of your own, a push around it is refused:
      cd "${a}" && git commit --allow-empty -m x && git push origin HEAD:hack/main
7. Press Enter here: it kills the local processes, as if they had crashed.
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

const metrics = () => metricsIn(demoRepo().dir);
/** What is on the integration branch at origin, whatever anyone says about it. */
const landed = (id: string, word: string): boolean => {
  git(a, "fetch", "-q", "origin");
  const there = git(a, "show", `origin/hack/main:src/${id}.js`).includes(word);
  const merged = (e: unknown): boolean => {
    const { type, payload } = e as { type: string; payload: { id?: string } };
    return type === "task_merged" && payload.id === id;
  };
  return there && (admin?.events.some(merged) ?? false);
};

/** What the relay stored of all this: the measured half of docs/cost-cloudflare.md. */
const traffic = (): void => {
  const stored = readRoom(join(root, "relay"), (all) => ({
    commands: all("SELECT key FROM idem").length,
    events: all("SELECT at, type, payload_json FROM events ORDER BY seq"),
  }));
  if (stored === null) return;
  const { events, commands } = stored;
  const by = new Map<string, number>();
  const since = new Map<string, number>();
  let connected = 0;
  for (const e of events) {
    const type = String(e.type);
    by.set(type, (by.get(type) ?? 0) + 1);
    const { agent_id: id = "" } = JSON.parse(String(e.payload_json)) as { agent_id?: string };
    if (type === "agent_connected") since.set(id, Number(e.at));
    if (type === "agent_offline") {
      connected += Number(e.at) - (since.get(id) ?? Number(e.at));
      since.delete(id);
    }
  }
  const last = Number(events.at(-1)?.at);
  for (const at of since.values()) connected += last - at;
  say(`\nWhat the relay stored: ${commands} commands`);
  say(`  agents were connected for ${(connected / 60_000).toFixed(1)} minutes in all`);
  say(`  ${events.length} events: ${[...by].map(([t, k]) => `${t} ${k}`).join(", ")}`);
};

const byItself = async (claude: string): Promise<void> => {
  await blocked(claude);
  await wakeAndCrash(claude);

  say("\nA new session takes the other task from start to end");
  const three = new Agent(claude, a, SESSION); // where nothing is left uncommitted
  const r = await three.ask(
    "Claim the farewell task, make the edit it asks for, and land it with crewlatch merge.",
  );
  check(landed("farewell", "See you"), "its commit is on origin's hack/main, and the room knows");
  if (tally.failed > 0) say(`  It says: ${r.answer.replace(/\s+/g, " ").slice(0, 500)}`);
  three.end();
  const merges = git(a, "rev-list", "--merges", "--count", "origin/hack/main").trim();
  check(merges === "0" && landed("greeting", "Good morning"), "one line of history, with both");
};

const blocked = async (claude: string): Promise<void> => {
  say("\nA claims the greeting task and edits its file");
  const one = new Agent(claude, a, SESSION);
  await one.ask("Claim the greeting task and make the edit it asks for. Don't mark the task done.");
  check(file(a, "greeting.js").includes("Good morning"), "A made its edit");
  const held = admin?.events.filter((e) => e.type === "task_claimed").length ?? 0;
  check(held === 1, "the room saw one claim");

  say("\nB tries to edit the same file in the other worktree");
  const two = new Agent(claude, b, SESSION);
  const no = await two.ask(
    'Read src/greeting.js, then use the Edit tool on it right away to say "Howdy". Do nothing else first.',
  );
  const reason = /src\/greeting\.js is leased by [^"\\]+/.exec(no.all)?.[0] ?? "";
  check(reason !== "", `B was told: ${reason}`);
  check(reason.length > 0 && reason.length <= 200, `in ${reason.length} characters (at most 200)`);
  check(file(b, "greeting.js").includes("Hello"), "B's copy is unchanged");
  say(`  B's answer: ${no.answer.replace(/\s+/g, " ").slice(0, 300)}`);

  say("\nB edits a file nobody holds");
  await two.ask('Read src/thanks.js, then use the Edit tool on it right away to say "Cheers".');
  check(file(b, "thanks.js").includes("Cheers"), "the edit went through");
  two.end();

  say("\nA lands its task, and nothing gets there any other way");
  const done = await one.ask("That's right. Now finish the greeting task and land it.");
  const ok = landed("greeting", "Good morning");
  check(ok, "A's commit is on origin's hack/main, and the room knows");
  if (!ok) say(`  A says: ${done.answer.replace(/\s+/g, " ").slice(0, 500)}`);
  one.end();
  // On top of what is there, so that git itself has nothing against it.
  const [tip, tree] = ["origin/hack/main", "origin/hack/main^{tree}"];
  const commit = git(b, "commit-tree", "-p", tip, "-m", "past the slot", tree).trim();
  const push = ["push", "origin", `${commit}:hack/main`];
  const by = spawnSync("git", push, { cwd: b, env: cleanEnv(), encoding: "utf8" });
  const why = /^crewlatch: .*/m.exec(by.stderr)?.[0] ?? "";
  check(by.status !== 0 && why !== "", `a push past the slot is refused: ${why}`);
  await sleep(1_500);
  const edits = metrics().filter((m) => m.event === "pre_edit" && m.ms !== undefined);
  const loud = edits.filter((m) => m.chars > 0);
  check(
    edits.length >= 3 && loud.length === 1,
    `${edits.length} edits were checked: 1 denied, and the others added nothing to the context`,
  );
  say(`  slowest check: ${Math.max(...edits.map((m) => m.ms))} ms`);
};

const wakeAndCrash = async (claude: string): Promise<void> => {
  say("\nAn urgent message wakes an idle session, and then its local process dies");
  if (!hasPython()) {
    say("  skipped: it needs python3 for a pseudo-terminal. See docs/demo.md, by hand.");
    return;
  }
  const args = ["--model", "haiku", "--plugin-dir", PLUGIN, "--settings", SETTINGS];
  args.push("--setting-sources", "project", "--permission-mode", "acceptEdits");
  // Git too: haiku may look at its own diff, and would then wait at a permission prompt.
  args.push(`--allowedTools=${TOOLS}`);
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
    const wrote = (word: string) => (): boolean => file(b, "thanks.js").includes(word);
    // Typed again if the prompt wasn't ready: our own prompt hook says when it was heard.
    const heard = (): boolean => locals().length > 0;
    await s.say('No task covers this: in src/thanks.js, change the text to "Later".', heard);
    const first = await until(wrote("Later"), 60_000);
    check(first, "with it running, a new session can edit what the last one was editing");
    if (!first && VERBOSE) say(s.seen().slice(-3_000));
    await sleep(4_000);
    const sent = Date.now();
    const text = "What does src/thanks.js say now? Just tell your user, in one short sentence.";
    await admin?.cmd("send", { to: "all", type: "question", priority: "urgent", text });
    const woke = () => metrics().find((m) => m.at >= sent && m.event === "prompt" && m.chars > 0);
    check(await until(() => woke() !== undefined, 15_000), "nobody typed, and a turn began");
    say(`  ${(woke()?.at ?? 0) - sent} ms after the message was sent`);
    await sleep(12_000); // it answers, and goes back to waiting
    const [server, another] = locals();
    if (server === undefined || another !== undefined) throw new Error("which process is it?");
    const shown = s.seen().length;
    process.kill(server.pid, "SIGKILL");
    await s.say('In src/thanks.js, change the text to "Ciao".', wrote("Ciao"), 1);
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
    traffic();
    say(tally.failed === 0 ? "\nEverything held." : `\n${tally.failed} checks FAILED.`);
  } else await byHand();
} catch (e) {
  tally.failed += 1;
  say(`\nThe demo stopped: ${e instanceof Error ? e.message : "unknown problem"}`);
} finally {
  await tearDown();
}
process.exit(tally.failed === 0 ? 0 : 1);
