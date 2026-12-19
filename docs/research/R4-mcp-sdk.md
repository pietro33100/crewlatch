# R4: MCP TypeScript SDK and protocol, for the AgentRoom local agent process

- **Date read:** 2026-12-19
- **Sources:** npm registry (`npm view`, plus `npm pack` of `@modelcontextprotocol/sdk@1.32.3`, `@modelcontextprotocol/server@2.6.0`, `@modelcontextprotocol/core@2.6.0` and `@modelcontextprotocol/client@2.6.0` into a scratch dir, where I read the `.d.mts` and `.mjs` files); https://github.com/modelcontextprotocol/typescript-sdk (README, `docs/`, releases, issues); https://ts.sdk.modelcontextprotocol.io/v2/ (migration pages); https://modelcontextprotocol.io/specification/2026-07-28/ (changelog, versioning, tools, discover, stdio, subscriptions, schema); https://code.claude.com/docs/en/mcp and https://code.claude.com/docs/en/channels-reference (how Claude Code, the client, behaves).
- **Labels:** "src" means I checked the fact in the published package source. "UNCONFIRMED" means I did not verify it.

## 1. Versions, packages, runtime

- **Two maintained lines.**
  - **v1** is `@modelcontextprotocol/sdk`, latest `1.32.3`, published 2026-12-17. Its only dist-tag is `latest`.
  - **v2** splits into packages: `@modelcontextprotocol/server`, `/client` and `/core`, all at `2.6.0`, published 2026-12-17.
  - v2 also has optional adapters: `/node` 2.1.3, `/express` 2.0.3, `/hono` 2.0.2, `/fastify` 2.0.1. There is also `/server-legacy` 2.6.0, the frozen SSE and OAuth-AS helpers, marked "Deprecated".
  - v2.0.0 shipped on 2026-07-27, after alphas from 2026-04-01 (npm `time`).
- **Status per the v1 README (1.32.3):** "This is v1.x … the maintenance line. It implements the MCP spec up to 2025-11-25. Support for the 2026-07-28 spec is not planned for v1.x". v1 "continues to receive bug fixes and security updates for at least six months after the v2 release (2026-07-27)". That guarantees v1 support only until about 2027-01-27.
- **GitHub README (main branch = v2):** "The `main` branch is v2, the stable release line. It implements the 2026-07-28 MCP spec". New projects are pointed to v2.
- **Node engines:** v1 needs `node >=18`. v2 `server` and `core` need `node >=20`. Node 24 LTS satisfies both.
- **Zod:**
  - v1 lists `zod` as a peer dependency, `^3.25 || ^4.0`, and imports `zod/v4` internally.
  - v2 lists `zod ^4.2.0` as a regular dependency. The migration guide says "Zod v3 is no longer supported."
  - With zod 4.0 to 4.1, v2 falls back to a bundled converter that "drops `.describe()` text". Use zod 4.2 or later; the current zod is `4.6.7`.
  - v2 accepts any Standard Schema (Zod v4, Valibot, ArkType). The README example uses `import * as z from 'zod/v4'`.
- **ESM/CJS:** both lines ship both formats.
  - v1 has `"type":"module"`, with `dist/esm` and `dist/cjs` and a wildcard `./*` export, so you import from `@modelcontextprotocol/sdk/server/mcp.js`.
  - v2 ships `.mjs` and `.cjs` with explicit subpaths: `.`, `./stdio`, `./validators/ajv`, `./validators/cf-worker`, `./ext/{tasks,events,skills}` and a conditional `./_shims`.
- **v2 moved stdio to a subpath:** `StdioServerTransport` and `serveStdio` come from `@modelcontextprotocol/server/stdio`. The root barrel does not export them (migration guide; also visible in src). Codemod: `npx @modelcontextprotocol/codemod@latest v1-to-v2 .`

## 2. Dependency footprint

