// SPDX-License-Identifier: Apache-2.0
// The v0.1 demo (spec §11): two people with a clone each, on the package as it
// goes to npm, and examples/tasks.yaml. The people make the room, join it and
// publish the plan, by answering y. Then each types one prompt and leaves. What
// is checked afterwards is what git, the relay's log and our own hooks recorded,
// not what Claude says about it.
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findClaude } from "../../cli/src/claude.js";
import { converse, hasPython, inTerminal } from "../../cli/src/probe/sandbox.js";
import { parseTasks } from "../../cli/src/tasks/file.js";
import { DataDir } from "../../local/src/data.js";
import { findRepo, repoKey } from "../../local/src/repo.js";
import { MARK, PID_FILE } from "./clean.js";
import {
  Agent,
  check,
  cleanEnv,
  endChildren,
  metricsIn,
  readRoom,
  say,
  startRelay,
  tally,
} from "./stage.js";

const HERE = fileURLToPath(new URL("..", import.meta.url)); // packages/plugin
const option = (name: string): string | undefined =>
  process.argv.find((x) => x.startsWith(`--${name}=`))?.slice(name.length + 3);
const MODEL = option("model") ?? "sonnet";
const LIMIT_MS = 12 * 60_000;
const BRANCH = "hack/main";

/** All that each person types, once. */
const PROMPT = [
  "Work through the Crewlatch tasks of this repo: claim one, do it, land it with crewlatch merge, then claim the next.",
  "Another person's agent is doing the same.",
  "If something you need is held by them, or nothing is ready yet, do other work, or wait 20 seconds and look again.",
  "Go on until room_status shows that every task is merged.",
  "I'm away, so settle things with the other agent and not with me.",
].join(" ");

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "crewlatch-demo-")));
const plugin = join(root, "package");
const cli = join(plugin, "bin", "crewlatch.mjs");
const origin = join(root, "origin.git");
const relayData = join(root, "relay");
const people = ["Ada", "Bo"].map((name, i) => ({ name, repo: join(root, i === 0 ? "a" : "b") }));
const [ada, bo] = people as [{ name: string; repo: string }, { name: string; repo: string }];
const plan = readFileSync(join(HERE, "..", "..", "examples", "tasks.yaml"), "utf8");
const TASKS = parseTasks(plan).tasks.map((t) => t.spec.id);

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();

const config = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
const data = new DataDir(join(config, "plugins", "data", "crewlatch-inline"));
const dataOf = (repo: string) => data.repo(repoKey(findRepo(repo)?.commonDir ?? ""));

/** A person types a command, and answers y to these questions. */
const types = async (
  who: { name: string; repo: string },
  args: string[],
  questions: string[] = [],
  env: NodeJS.ProcessEnv = {},
): Promise<string> => {
  say(`${who.name}:  crewlatch ${args.join(" ")}${questions.length > 0 ? "   (y)" : ""}`);
  // The plugin is loaded from the package below, not installed into your own Claude Code.
  const all = { ...cleanEnv(), CREWLATCH_CLAUDE: join(root, "none"), ...env };
  const c = inTerminal(process.execPath, [cli, ...args], who.repo, all);
  const r = await converse(
    c,
    questions.map((q) => [q, "y"] as const),
  );
  if (r.code !== 0) throw new Error(`crewlatch ${args[0]} failed:\n${r.out}`);
  return r.out;
};

