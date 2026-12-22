// SPDX-License-Identifier: Apache-2.0
// One edit as Claude Code makes it, for the tests of the edit gate.
import { join } from "node:path";
import { contextOf, type Proc, reasonOf, type World } from "./world.js";

/** Claude Code had stopped waiting before we could answer. */
export const gone = AbortSignal.abort();
let ids = 0;
export const toolId = (): string => `toolu_${++ids}`;

/** Our hook before the edit, and our hook after it if it ran. */
export const editIn = async (
  w: World,
  p: Proc,
  path: string,
  o: { before?: AbortSignal; after?: AbortSignal } = {},
) => {
  const i = { path: join(w.root, path), id: toolId(), session: p.session, cwd: w.root };
  const t = performance.now();
  const before = await p.hooks.handle({ event: "pre_edit", ...i }, o.before);
  const ms = performance.now() - t;
  const ran = reasonOf(before) === null || o.before === gone;
  const after = ran ? await p.hooks.handle({ event: "post_edit", ...i }, o.after) : {};
  return { reason: reasonOf(before), told: contextOf(after), ms };
};
