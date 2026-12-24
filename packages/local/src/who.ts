// SPDX-License-Identifier: Apache-2.0
// Which agent a Claude Code session is, for what that session runs in its shell:
// `crewlatch merge` and the git guard. They know the session (F68) but not the
// plugin's data folder (F45), so this is kept inside the git directory, next to
// the credentials. It is local, and nothing in it is secret.
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { IdSchema } from "@crewlatch/core";
import { z } from "zod";
import { isSessionId } from "./data.js";
import { writePrivate } from "./repo.js";

const WhoSchema = z.object({ agent: IdSchema, seen: z.number() });
const KEEP_MS = 30 * 86_400_000;

const dir = (commonDir: string): string => join(commonDir, "crewlatch", "sessions");
const read = (path: string): z.output<typeof WhoSchema> | null => {
  try {
    const r = WhoSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
};

/** Never throws: without it, a merge or a commit only knows less. */
export const writeWho = (commonDir: string, session: string, agent: string, now: number): void => {
  if (!isSessionId(session)) return;
  try {
    writePrivate(
      join(dir(commonDir), `${session}.json`),
      `${JSON.stringify({ agent, seen: now })}\n`,
    );
    for (const n of readdirSync(dir(commonDir))) {
      const p = join(dir(commonDir), n);
      const w = n.endsWith(".json") ? read(p) : { seen: now }; // another process may be writing
      if (w === null || now - w.seen > KEEP_MS) rmSync(p, { force: true });
    }
  } catch {
    // A read-only git directory, or a full disk.
  }
};

/** The session this command was started from, by Claude or with `!`. A person's terminal has none. */
export const sessionOf = (env: Readonly<Record<string, string | undefined>>): string | null => {
  const s = env.CLAUDE_CODE_SESSION_ID;
  return s === undefined || s === "" ? null : s;
};

export const readWho = (commonDir: string, session: string): string | null =>
  isSessionId(session) ? (read(join(dir(commonDir), `${session}.json`))?.agent ?? null) : null;