const setUp = async (): Promise<void> => {
  cpSync(process.env.CREWLATCH_DEMO_PACKAGE ?? "", plugin, { recursive: true });
  const relay = await startRelay(cli, relayData);
  writeFileSync(join(root, PID_FILE), String(process.pid)); // for --clean

  // The project as it was before Crewlatch, on a git host, and each person's clone.
  const seed = join(root, "seed");
  cpSync(join(HERE, "demo", "project"), seed, { recursive: true });
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(origin, "config", "core.logAllRefUpdates", "always");
  git(root, "init", "-q", "-b", "main", seed);
  const identify = (repo: string): void => {
    git(repo, "config", "user.name", "demo");
    git(repo, "config", "user.email", "demo@example.invalid");
    git(repo, "config", "commit.gpgSign", "false");
  };
  identify(seed);
  git(seed, "add", ".");
  git(seed, "commit", "-q", "-m", "first");
  git(seed, "push", "-q", origin, "main");
  for (const { repo } of people) {
    git(root, "clone", "-q", origin, repo);
    identify(repo);
    mkdirSync(dataOf(repo).dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dataOf(repo).dir, MARK), ""); // for --clean, if this is cut short
  }

  say("\nFrom here on, the people type only this:");
  const tools = "Let Claude use them in this repo without asking? [y/N]";
  const created = await types(
    ada,
    ["room", "create", "--relay", relay.url, "--name", ada.name, "--shared", "package.json"],
    [`Push it, and switch this clone to ${BRANCH}? [y/N]`, tools],
    { CREWLATCH_CREATE_SECRET: relay.secret },
  );
  const invite = /Invite code: (\w+)/.exec(created)?.[1] ?? "";
  await types(
    bo,
    ["join", invite, "--name", bo.name],
    [`Switch this clone to ${BRANCH}? [y/N]`, tools],
  );
  for (const p of people) await types(p, ["guard", "install"]);
  writeFileSync(join(ada.repo, "tasks.yaml"), plan); // what /crewlatch:plan would draft
  await types(ada, ["tasks", "publish"], ["Do that now? [y/N]"]);
  await types(ada, ["tasks", "import", "--approve"]);
};

interface Log {
  events: Array<{ at: number; type: string; payload: Record<string, unknown> }>;
}
const log = (): Log["events"] =>
  readRoom(relayData, (all) =>
    all("SELECT at, type, payload_json FROM events ORDER BY seq").map((e) => ({
      at: Number(e.at),
      type: String(e.type),
      payload: JSON.parse(String(e.payload_json)) as Record<string, unknown>,
    })),
  ) ?? [];

