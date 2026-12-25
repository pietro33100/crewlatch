// SPDX-License-Identifier: Apache-2.0
// Telling a person from Claude. Claude's shells have its session's id, also in
// a terminal that it opened itself (F68).
import { sessionOf } from "../../local/src/who.js";
import { Fail, type Io } from "./io.js";

/** A person at a terminal outside Claude Code: the only one we ask anything. */
export const personHere = (io: Io): boolean => io.interactive && sessionOf(io.env) === null;

/** What only a person may do, in a terminal of their own. */
export const personOnly = (io: Io, what: string): void => {
  if (sessionOf(io.env) === null) return;
  throw new Fail(
    `only a person can run \`crewlatch ${what}\`, in a terminal outside Claude Code. Nothing was changed`,
  );
};

/** Only a clear yes is one. */
export const saysYes = async (io: Io, question: string): Promise<boolean> =>
  /^y(es)?$/i.test(await io.ask(`${question} [y/N] `));
