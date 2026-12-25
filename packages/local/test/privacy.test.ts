// SPDX-License-Identifier: Apache-2.0
// Spec §12: what may leave a machine, and what never does. A whole session, with
// a canary in everything it reads, writes, runs and is told; then every frame
// that was sent. The same for a merge is in cli/test/merge-checks.test.ts.
import { writeFileSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { callTool } from "../src/tools.js";
import { task } from "./support/relay-imports.js";
import { git, type Proc, World } from "./support/world.js";

let w: World;
afterEach(async () => {
  vi.unstubAllEnvs();
  await w.stop();
});

/** Every field that a session sends, by command. The README's list says the same in words. */
const FIELDS: Record<string, readonly string[]> = {
  agent_offline: [],
  agent_status: ["status", "branch", "recent_paths", "task"],
  claim_task: ["id", "recent_paths", "branch"],
  contract_publish: ["name", "summary", "pointer", "task"],
  contract_subscribe: ["name"],
  lease_acquire: ["patterns", "mode", "ttl_min", "task", "auto"],
  lease_release: ["lease_ids"],
  lease_renew: ["lease_ids", "ttl_min"],
  send: ["to", "type", "text", "refs", "priority", "thread", "reply_to", "prompted"],
  task_update: ["id", "action", "note", "branch"],
};

it("sends what the room is for, and nothing of what Claude reads, writes, runs or is told", async () => {
  w = await World.create();
  vi.stubEnv("CREWLATCH_TEST_SECRET", "canary-env");
  writeFileSync(join(w.root, "src/a.ts"), "// canary-content\n");
  git(w.root, "add", "-A");
  git(w.root, "commit", "-q", "-m", "canary-commit");
  writeFileSync(join(w.root, "src/b.ts"), "// canary-uncommitted\n");

  const a = await w.online("s-a");
  const b = await w.online("s-b");
  const call = async (p: Proc, name: string, args: unknown): Promise<void> => {
    const r = await callTool(p.agent, name, args, 50);
    await w.hub.settle();
    expect(r.isError, `${name}: ${r.content.map((c) => c.text).join("")}`).not.toBe(true);
  };
  await a.agent.cmd("task_import", { tasks: [task("t1", { touches: ["lib/**"] })], approve: true });
  await w.hub.settle();
  const from = w.hub.sockets.map((s) => s.sentByClient.length);

  await a.hook("prompt", { prompt: "canary-prompt" });
  await a.edit("src/a.ts");
  await a.hook("post_edit", { path: join(w.root, "src/a.ts") });
  await a.hook("pre_bash", { cmd: "TOKEN=canary-command git push origin topic" });
  await a.hook("post_batch");
  await b.edit("src/a.ts"); // refused
  await call(a, "claim_task", { id: "t1" });
  await call(a, "lease", { action: "acquire", patterns: ["src/b.ts"] });
  await call(a, "contract", {
    action: "publish",
    name: "api",
    summary: "said on purpose",
    pointer: "src/a.ts#x",
  });
  await call(a, "send", { to: "all", type: "heads_up", text: "said on purpose" });
  await call(a, "task_update", { id: "t1", action: "progress", note: "said on purpose" });
  await call(a, "lease", { action: "release", patterns: ["src/b.ts"] });
  await call(a, "room_status", {});
  await call(b, "inbox", {});
  await a.hook("stop");
  await a.hook("session_end");

  const frames = w.hub.sockets.flatMap((s, i) => s.sentByClient.slice(from[i] ?? 0));
  const cmds = frames
    .filter((f) => f.startsWith("{"))
    .map((f) => JSON.parse(f) as { kind: string; type: string; payload: object });
  expect(cmds.length).toBeGreaterThan(8);
  for (const c of cmds.filter((x) => x.kind === "cmd")) {
    const extra = Object.keys(c.payload).filter((k) => FIELDS[c.type]?.includes(k) !== true);
    expect(extra, `fields of ${c.type}`).toEqual([]);
  }

  const all = w.hub.sockets.flatMap((s) => s.sentByClient);
  const text = all.join("\n");
  expect(text).toContain("said on purpose");
  expect(text).not.toContain("canary");
  for (const s of [w.root, homedir(), hostname()]) expect(text).not.toContain(s);
  expect(text).not.toMatch(new RegExp(`\\b${userInfo().username}\\b`));

  // The first frame of a connection says who it is.
  const hellos = all.filter((f) => f.includes('"hello"')).map((f) => JSON.parse(f));
  for (const h of hellos) {
    const known = ["v", "kind", "token", "agent", "agent_id", "last_seq"];
    expect(Object.keys(h).filter((k) => !known.includes(k))).toEqual([]);
    const about = ["machine_label", "cc_version", "branch"];
    expect(Object.keys(h.agent).filter((k) => !about.includes(k))).toEqual([]);
  }
});