const run = async (claude: string): Promise<void> => {
  const base = git(origin, "rev-parse", BRANCH);
  const pushes = (): number =>
    readFileSync(join(origin, "logs", "refs", "heads", BRANCH), "utf8")
      .trim()
      .split("\n").length;
  const before = pushes();

  say(`\nEach starts Claude Code (${MODEL}), types this, and leaves:\n  ${PROMPT}\n`);
  // What a person at the terminal would say yes to. The rest is refused, as nobody is there.
  const allowed = ["git", "node", "npm", "crewlatch", join(plugin, "bin", "crewlatch"), "sleep"];
  const bash = [...allowed, "echo"].map((c) => `Bash(${c} *)`);
  const tools = ["mcp__plugin_crewlatch_crewlatch__*", ...bash].join(" ");
  const from = Date.now();
  const o = { plugin, tools, model: MODEL, sources: "project,local" };
  const sessions = people.map((p) => new Agent(claude, p.repo, o, `${p.name} `));
  const turns = await Promise.all(sessions.map((s) => s.ask(PROMPT, LIMIT_MS)));
  const took = Date.now() - from;
  for (const s of sessions) s.end();

  const events = log();
  const of = (type: string) => events.filter((e) => e.type === type);
  const names = new Map<string, string>();
  const members = new Map(
    of("member_joined").map((e) => {
      const m = e.payload.member as { id: string; name: string };
      return [m.id, m.name];
    }),
  );
  for (const e of of("agent_registered")) {
    const a = e.payload.agent as { id: string; member_id: string };
    names.set(a.id, members.get(a.member_id) ?? "?");
  }
  const who = (id: unknown): string => names.get(String(id)) ?? "?";
  const claims = of("task_claimed").map((e) => ({
    id: String(e.payload.id),
    by: who(e.payload.agent_id),
  }));

  const claimed = claims.map((c) => `${c.by} ${c.id}`).join(", ");
  check(new Set(claims.map((c) => c.by)).size === 2, `both agents claimed work: ${claimed}`);

  const refused = people.flatMap((p, i) => {
    const reason = /src\/index\.js is leased by [^"\\]+? until [\d:]+/.exec(turns[i]?.all ?? "");
    const denied = metricsIn(dataOf(p.repo).dir).some((m) => m.out === "deny");
    return reason !== null && denied ? [`${p.name} was told: ${reason[0]}`] : [];
  });
  // Some look before they edit. That is good work, but it isn't a refused edit.
  const asked = people.filter((_, i) =>
    /conflict: those paths are leased by/.test(turns[i]?.all ?? ""),
  );
  const instead = asked.map((p) => `. ${p.name} asked for the lease first, and was refused that`);
  check(
    refused.length > 0,
    `an edit was refused${refused.map((r) => `. ${r}`).join("") || instead.join("")}`,
  );
  const final = join(root, "final");
  git(root, "clone", "-q", "-b", BRANCH, origin, final);
  const index = readFileSync(join(final, "src", "index.js"), "utf8");
  const both = ["parseLine", "formatMoney"].every((f) => index.includes(f));
  check(both, "and that file has both changes in the end, though nobody was asked");

  // Two tasks publish one each, and the third builds on both: so on somebody else's as well.
  // It heard of it when it claimed the task, and what landed imports that very function.
  const functions: Record<string, string> = { item: "parseLine", money: "formatMoney" };
  const receipt = join(final, "src", "receipt.js");
  const code = existsSync(receipt) ? readFileSync(receipt, "utf8") : "";
  const user = claims.filter((c) => c.id === "receipt-total").at(-1)?.by;
  const read = turns[people.findIndex((p) => p.name === user)]?.all ?? "";
  const theirs = of("contract_published").find(
    (e) =>
      who(e.payload.owner_agent) !== user &&
      new RegExp(`^import .*\\b${functions[String(e.payload.name)]}\\b`, "m").test(code) &&
      new RegExp(`Builds on contract ${String(e.payload.name)} v\\d+, at `).test(read),
  );
  check(
    theirs !== undefined,
    theirs === undefined
      ? `${user ?? "nobody"} built on a contract that the other agent published`
      : `${who(theirs.payload.owner_agent)} published the contract "${String(theirs.payload.name)}", and ${user}'s code uses it`,
  );

  const merged = of("task_merged").map((e) => String(e.payload.id));
  const all = TASKS.every((t) => merged.includes(t));
  check(all, `all tasks were merged, in this order: ${merged.join(", ")}`);
  const landed = pushes() - before;
  const merges = git(origin, "rev-list", "--merges", "--count", `${base}..${BRANCH}`);
  check(
    landed === merged.length && merges === "0",
    `nothing else was pushed to ${BRANCH}: ${landed} pushes, and one line of history`,
  );

  const kept = git(final, "diff", "--name-only", base, "HEAD", "--", "test", "tasks.yaml") === "";
  const test = spawnSync("npm", ["test"], { cwd: final, env: cleanEnv(), encoding: "utf8" });
  const passed = /^\S* ?pass (\d+)$/m.exec(test.stdout)?.[1] ?? "no";
  check(kept && test.status === 0, `in a new clone, ${passed} tests pass, and they are the plan's`);
  if (test.status !== 0) say(test.stdout.slice(-1_500));

  const sent = of("message_sent").filter((e) => {
    const m = e.payload.message as { from?: { kind?: string } };
    return m.from?.kind !== "system";
  });
  const usd = turns.reduce((n, t) => n + t.usd, 0);
  say(
    `\n${(took / 60_000).toFixed(1)} minutes, ${turns.map((t) => t.steps).join(" and ")} steps, $${usd.toFixed(2)} by Claude Code's count, ${sent.length} messages between them.`,
  );
  if (tally.failed > 0) {
    people.forEach((p, i) => {
      say(`${p.name}'s Claude says: ${turns[i]?.answer.replace(/\s+/g, " ").slice(0, 700)}`);
    });
  }
};

const tearDown = async (): Promise<void> => {
  await endChildren();
  // Ours alone: these two clones were made a few minutes ago, and only for this.
  const own = people.map((p) => (findRepo(p.repo) === null ? null : dataOf(p.repo).dir));
  if (process.argv.includes("--keep")) return say(`Kept: ${root}`);
  for (const d of own) if (d !== null) rmSync(d, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
};

try {
  const claude = findClaude(process.env, process.platform);
  if (claude === null) throw new Error("claude isn't on PATH");
  if (!hasPython()) throw new Error("this needs python3, for a terminal to answer questions in");
  await setUp();
  await run(claude);
  say(tally.failed === 0 ? "\nEverything held." : `\n${tally.failed} checks FAILED.`);
} catch (e) {
  tally.failed += 1;
  say(`\nThe demo stopped: ${e instanceof Error ? e.message : "unknown problem"}`);
} finally {
  await tearDown();
}
process.exit(tally.failed === 0 ? 0 : 1);