- **v1** has 17 runtime dependencies: `ajv`, `ajv-formats`, `zod`, `zod-to-json-schema`, `express` ^5.2.1, `express-rate-limit`, `cors`, `hono`, `@hono/node-server`, `jose`, `raw-body`, `content-type`, `cross-spawn`, `eventsource`, `eventsource-parser`, `pkce-challenge` and `json-schema-typed`. A dry-run install (`npm i … --dry-run`) of v1 plus zod adds **95 packages**.
- **v2 `server`** has 3 dependencies: `zod ^4.2.0`, `@opentelemetry/api ~1.9.0` (added in 2.5.0, telemetry off by default) and `@modelcontextprotocol/core` (whose only dependency is zod). A dry-run install adds **4 packages**. Express, Hono and Fastify now live in the separate adapter packages.
- **Avoiding the HTTP dependencies with v1 (src):** if you import only `server/mcp.js`, `server/index.js` and `server/stdio.js`, the import graph is `zod`, `zod/v3`, `zod/v4-mini`, `ajv`, `ajv-formats`, `zod-to-json-schema` and `node:process`. Express, Hono, cors, jose, eventsource and cross-spawn are not imported, so a bundler drops them, but `npm install` still downloads all 95 packages.
- **Ajv in v2 (src):** Ajv 8.18.0 and its dependencies (`fast-uri` 3.1.9, `fast-deep-equal`, `json-schema-traverse`) are vendored into `dist/ajvProvider-*.mjs`, which is about 298 KB unminified. The `./_shims` `node` condition selects `AjvJsonSchemaValidator`.

## 3. API surface (v2 2.6.0; v1 differences noted)

- **High-level `McpServer` and low-level `Server`.** `McpServer` wraps a `Server`, reachable as `mcp.server`, "useful for advanced operations like sending notifications" (src docblock). Low-level `Server` advertises the capabilities you give it verbatim, and you must handle every method you declare.
- **`registerTool(name, config, cb)`:**
  - `config` accepts `title`, `description`, `inputSchema`, `outputSchema`, `annotations`, `icons`, `_meta` (`Record<string, unknown>`) and `scopeChallenge` (src).
  - In v2, `inputSchema` should be a schema object such as `z.object({...})`. A raw shape still works but is `@deprecated`.
  - v1 1.32.3 accepts a raw shape or a schema object.
- **`tool()`** is deprecated in v1 ("Use `registerTool` instead") and **removed in v2**.
- **Handler signature:** v2 calls `(args, ctx)`, or `(ctx)` when there is no `inputSchema`; v1 calls `(args, extra)`. `ctx.mcpReq.signal` aborts when the transport closes. v2 aborts in-flight handlers on close, where v1 let them finish.
- **Tool errors:** the handler can return `{ content, isError: true }`. If it throws, `McpServer` converts the error into an `isError: true` result (src: `createToolError`). Input that fails validation also becomes an `isError` result.
- **`outputSchema` and `structuredContent`:**
  - The SDK validates `structuredContent` against `outputSchema` before sending ("The runtime check always runs", docs/servers/tools.md).
  - Since 2.5.0, a result that has `structuredContent` but no `content` gets a text block added automatically. Return `content: []` to keep the old behaviour.
- **Annotations, from the 2026-07-28 schema:** all of them are "hints", and "Clients should never make tool use decisions based on ToolAnnotations received from untrusted servers".

  | Hint | Default |
  |---|---|
  | `readOnlyHint` | false |
  | `destructiveHint` | true (meaningful only when `readOnlyHint` is false) |
  | `idempotentHint` | false |
  | `openWorldHint` | true |

  `title` is optional.
- **How Claude Code uses annotations:** `readOnlyHint` makes it "run the tool's calls in parallel with other read-only calls". `idempotentHint` or `readOnlyHint` lets it retry a call that was pending when a connection dropped. (code.claude.com/docs/en/mcp)
- **Tool `_meta` keys that Claude Code reads** (code.claude.com/docs/en/mcp):
  - `anthropic/alwaysLoad` loads the tool upfront instead of deferring it behind tool search.
  - `anthropic/maxResultSizeChars` raises the 50,000-character threshold at which a result is saved to a file, up to 500,000.
  - `anthropic/requiresUserInteraction: true` forces a permission prompt on every call.
- **`_meta` key rules (schema):** a key may have a prefix of dot-separated labels ending in `/`, preferably reverse DNS. Prefixes whose second label is `modelcontextprotocol` or `mcp` (for example `io.modelcontextprotocol/`) are reserved.

## 4. Dynamic tools

