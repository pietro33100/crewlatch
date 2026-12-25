// SPDX-License-Identifier: Apache-2.0
// The command's contact with the outside world, so tests can stand in for it.
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { ClientSocket } from "../../local/src/client/client.js";
import { VERSION } from "../../local/src/version.js";
import { type ClaudeSaid, runClaude } from "./claude.js";

export interface Io {
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  platform: NodeJS.Platform;
  /** This build's version. */
  version: string;
  /** The plugin this command was shipped in. */
  pluginRoot: string;
  out(line: string): void;
  err(line: string): void;
  /** A person at a terminal. Claude's Bash tool isn't one, so it is never asked (A12). */
  interactive: boolean;
  ask(question: string): Promise<string>;
  /** Like ask, without showing what is typed. */
  askSecret(question: string): Promise<string>;
  fetch: typeof fetch;
  /** Runs Claude Code's own command. Null if it isn't there. */
  claude(args: readonly string[], cwd: string): Promise<ClaudeSaid | null>;
  open?: (url: string) => ClientSocket;
  /** How long to wait for the relay before giving up on it. */
  connectMs?: number;
  /**
   * Calls `f` when someone wants this process to end, instead of just ending.
   * Returns a way to go back to that.
   */
  onInterrupt?(f: () => void): () => void;
}

/** A problem the person can act on. Its message is shown as it is. */
export class Fail extends Error {}
/** The command was typed wrong. */
export class Usage extends Fail {}
/** Ctrl-C at a question. */
export class Cancelled extends Fail {
  constructor() {
    super("cancelled");
  }
}

const prompt = (question: string, hidden: boolean): Promise<string> =>
  new Promise((resolve, reject) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      // readline echoes through this method; show the question, then nothing.
      const quiet = rl as unknown as { _writeToOutput: (s: string) => void };
      quiet._writeToOutput = (s) => {
        if (s.startsWith(question)) process.stdout.write(question);
      };
    }
    rl.once("SIGINT", () => {
      reject(new Cancelled());
      rl.close();
    });
    // Ctrl-D, or a terminal that went away: that's no answer, so not a yes either.
    let answered = false;
    rl.once("close", () => {
      if (!answered) process.stdout.write("\n");
      resolve("");
    });
    rl.question(question, (answer) => {
      answered = true;
      resolve(answer.trim());
      rl.close();
      if (hidden) process.stdout.write("\n");
    });
  });

export const nodeIo = (): Io => ({
  env: process.env,
  cwd: process.cwd(),
  platform: process.platform,
  version: VERSION,
  pluginRoot: join(dirname(fileURLToPath(import.meta.url)), ".."),
  out: (l) => void process.stdout.write(`${l}\n`),
  err: (l) => void process.stderr.write(`${l}\n`),
  interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
  ask: (q) => prompt(q, false),
  askSecret: (q) => prompt(q, true),
  fetch: globalThis.fetch,
  claude: (args, cwd) => runClaude(process.env, process.platform, args, cwd),
  onInterrupt: (f) => {
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    for (const s of signals) process.on(s, f);
    return () => {
      for (const s of signals) process.off(s, f);
    };
  },
});
