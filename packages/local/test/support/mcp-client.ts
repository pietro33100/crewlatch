// SPDX-License-Identifier: Apache-2.0
// The least an MCP client can be: JSON-RPC lines over a pair of streams. Used
// in place of Claude Code, so a test sees exactly what is on the wire.
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

interface Message {
  id?: number;
  method?: string;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

export class McpClient {
  /** Every line the server wrote. */
  readonly lines: string[] = [];
  readonly notifications: string[] = [];
  private readonly waiting = new Map<number, (m: Message) => void>();
  private n = 0;
  private rest = "";

  constructor(
    out: Readable,
    private readonly into: Writable,
  ) {
    const utf8 = new StringDecoder("utf8");
    out.on("data", (d: Buffer) => {
      const parts = (this.rest + utf8.write(d)).split("\n");
      this.rest = parts.pop() ?? "";
      for (const line of parts) {
        this.lines.push(line);
        const m = JSON.parse(line) as Message;
        if (m.id !== undefined && m.method === undefined) this.waiting.get(m.id)?.(m);
        else if (m.method !== undefined) this.notifications.push(m.method);
      }
    });
  }

  private write(m: object): void {
    this.into.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  }

  request(method: string, params: object = {}): Promise<Record<string, unknown>> {
    const id = ++this.n;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), 15_000);
      this.waiting.set(id, (m) => {
        clearTimeout(timer);
        this.waiting.delete(id);
        if (m.result !== undefined) resolve(m.result);
        else reject(new Error(m.error?.message ?? "error"));
      });
      this.write({ id, method, params });
    });
  }

  async initialize(version = "2.1.355"): Promise<Record<string, unknown>> {
    const r = await this.request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "claude-code", version },
    });
    this.write({ method: "notifications/initialized" });
    return r;
  }

  async tools(): Promise<string[]> {
    const r = (await this.request("tools/list")) as { tools: Array<{ name: string }> };
    return r.tools.map((t) => t.name);
  }

  /** Calls a tool and returns its text. */
  async call(name: string, args: Record<string, unknown> = {}): Promise<string> {
    const r = (await this.request("tools/call", { name, arguments: args })) as {
      content: Array<{ text: string }>;
    };
    return r.content.map((c) => c.text).join("");
  }

  /** Calls `_hook` the way Claude Code's hooks do, and returns the parsed output. */
  async hook(event: string, input: Record<string, string> = {}): Promise<Record<string, unknown>> {
    return JSON.parse(await this.call("_hook", { event, ...input })) as Record<string, unknown>;
  }
}