- **`RegisteredTool` (src, both lines)** has `enabled: boolean` and the methods `enable()`, `disable()`, `update({...})` and `remove()`.
  - `disable()`, `enable()` and `remove()` are wrappers over `update({ enabled })` and `update({ name: null })`. Every `update()` calls `sendToolListChanged()` automatically. So does a new `registerTool()`.
  - Disabled tools are filtered out of `tools/list`. Calling one returns `ProtocolError(InvalidParams, "Tool X disabled")`.
- **`mcp.sendToolListChanged()`** is a no-op when not connected (`if (this.isConnected())`). To debounce, set `debouncedNotificationMethods: ['notifications/tools/list_changed']` in `ProtocolOptions` (both lines); it coalesces parameterless notifications sent in the same tick.
- **Declaring the capability:**
  - **v2:** passing `capabilities: { tools: {} }` to the constructor installs `tools/list` and `tools/call` immediately, "even with zero registrations". `listChanged` defaults to `true` unless you set it to false explicitly (migration guide; src: `listChanged ?? true`).
  - **v1:** the tool handlers and the `tools` capability are installed lazily on the first `registerTool`.
- **Registering after connect:** in both lines `registerCapabilities()` throws once a transport is attached ("Cannot register capabilities after connecting to transport", src).
  - In **v1**, registering the *first* tool after `connect()` therefore throws.
  - **Workaround for v1:** register all tools before connecting and `disable()` the ones you don't need.
  - **In v2,** declare `tools` in the constructor and you can register later.
- **Spec (2026-07-28):** the tool set "MAY change over time … but MUST NOT vary per-connection". On a modern-era connection, `list_changed` is delivered only on a `subscriptions/listen` stream the client opened with `toolsListChanged: true`.
- **Claude Code:** it supports `list_changed`. In an interactive session it re-fetches the lists; with `-p` or the Agent SDK it refreshes only tools.

## 5. Server `instructions`

- **Where to set them:** `ServerOptions.instructions?: string`, the second constructor argument (both lines).
  - On the legacy era the SDK returns them in `InitializeResult.instructions`.
  - On 2026-07-28 they go in `DiscoverResult.instructions`, described as "Optional natural-language guidance for LLMs on how to use this server effectively". src: `_ondiscover` spreads `this._instructions`.
- **Claude Code:** "Claude Code delivers it to Claude as context when the server connects" (channels-reference).
  - Server instructions, and descriptions of tools that load upfront, are truncated at **4,096 characters**.
  - Descriptions of tools loaded through tool search are truncated at **16,384**. Override both with `CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH`.
  - With tool search on, only tool names and server instructions load at session start (code.claude.com/docs/en/mcp).

## 6. Custom notifications and `capabilities.experimental`

- **Sending:** use `mcp.server.notification({ method, params })`.
  - **v2 (src):** `assertNotificationCapability` checks only spec methods, and `notification()` takes the generic `Notification` type, so arbitrary methods are allowed.
  - **v1:** `Server<…, NotificationT = Notification>`; arbitrary methods are allowed too.
- **Claude Code channels** (channels-reference, which uses v1 low-level `Server`):
  - Declare `capabilities: { experimental: { 'claude/channel': {} } }`.
  - Emit `notifications/claude/channel` with `{ content: string, meta?: Record<string,string> }`. `meta` keys must be identifiers matching `[A-Za-z0-9_]`; others are "silently dropped".
  - "Claude Code doesn't acknowledge notifications": `await` resolves once the message is written to the transport.
  - Channels are a research preview and need `--channels` or `--dangerously-load-development-channels`.
- **v2 typing:** `experimental` payloads are "typed as JSON-compatible objects"; a `Record<string, unknown>` value fails with TS2322.
- **`capabilities.extensions`:** new in 2026-07-28. Keys need a prefix, for example `io.modelcontextprotocol/tasks`. Claude Code's channels still use `experimental`.
- **Era constraint:** on 2026-07-28, stdio servers write only responses, request-scoped notifications and notifications for an active `subscriptions/listen`. "The server MUST NOT send notification types the client has not explicitly requested."
  - Claude Code's v2 runtime "Doesn't register a channel server that connects on the newer revision, because that revision can't carry channel messages". `MCP_PROTOCOL_NEGOTIATION=legacy` keeps a server on the old handshake.

## 7. Protocol revision and era negotiation

