// SPDX-License-Identifier: Apache-2.0
// A real Claude Code in a room, with a scripted model behind it.
import { Sandbox } from "../../../cli/src/probe/sandbox.js";
import { type Body, type Script, type Stub, startStub } from "../../../cli/src/probe/stub.js";
import { CLAUDE } from "./claude.js";
import { PLUGIN } from "./plugins.js";
import type { TestRoom } from "./room.js";

export const texts = (b: Body | undefined): string => JSON.stringify(b?.messages ?? []);
/**
 * What a request brings: all that came since Claude last spoke. Not only its
 * last message, because Claude Code may add notes of its own after a tool
 * result, for example that a command was slow.
 */
export const news = (b: Body): string => {
  const all = (b.messages ?? []) as Array<{ role?: string }>;
  return JSON.stringify(all.slice(all.findLastIndex((m) => m.role === "assistant") + 1));
};
/** The full path that our command gives Claude in case the shell doesn't know `crewlatch` (F62). */
export const fullPath = (b: Body): string => {
  const m = /`\\"([^`]+\/bin\/crewlatch)\\"`/.exec(texts(b));
  return m === null ? "no-full-path-given" : JSON.parse(`"${m[1]}"`);
};

export interface Side {
  sb: Sandbox;
  stub: Stub;
}
/** A Claude Code in the room. All of its tools are offered at once, so the script can call them. */
export const side = async (room: TestRoom, script: (s: Side) => Script, plugin = PLUGIN) => {
  const s = {} as Side;
  let answer: Script = () => [{ text: "ok" }];
  s.stub = await startStub((b, n) => answer(b, n));
  s.sb = new Sandbox(CLAUDE, plugin, s.stub, { ...process.env, ENABLE_TOOL_SEARCH: "false" }, room);
  answer = script(s);
  return s;
};
export const end = async (room: TestRoom, ...sides: Side[]): Promise<void> => {
  for (const s of sides) {
    await s.stub.close();
    s.sb.remove();
  }
  room.close();
};
