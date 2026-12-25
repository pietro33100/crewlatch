// SPDX-License-Identifier: Apache-2.0
// What both demos need: a relay, a Claude Code session to talk to, and a tally
// of checks.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { command } from "../../cli/src/claude.js";
import { sleep, until } from "../../cli/src/probe/sandbox.js";

/** Also shows what each session did. */
export const VERBOSE = process.argv.includes("--verbose");
export const SETTINGS = JSON.stringify({ enabledPlugins: { "crewlatch@inline": true } });

export const say = (s = ""): void => void process.stdout.write(`${s}\n`);
export const tally = { failed: 0 };
export const check = (ok: boolean, what: string): void => {
  if (!ok) tally.failed += 1;
  say(`  ${ok ? "ok  " : "FAIL"} ${what}`);
};

export const children = new Set<ChildProcess>();
export const endChildren = async (): Promise<void> => {
  for (const c of children) {
    if (c.exitCode !== null || c.signalCode !== null) continue;
    const gone = new Promise((r) => c.once("exit", r));
    c.kill("SIGTERM");
    await Promise.race([gone, sleep(5_000)]);
  }
};

/** Not the environment of a Claude Code session this may be running in. */
export const cleanEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(CLAUDECODE|CLAUDE_CODE_|CLAUDE_PID)/.test(k)),
  );

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const at = s.address();
      s.close(() => resolve(at !== null && typeof at === "object" ? at.port : 0));
    });
  });

/** Starts `crewlatch relay dev` with its rooms in `data`, and waits until it answers. */
export const startRelay = async (
  cli: string,
  data: string,
): Promise<{ url: string; secret: string }> => {
  const port = await freePort();
  const url = `ws://127.0.0.1:${port}`;
  say(`Starting the relay: crewlatch relay dev --port ${port} --data ${data}`);
  const args = [cli, "relay", "dev", "--port", String(port), "--data", data];
  const relay = spawn(process.execPath, args, { stdio: "ignore" });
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
  return { url, secret: readFileSync(join(data, "create-secret"), "utf8").trim() };
};

export type Row = Record<string, SQLOutputValue>;
/** Reads the one room of a relay's data folder, or returns null if there is none. */
export const readRoom = <T>(data: string, read: (all: (sql: string) => Row[]) => T): T | null => {
  const rooms = join(data, "rooms");
  const name = readdirSync(rooms).find((f) => f.endsWith(".db"));
  if (name === undefined) return null;
  const db = new DatabaseSync(join(rooms, name), { readOnly: true });
  try {
    return read((sql) => db.prepare(sql).all());
  } finally {
    db.close();
  }
};

export interface Metric {
  at: number;
  event: string;
  ms: number;
  chars: number;
  out?: string;
}
/** What the hooks wrote down in a repo's plugin data. */
export const metricsIn = (dir: string): Metric[] => {
  const p = join(dir, "metrics.jsonl");
  if (!existsSync(p)) return [];
  const lines = readFileSync(p, "utf8").trim().split("\n");
  return lines.map((l) => JSON.parse(l));
};

interface Msg {
  type: string;
  result?: string;
  total_cost_usd?: number;
  num_turns?: number;
  message?: { content?: Array<{ type: string; content?: unknown; text?: string }> };
}
export interface Turn {
  /** Everything said and done in it, as JSON. */
  all: string;
  answer: string;
  /** What Claude Code says it cost. */
  usd: number;
  steps: number;
}
/** A `claude -p` session that stays open between messages. */
export class Agent {
  readonly said: Msg[] = [];
  private readonly c: ChildProcess;
  constructor(
    claude: string,
    cwd: string,
    o: { plugin: string; tools: string; model: string; sources?: string },
    private readonly label = "",
  ) {
    const args = ["-p", "--model", o.model, "--plugin-dir", o.plugin, "--settings", SETTINGS];
    args.push("--setting-sources", o.sources ?? "project", "--permission-mode", "acceptEdits");
    args.push("--allowedTools", o.tools, "--no-session-persistence", "--verbose");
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
  async ask(text: string, ms = 120_000): Promise<Turn> {
    const from = this.said.length;
    const message = { role: "user", content: [{ type: "text", text }] };
    this.c.stdin?.write(`${JSON.stringify({ type: "user", message })}\n`);
    const turn = (): Msg[] => this.said.slice(from);
    const over = (): boolean => turn().some((m) => m.type === "result") || this.c.exitCode !== null;
    const done = (await until(over, ms)) && turn().some((m) => m.type === "result");
    if (VERBOSE) for (const m of turn()) say(`    ${this.label}${JSON.stringify(m).slice(0, 700)}`);
    if (!done) throw new Error("a session didn't finish its turn");
    const end = turn().find((m) => m.type === "result");
    return {
      all: JSON.stringify(turn()),
      answer: end?.result ?? "",
      usd: end?.total_cost_usd ?? 0,
      steps: end?.num_turns ?? 0,
    };
  }
  end(): void {
    this.c.stdin?.end();
  }
}