- **Latest revision:** "The current protocol version is 2026-07-28". The previous one is 2025-11-25.
- **Major changes in 2026-07-28:**
  - No `initialize` handshake; MCP is stateless and every request carries `_meta` (`io.modelcontextprotocol/protocolVersion`, `clientCapabilities`, `clientInfo`).
  - A mandatory `server/discover`.
  - `subscriptions/listen` replaces unsolicited change notifications.
  - `ping` and `logging/setLevel` are removed.
  - MRTR (`InputRequiredResult`) replaces server-to-client requests.
  - Results must carry `resultType`, and list results carry `ttlMs` and `cacheScope`.
  - Roots, Sampling and Logging are **deprecated** (SEP-2577), with the advice to "log to `stderr` (stdio)".
- **v2 SDK serving modes** (docs/protocol-versions.md, support-2026-07-28):
  - `server.connect(new StdioServerTransport())` is **legacy era only**. The default `SUPPORTED_PROTOCOL_VERSIONS` are `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05` and `2024-10-07`. With that list, `server/discover` is never registered (src).
  - `serveStdio(() => buildServer(), { legacy?: 'serve'|'reject' })` serves both eras and pins one factory instance per connection.
- **Claude Code client runtimes** (code.claude.com/docs/en/mcp):
  - The "v1 runtime" is built on SDK 1.x. The "v2 runtime" is built on SDK 2.0 and is the default from v2.1.232 (with feature flags) or v2.1.274.
  - On v2 it "Asks … stdio … servers whether they support the newer revision". It may skip re-asking a stdio server for 7 days.
  - `MCP_SDK_GENERATION` (`v1`/`v2`) and `MCP_PROTOCOL_NEGOTIATION` (`auto`/`legacy`) override these choices.
- **Probe spawns a second process.** The v2 client's `StdioClientTransport` in `versionNegotiation: 'auto'` mode "runs on a short-lived sibling process spawned from the same parameters (one extra spawn per connect; its stderr is discarded)" (client 2.6.0 d.ts). A legacy server's error reply, or no reply within the timeout, triggers fallback to `initialize`.
  - Whether Claude Code uses the base transport, and therefore spawns the sibling, is **UNCONFIRMED**.

## 8. Shutdown and logging

- **Spec (stdio):** the client closes stdin, waits, then escalates to SIGTERM and then SIGKILL. "Servers SHOULD exit promptly when their standard input is closed". The server "MUST NOT write anything to its stdout that is not a valid MCP message" and "MAY write UTF-8 strings to stderr".
- **How Claude Code stops a stdio server:** on macOS and Linux "Claude Code sends `SIGINT`, then `SIGTERM` if the process is still running 100 milliseconds later, then `SIGKILL` after a further 400 milliseconds". On Windows it closes stdin, then kills the process tree after 300 ms.
- **v2 `StdioServerTransport` (src):** it listens for stdin `end` and `close` and closes itself, firing `onclose`. "A server that holds no other keep-alive handles will then exit naturally."
  - A write failure, or exceeding `maxBufferSize` (default 10 MB), also closes the transport.
- **v1 `StdioServerTransport` (src):** it listens only for `data` and `error`. **It does not detect stdin EOF**, so you must watch `process.stdin` yourself.
- **Neither SDK installs SIGINT or SIGTERM handlers** (src grep).
- **Logger gotcha in v2 (src):** the default `logger` is `{ debug: console.debug, warn: console.warn }`, and in Node `console.debug` writes to **stdout**. No call site emits `debug` in 2.6.0, but pass `logger` explicitly to be safe. `console.warn` and `console.error` go to stderr.
- **MCP logging:** `sendLoggingMessage` and `ctx.mcpReq.log` are deprecated (SEP-2577). Log to stderr instead.

## 9. Bundling with esbuild

- **v2 (src):** I found no dynamic `require` in the server or core runtime chunks. The only `require("ajv/dist/runtime/…")` and `require("ajv-formats/dist/formats")` strings are inside Ajv codegen tagged templates, which Ajv only uses for standalone code; they are not real calls.
  - `sideEffects` is declared.
  - Tree-shaking PRs #3254, #3256 and #3257 landed in December 2026, and 2.5.0 notes "Smaller bundles".
  - Use `platform: 'node'` so the `./_shims` `node` condition resolves (its `default` condition also maps to the Node shim).
