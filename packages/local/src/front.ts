// SPDX-License-Identifier: Apache-2.0
// The front: the MCP server Claude Code starts, on the main thread. It answers
// `initialize` before doing anything else, never touches the network itself,
// and keeps running whatever goes wrong, because in an interactive session a
// crash here switches the edit gate off until the user reconnects it (F7, A11).
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { type CallToolResult, Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { LocalAgent, type OpenLink } from "./agent.js";
import { commandPath } from "./command-path.js";
import { DataDir, dataRoot } from "./data.js";
import { refreshGuard } from "./guard-files.js";
import { Hooks } from "./hooks.js";
import { Metrics } from "./metrics.js";
import { repoKey } from "./repo.js";
import { callTool, INSTRUCTIONS, listTools } from "./tools.js";
import { DEAF_GRACE_MS, WaitSocket } from "./wait.js";

export interface FrontOptions {
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  /** The Claude Code process: this process's parent (U3). */
  claudePid: number;
  version: string;
  openLink: OpenLink;
  /** The plugin that this server belongs to. */
  pluginRoot?: string;
  stdin?: Readable;
  stdout?: Writable;
  log?: (line: string) => void;
  /** Called once everything is flushed and closed. */
  onClosed?: () => void;
}

export interface Front {
  agent: LocalAgent;
  /** `goodbye` is false when Claude Code didn't ask for it: the waiter then speaks up. */
  close(goodbye?: boolean): void;
}

export const startFront = async (o: FrontOptions): Promise<Front> => {
  const log = o.log ?? (() => {});
  const started = Date.now();
  const data = new DataDir(dataRoot(o.env), log);
  let closed = false;
  let announced = false;
  let heard = false;
  let socketPath: string | null = null;

  const agent = new LocalAgent({
    cwd: o.env.CLAUDE_PROJECT_DIR ?? o.cwd,
    data,
    claudePid: o.claudePid,
    openLink: o.openLink,
    ...(o.pluginRoot === undefined ? {} : { cli: commandPath(o.pluginRoot, process.platform) }),
    log,
    onReady: () => {
      void server.sendToolListChanged().catch(() => {});
      announce();
    },
    onSession: () => writeRun(),
  });
  const metrics = new Metrics(
    () =>
      agent.repo.kind === "ready"
        ? join(data.repo(repoKey(agent.repo.repo.commonDir)).dir, "metrics.jsonl")
        : null,
    () => agent.session,
  );
  const hooks = new Hooks(agent, metrics);
  const waiting = new WaitSocket(
    () => agent.heard.take(),
    () => data.noteVerdict(agent.ccVersion, "u1", { verdict: "broken", by: "session" }, Date.now()),
    DEAF_GRACE_MS,
    hooks.waker,
  );

  const writeRun = (): void => {
    if (closed || socketPath === null) return;
    data.writeRun(o.claudePid, {
      pid: process.pid,
      socket: socketPath,
      cc_version: agent.ccVersion,
      session: agent.session,
      started,
    });
  };
  /**
   * Tells the shim and the waiter where we are. Only in a joined repo, and in
   * one go: if we crash right after our first answer, the note must be there.
   */
  const announce = (): void => {
    if (!agent.ready || announced) return;
    announced = true;
    data.clearWarning(String(o.claudePid)); // a reconnected server may need to be missed again
    socketPath = waiting.listen(() => {
      socketPath = null;
      data.removeRun(o.claudePid, process.pid, false);
    });
    writeRun();
    setImmediate(refresh);
  };
  /** The git guard in this repo is a copy, so an update of the plugin doesn't reach it (ADR 0014). */
  const refresh = (): void => {
    if (o.pluginRoot === undefined || agent.repo.kind !== "ready") return;
    const bundle = join(o.pluginRoot, "dist", "guard.js");
    const from = { bundle, version: o.version, node: process.execPath };
    if (refreshGuard(agent.repo.repo, from, agent.repo.config.integration_branch)) {
      log("brought this repo's git guard up to date");
    }
  };

  const server = new Server(
    { name: "crewlatch", version: o.version },
    {
      capabilities: { tools: { listChanged: true } },
      ...(agent.ready ? { instructions: INSTRUCTIONS } : {}),
    },
  );
  server.setRequestHandler("tools/list", () => ({
    tools: listTools(agent).map((t) => ({
      ...t,
      inputSchema: t.inputSchema as { type: "object" },
    })),
  }));
  server.setRequestHandler("tools/call", async (req, ctx): Promise<CallToolResult> => {
    const { name, arguments: args } = req.params;
    if (name === "_hook") {
      // If this process was held up, Claude Code may have given up on the call
      // already, and its cancellation (F54) is next in line behind the call.
      await new Promise((r) => setImmediate(r));
      const out = await hooks.handle(args, ctx.mcpReq.signal);
      if (agent.ready && !heard && !data.listHook) {
        heard = true;
        data.noteVerdict(agent.ccVersion, "u1", { verdict: "ok", by: "session" }, Date.now());
      }
      return { content: [{ type: "text", text: JSON.stringify(out) }] };
    }
    try {
      return { ...(await callTool(agent, name, args)) };
    } catch {
      log("a tool call failed");
      return {
        content: [{ type: "text", text: "Crewlatch had an internal problem." }],
        isError: true,
      };
    }
  });
  server.oninitialized = () => {
    agent.ccVersion = server.getClientVersion()?.version ?? null;
    announce();
    // Connecting waits for this, so a short probe of the server costs the relay nothing.
    agent.begin();
  };
  server.onerror = (e) => log(`mcp: ${e.name}`);

  const close = (goodbye = true): void => {
    if (closed) return;
    closed = true;
    agent.close();
    metrics.flush();
    hooks.waker.close();
    // Before the line is cut, so that a waiter on it knows this for a goodbye.
    if (goodbye) data.removeRun(o.claudePid, process.pid);
    waiting.close();
    o.onClosed?.();
  };
  server.onclose = () => close();
  await server.connect(new StdioServerTransport(o.stdin, o.stdout));
  return { agent, close };
};
