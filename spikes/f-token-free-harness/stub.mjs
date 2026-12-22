// A loopback stand-in for the Messages API: scripted replies, every request recorded.
// Zero dependencies. The real `claude` binary talks to it through ANTHROPIC_BASE_URL.
import { createServer } from 'node:http';

const sse = (res, type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);

/** blocks: [{text}] or [{tool, input}] */
const toContent = (blocks, n) =>
  blocks.map((b, i) =>
    b.tool !== undefined
      ? { type: 'tool_use', id: `toolu_stub_${n}_${i}`, name: b.tool, input: b.input }
      : { type: 'text', text: b.text },
  );

/**
 * reply(body, i) → blocks for the i-th main-loop request (one that offers tools).
 * Requests without tools (session titles and the like) get "ok".
 */
export async function startStub(reply) {
  const requests = [];
  const other = [];
  let main = 0;
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (d) => (raw += d));
    req.on('end', async () => {
      const path = new URL(req.url, 'http://x').pathname;
      if (req.method !== 'POST' || path !== '/v1/messages') {
        other.push(`${req.method} ${path}`);
        res.writeHead(req.method === 'HEAD' ? 200 : 404, { 'Content-Type': 'application/json' });
        return res.end(req.method === 'HEAD' ? undefined : '{"type":"error","error":{"type":"not_found_error","message":"stub"}}');
      }
      const body = JSON.parse(raw);
      const isMain = Array.isArray(body.tools) && body.tools.length > 0;
      requests.push({ t: Date.now(), main: isMain, body });
      const n = requests.length;
      const blocks = isMain ? await reply(body, main++) : [{ text: 'ok' }];
      const content = toContent(blocks, n);
      const stop_reason = content.some((c) => c.type === 'tool_use') ? 'tool_use' : 'end_turn';
      const base = { id: `msg_stub_${n}`, type: 'message', role: 'assistant', model: body.model, stop_sequence: null };
      const usage = { input_tokens: 10, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
      if (body.stream !== true) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ...base, content, stop_reason, usage }));
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      sse(res, 'message_start', { message: { ...base, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } });
      content.forEach((c, index) => {
        if (c.type === 'text') {
          sse(res, 'content_block_start', { index, content_block: { type: 'text', text: '' } });
          sse(res, 'content_block_delta', { index, delta: { type: 'text_delta', text: c.text } });
        } else {
          sse(res, 'content_block_start', { index, content_block: { ...c, input: {} } });
          sse(res, 'content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(c.input) } });
        }
        sse(res, 'content_block_stop', { index });
      });
      sse(res, 'message_delta', { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 10 } });
      sse(res, 'message_stop', {});
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    other,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  };
}