- **Known open issue:** #3388 "[v2] McpServer bundles @opentelemetry/api even when tracing and metrics are disabled" (opened 2026-12-19). It is a size issue, not a functional one.
- **Ajv codegen:** Ajv compiles validators with `new Function` at runtime. That is fine on Node; the problem only appears in CSP or edge environments. **UNCONFIRMED** whether v2 needs Ajv at all for tool calls: zod validates the inputs, and Ajv is the default `jsonSchemaValidator` "for elicitation response validation".
- **v1:** `ajv`, `ajv-formats` and `zod-to-json-schema` are CommonJS. An ESM-format esbuild bundle may need the banner `import{createRequire}from'module';const require=createRequire(import.meta.url);` if any of them `require()` a Node builtin. ajv 8 depends on `require-from-string`, which requires `module`. **UNCONFIRMED.**
- I did not run an actual esbuild bundle, because esbuild is not installed and I was told not to install anything. **UNCONFIRMED.** I saw no esbuild-specific breakage in the GitHub issue search (#213 was a CJS top-level-await problem in the SSE client, closed 2025-11).

## 10. Spec limits relevant to tools

- **Tool names** "SHOULD be between 1 and 128 characters", be case-sensitive, use only `A-Za-z0-9_-.` and be unique per server. The SDK warns on violations (src: `/^[A-Za-z0-9._-]{1,128}$/`), so `_hook` is valid.
- **Claude Code names** plugin-bundled server tools `mcp__plugin_<plugin>_<server>__<tool>`; any character outside `A-Za-z0-9_-` becomes `_`.
- **`inputSchema`** must be an object with `type: "object"`, defaulting to JSON Schema 2020-12. For no parameters the recommended schema is `{ "type": "object", "additionalProperties": false }`.
- **Claude Code output limits:**
  - A warning appears when output exceeds 10k tokens. The default maximum is 25k tokens (`MAX_MCP_OUTPUT_TOKENS`).
  - Text results over 50,000 characters are saved to a file unless the tool sets `_meta["anthropic/maxResultSizeChars"]`.
  - The idle timeout for stdio tool calls is 30 minutes.
- **Optional input limit:** `maxToolInputElements` (v2) caps the number of array elements and object members in `tools/call` arguments. It is off by default.

## 11. Snippets (current recommended API: `@modelcontextprotocol/server` 2.6.0 + zod 4.6, Node 24)

```ts
import { McpServer, type RegisteredTool } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';

const log = (...a: unknown[]) => console.error('[agentroom]', ...a); // stderr ONLY, never stdout

const mcp = new McpServer(
  { name: 'agentroom', version: '0.1.0' },
  {
    instructions: 'AgentRoom: how/when to use these tools (keep < 4,096 chars).',
    capabilities: {
      tools: { listChanged: true },           // v2: installs tools/list+call now, even with 0 tools
      experimental: { 'claude/channel': {} }, // Claude Code channel listener
    },
    debouncedNotificationMethods: ['notifications/tools/list_changed'],
    logger: { warn: log, debug: () => {} },   // default debug sink is console.debug = stdout
  },
);

// Register a tool with a zod input schema; return text content
const post: RegisteredTool = mcp.registerTool(
  'post_message',
  {
    title: 'Post message',
    description: 'Post a message to the room.',
    inputSchema: z.object({ text: z.string().max(4000).describe('Message body') }),
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: false },
    _meta: { 'anthropic/alwaysLoad': true },
  },
  async ({ text }, ctx) => {
    if (ctx.mcpReq.signal.aborted) return { content: [], isError: true };
    return { content: [{ type: 'text', text: `posted (${text.length} chars)` }] };
  },
);

// Runtime changes: each call auto-emits notifications/tools/list_changed (debounced)
post.disable();                    // hidden from tools/list; tools/call -> "Tool post_message disabled"
post.enable();
post.update({ description: 'Post a message (room: main).' });
post.remove();
mcp.sendToolListChanged();         // manual emit; no-op when not connected

// Stdio transport: legacy (2025-11-25) era ONLY, which is required for claude/channel delivery
await mcp.connect(new StdioServerTransport());
// (Both eras would be: serveStdio(() => buildServer()) from '@modelcontextprotocol/server/stdio')

// Custom / experimental notification to the client
await mcp.server.notification({
  method: 'notifications/claude/channel',
  params: { content: 'bob: review done', meta: { room: 'main', sender: 'bob' } },
});

// Graceful shutdown: stdin EOF + SIGINT/SIGTERM; Claude Code escalates SIGINT -> +100ms SIGTERM -> +400ms SIGKILL
let closing = false;
async function shutdown(why: string): Promise<void> {
  if (closing) return;
  closing = true;
  log('shutdown:', why);           // do sync, sub-100ms cleanup first
  await mcp.close().catch(() => {});
  process.exit(0);
}
mcp.server.onclose = () => void shutdown('transport closed');   // v2 fires on stdin EOF
process.stdin.once('end', () => void shutdown('stdin end'));     // needed on v1; harmless on v2
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(s, () => void shutdown(s));
```

**v1 equivalents (1.32.3):**

- Import `McpServer` from `@modelcontextprotocol/sdk/server/mcp.js` and `StdioServerTransport` from `@modelcontextprotocol/sdk/server/stdio.js`.
- `registerTool`, `RegisteredTool`, `mcp.server.notification` and `instructions` have the same shape as in v2.
- Unlike v2, you must register every tool before `connect()` and watch stdin EOF yourself.

## Implications for AgentRoom

1. **Use v2 `@modelcontextprotocol/server` 2.6.x with `zod` ≥4.2.** It installs 4 packages instead of 95, has no Express or Hono, and stays maintained. v1 support is guaranteed only until about 2027-01-27.
2. **Connect with `mcp.connect(new StdioServerTransport())`, which keeps the connection on the legacy era. Do not use `serveStdio`.** A 2026-07-28 connection "can't carry channel messages", so `notifications/claude/channel` would be dropped.
3. **Hold off on 2026-07-28 for now.** Revisit only when Claude Code documents channel delivery on 2026-07-28, which today it says is impossible.
4. **Always declare `capabilities.tools` in the constructor, even in the no-config "zero tools" mode.** Then `tools/list` returns `[]` instead of -32601, and tools can be added later without restarting the process.
5. **Register all 8 tools (7 model tools plus `_hook`) up front and toggle them with `enable()`/`disable()`.** This works on both SDK lines and makes `list_changed` automatic. Debounce `notifications/tools/list_changed`.
6. **Return tools in a stable order.** The spec says SHOULD, for prompt-cache hits, and `McpServer` lists them in registration order (object key order).
7. **`_hook` is a valid name.** Nothing in MCP hides a tool from the model; "hook-only" must be enforced by AgentRoom (a description saying it is not for the model, argument validation, or a shared secret). **UNCONFIRMED:** whether Claude Code's `_meta.ui.visibility` (MCP Apps) can hide a tool from the model.
8. **Set annotations deliberately.** `readOnlyHint: true` on read and list tools gives parallel calls and safe retries. Default hints count as destructive and open-world; set `openWorldHint: false` for room-local tools.
9. **Send channel pushes with `mcp.server.notification()`.** Declare `experimental['claude/channel']: {}`, keep `meta` keys to `[A-Za-z0-9_]`, and expect no acknowledgement. Delivery must be idempotent or tracked on the AgentRoom side.
10. **Keep the instructions under 4,096 characters and put the critical routing rules first.** Claude Code truncates longer text, and the instructions are the main hook for tool search.
11. **Never write to stdout.** Route all logs through `console.error` or a stderr logger, and pass `logger` to `McpServer`, because its default debug sink is stdout.
12. **Shut down within about 100 ms of SIGINT.** Handle SIGINT, SIGTERM and stdin EOF. Keep cleanup synchronous and fast (remove lockfiles, deregister); SIGKILL arrives about 500 ms after SIGINT.
13. **The process may be a throwaway probe spawn.** It can also be killed quickly, so defer side effects such as joining a room, taking locks or announcing presence until `mcp.server.oninitialized` fires, not at process start. Whether Claude Code actually spawns the probe sibling is UNCONFIRMED.
14. **Keep tool results under 50,000 characters,** or set `anthropic/maxResultSizeChars`. Otherwise Claude Code moves the result to a file.
15. **Bundle with esbuild `platform: 'node'`, `format: 'esm'`, target `node24`.** The v2 code has no dynamic requires and vendors Ajv, and the bundle will include `@opentelemetry/api` (#3388). Smoke-test the bundled server over stdio in CI, since I could not run an actual bundle here.
