// SPDX-License-Identifier: Apache-2.0
// A stand-in for the Messages API on 127.0.0.1: scripted replies, and every
// request kept. The real `claude` talks to it through ANTHROPIC_BASE_URL, so a
// probe costs no tokens, needs no login, and shows exactly what a model sees.
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type Block = { text: string } | { tool: string; input: Record<string, unknown> };
export interface Body {
  model?: string;
  stream?: boolean;
  tools?: Array<{ name: string }>;
  messages?: unknown[];
  system?: unknown;
}
/** Answers the n-th request (from 0) that offers tools: the main conversation. */
export type Script = (body: Body, n: number) => Block[] | Promise<Block[]>;

export interface Stub {
  url: string;
  /** Main-conversation requests only. */
  requests: Body[];
  close(): Promise<void>;
}

const send = (res: ServerResponse, type: string, data: object): void => {
  res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
};

export const startStub = async (script: Script): Promise<Stub> => {
  const requests: Body[] = [];
  let served = 0;
  const error = (res: ServerResponse, status: number): void => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end('{"type":"error","error":{"type":"invalid_request_error","message":"stub"}}');
  };
  let own = "";
  const server = createServer((req, res) => {
    // Spec §12: for programs on this machine, not for a web page that found the port.
    if (req.headers.origin !== undefined || req.headers.host !== own) return error(res, 403);
    const parts: Buffer[] = [];
    req.on("data", (d: Buffer) => parts.push(d));
    req.on("end", () => void answer());
    const answer = async (): Promise<void> => {
      const path = new URL(req.url ?? "/", "http://stub").pathname;
      if (req.method !== "POST" || path !== "/v1/messages") {
        res.writeHead(req.method === "HEAD" ? 200 : 404, { "Content-Type": "application/json" });
        res.end(
          req.method === "HEAD"
            ? undefined
            : '{"type":"error","error":{"type":"not_found_error","message":"stub"}}',
        );
        return;
      }
      let body: Body;
      try {
        body = JSON.parse(Buffer.concat(parts).toString("utf8")) as Body;
      } catch {
        return error(res, 400);
      }
      const main = (body.tools?.length ?? 0) > 0;
      const id = ++served;
      let blocks: Block[] = [{ text: "ok" }];
      if (main) {
        requests.push(body);
        blocks = await script(body, requests.length - 1);
      }
      const content = blocks.map((b, i) =>
        "tool" in b
          ? { type: "tool_use", id: `toolu_stub_${id}_${i}`, name: b.tool, input: b.input }
          : { type: "text", text: b.text },
      );
      const stop_reason = content.some((c) => c.type === "tool_use") ? "tool_use" : "end_turn";
      const message = {
        id: `msg_stub_${id}`,
        type: "message",
        role: "assistant",
        model: body.model,
        stop_sequence: null,
      };
      const usage = { input_tokens: 10, output_tokens: 10 };
      if (body.stream !== true) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ...message, content, stop_reason, usage }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      send(res, "message_start", {
        message: { ...message, content: [], stop_reason: null, usage },
      });
      content.forEach((c, index) => {
        const isText = "text" in c;
        const content_block = isText ? { type: "text", text: "" } : { ...c, input: {} };
        const delta = isText
          ? { type: "text_delta", text: c.text }
          : { type: "input_json_delta", partial_json: JSON.stringify(c.input) };
        send(res, "content_block_start", { index, content_block });
        send(res, "content_block_delta", { index, delta });
        send(res, "content_block_stop", { index });
      });
      send(res, "message_delta", { delta: { stop_reason, stop_sequence: null }, usage });
      send(res, "message_stop", {});
      res.end();
    };
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  own = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: `http://${own}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};
