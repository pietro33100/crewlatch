# R5: Relay runtimes (Cloudflare Durable Objects and Node) and MCP Agent Mail prior art

- **Date read:** 2026-12-19. Package versions were checked with `npm view` on 2026-12-19. Local checks ran on macOS with Node v24.18.0.
- **Sources:** developers.cloudflare.com (Durable Objects: limits, pricing, SQLite storage API, state API, base API, WebSockets best practices and API, alarms, lifecycle, rules, migrations; Workers: pricing, limits, Vitest integration, Wrangler configuration; D1 pricing), blog.cloudflare.com ("Durable Objects: Easy, Fast, Correct — Choose three"), nodejs.org (v24 sqlite and globals docs, previous releases), github.com/nodejs/Release `schedule.json`, github.com/websockets/ws (README, doc/ws.md), github.com/WiseLibs/better-sqlite3 (README, docs/api.md, releases), and github.com/Dicklesworthstone/mcp_agent_mail (README, LICENSE).
- **Conventions:** "UNCONFIRMED" means I could not find the fact stated in an official source. "(local)" means I checked it myself on this machine.

---

## A. Cloudflare Durable Objects (DO)

### A1. SQLite-backed storage
- **SQLite is the default and, in practice, required.** "Cloudflare recommends all new Durable Object namespaces use the SQLite storage backend." Creating new KV-backed namespaces is no longer supported for accounts that don't already have one. The Workers Free plan offers only SQLite. Source: https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/ and /platform/pricing/.
- **The storage type can't be changed later.** "Storage type is immutable once a namespace exists." There is no KV-to-SQLite migration yet ("will be available in the future"). Source: /reference/durable-objects-migrations/.
- **`ctx.storage.sql.exec(query, ...bindings)`** returns a `SqlStorageCursor` with `next()`, `toArray()`, `one()` (throws unless exactly one row), `raw()`, `columnNames`, `rowsRead` and `rowsWritten`. A query can hold several statements separated by `;`, but bindings and the cursor apply only to the last one. `ctx.storage.sql.databaseSize` gives the size in bytes. Source: /api/sqlite-storage-api/.
- **SQL transaction statements are not allowed:** "`sql.exec()` cannot execute transaction-related statements like `BEGIN TRANSACTION` or `SAVEPOINT`." Use `ctx.storage.transactionSync(cb)` instead. The callback must be synchronous, its return value is passed through, and "If `callback()` throws an exception, the transaction will be rolled back." The docs don't describe nesting (UNCONFIRMED). An async `ctx.storage.transaction(fn)` also exists. Its `txn` object is obsolete on SQLite, because every `ctx.storage` call inside it is part of the transaction.
- **Implicit atomicity:** "Any series of write operations with no intervening `await` will automatically be submitted atomically."
- **Synchronous KV API** (`ctx.storage.kv.get/put/delete/list`, SQLite classes only) is stored in a hidden table, `__cf_kv`, that the SQL API can't query.
- **Point-in-time recovery** covers SQL and KV data for "any point in time in the past 30 days". The calls are `getCurrentBookmark()`, `getBookmarkForTime(ts)` and `onNextSessionRestoreBookmark(bm)`, usually followed by `ctx.abort()`. "PITR is not supported in local development." Source: /api/sqlite-storage-api/.
- **Limits** (https://developers.cloudflare.com/durable-objects/platform/limits/):
  - **Storage per object:** 10 GB (Paid). The FAQ says "(10 GB on Workers Paid, or 1 GB on the Free plan)", and a full database fails with `SQLITE_FULL`. The main table lists only 10 GB, so the page contradicts itself.
  - **Storage per account:** unlimited on Paid, 5 GB on Free.
  - **Columns per table:** 100. Rows per table are unlimited.
  - **Size caps:** "Maximum string, BLOB or table row size | 8 MB"; "Maximum SQL statement length | 100 KB".
  - **Parameters:** "Maximum bound parameters per query | 100"; 32 arguments per SQL function; 50 bytes per LIKE or GLOB pattern.
  - **CPU:** 30 s per request by default, configurable up to 5 min. "Each incoming HTTP request or WebSocket *message* resets the remaining available CPU time to 30 seconds."
  - **Classes per account:** 500 on Paid, 100 on Free.
  - **Throughput:** "An individual Object has a soft limit of 1,000 requests per second". Beyond that, the object queues requests, then returns an "overloaded" error.
- **Wrangler config, legacy flow:** `"migrations": [{ "tag": "v1", "new_sqlite_classes": ["Room"] }]`. Classes declared with `new_classes` get `legacy-kv` storage.
- **Wrangler config, new declarative flow:** `"exports": { "Room": { "type": "durable-object", "storage": "sqlite" } }`, plus `durable_objects.bindings` if the Worker reaches the class through `env`.
  - The two flows exclude each other: "Durable Object entries in `exports` are mutually exclusive with `migrations`". After a deploy that uses `exports`, "subsequent deploys cannot return to the legacy `migrations` array".
  - Lifecycle changes apply only on `wrangler deploy`, not on `wrangler versions upload`.
  - Source: /reference/durable-objects-migrations/.

### A2. Single-threaded execution, input gates and output gates
- **One thread per object:** "Each Durable Object is a single-threaded, globally-unique instance with its own persistent storage." Synchronous JS never interleaves, but code can interleave at an `await`. Source: /best-practices/rules-of-durable-objects/.
- **Input gate:** "While a storage operation is executing, no events shall be delivered to the object except for storage completion events." Source: https://blog.cloudflare.com/durable-objects-easy-fast-correct-choose-three/.
- **Output gate:** "any new outgoing network messages will be held back until the write has completed". If the write fails, the held messages are discarded and the object restarts. The rules page lists "responses, fetch requests" as covered. Whether `ws.send()` frames count as gated outgoing messages is UNCONFIRMED in the docs, though they are outgoing network messages.
- **Interleaving exception:** "Non-storage I/O like `fetch()` or writing to R2 allows other requests to interleave." The rules page and the blog differ on the details. A handler that calls only the synchronous `sql.exec` and has no `await` therefore runs as one atomic step, which gives one command at a time per room for free.
- **`blockConcurrencyWhile(cb)`** has "a 30 second timeout", and a throw resets the object. Use it for constructor initialization and migrations only. If a call takes about 5 ms, it caps the object at roughly 200 req/s, so don't use it per request. It isn't needed for SQLite calls because they're synchronous. Source: /api/state/.
- **Routing:** use one DO per coordination unit (room), addressed by a deterministic name with `getByName()`. Don't build a single global DO.

### A3. WebSocket Hibernation API
- **`ctx.acceptWebSocket(ws, tags?)`** lets the object hibernate while sockets stay open. Plain `ws.accept()` doesn't, and it bills duration for the whole connection. Each socket can have at most 10 tags of up to 256 characters each. The limit is "a maximum of 32,768 WebSocket connections per Durable Object". Source: /api/state/.
- **`ctx.getWebSockets(tag?)`** excludes disconnected sockets but may still return sockets in `CLOSING`. `ctx.getTags(ws)` returns a socket's tags.
- **Handlers:**
  - `webSocketMessage(ws, msg: string | ArrayBuffer)` "is not called for control frames".
  - `webSocketClose(ws, code, reason, wasClean)`: with compatibility date ≥ 2026-04-07 (`web_socket_auto_reply_to_close`), the runtime completes the close handshake. Older dates must call `ws.close()` or clients see `1006`.
  - `webSocketError(ws, error)` is "Called by the system when a non-disconnection error occurs".
  - Source: /api/base/.
- **Attachments:** `ws.serializeAttachment(v)` and `deserializeAttachment()`. "Maximum serialized size is 16,384 bytes". The attachment is lost when either side closes, and you must call serialize again after any change. Source: /best-practices/websockets/.
- **Auto-response without waking the object:**
  - `ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(req, res))` sets an exact-match text request and its reply. Each string is limited to 2,048 characters.
  - Auto-responses "will not incur additional wall-clock time, and so they will not be charged" (pricing footnote).
  - `ctx.getWebSocketAutoResponseTimestamp(ws)` returns the time of the last auto-reply sent on that socket. It works as a free liveness probe that can be read when the object wakes.
- **Protocol pings:** "Incoming ping frames receive automatic pong responses." "Ping/pong handling does not interrupt hibernation." Incoming protocol pings are not billed.
- **The object can't ping clients while hibernated.** `setTimeout` and `setInterval` prevent hibernation, so a hibernating DO can't send pings on a timer. Server-side detection of dead clients has to rely on close events, error events, alarms and auto-response timestamps. How fast the runtime notices a silently dropped client and fires `webSocketClose` is UNCONFIRMED.
- **Lost on hibernation:** "In-memory state is reset". On the next event, "the Durable Object is re-initialized and its `constructor` runs". Keep the constructor cheap.
- **Lifecycle timing:** an idle object that can hibernate hibernates "after 10 seconds of inactivity". One that can't is evicted after 70–140 s idle and is billed while it waits. Hibernation requires no pending timers, no unfinished I/O or `waitUntil`, no standard (non-hibernation) WebSocket and no outbound WebSocket. Source: /concepts/durable-object-lifecycle/.
- **Message size:** "32 MiB (only for received messages)". The limit for sent messages is UNCONFIRMED.
- **Batching:** sending many small messages can overwhelm a DO. The docs suggest batching 10–100 messages per frame, or every 50–100 ms.
- **Deploys:** "A forced code update disconnects WebSockets attached to the running instance". This happens with the `immediate` strategy, or when `max_delay` passes before the object hibernates. Clients must reconnect and resync.
- **Event timeout:** `ctx.setHibernatableWebSocketEventTimeout(ms)` sets the longest time one WebSocket event may run, up to 7 days.

### A4. Alarms
- **One alarm per object:** "Each Durable Object is able to schedule a single alarm at a time". Calling `setAlarm(epochMs)` again "will override the existing alarm". To handle several timers, store them in SQL and re-arm the alarm for the earliest one. Source: https://developers.cloudflare.com/durable-objects/api/alarms/.
- **Delivery and retries:** delivery is at-least-once. If `alarm()` throws, it retries with exponential backoff "starting at a 2-second delay", "up to 6 retries", and only for the latest `setAlarm`. `alarm(alarmInfo)` receives `{ retryCount, isRetry }`. Only one `alarm()` runs at a time. Handlers must be idempotent because an alarm "may occasionally fire more than once".
- **Handler behavior:**
  - Inside the handler, `getAlarm()` returns `null` unless the alarm was re-set.
  - Calling `deleteAlarm()` inside `alarm()` prevents retries only on a best-effort basis.
  - With compatibility date ≥ 2026-02-24, `deleteAll()` also clears the alarm.
- **Waking:** an alarm wakes an inactive object, and the constructor runs first. Check `getAlarm()` before arming in the constructor.
- **Limits and billing:** the alarm handler has a 15-minute wall-time limit (Workers limits page). Each `setAlarm()` is billed as 1 row written. Each alarm invocation counts as 1 request and accrues duration while it runs.

### A5. Pricing (https://developers.cloudflare.com/durable-objects/platform/pricing/)
- **Plans:** DOs are available on both Workers Free and Paid. Free gets SQLite only. Paid has a $5/month minimum per account.
- **Requests:** Free includes 100,000/day. Paid includes 1M/month, then $0.15 per million. Requests include "HTTP requests, RPC sessions, WebSocket messages, and alarm invocations."
- **WebSocket billing:** "a 20:1 ratio is applied to incoming WebSocket messages", so 100 messages count as 5 requests. Outgoing messages and incoming protocol pings are free. Opening a WebSocket counts as 1 request.
- **Duration:** Free includes 13,000 GB-s/day. Paid includes 400,000 GB-s/month, then $12.50 per million GB-s.
  - Duration is billed on a fixed 128 MB allocation and counts wall-clock time while the object is active, or idle but unable to hibernate.
  - "Idle objects that are eligible to hibernate incur no duration charges."
- **SQLite storage:** billing started in January 2026 (no earlier than 2026-01-07).
  - **Rows read:** 5M/day on Free. Paid includes 25B/month, then $0.001 per million.
  - **Rows written:** 100,000/day on Free. Paid includes 50M/month, then $1.00 per million.
  - **Stored data:** 5 GB total on Free. Paid includes 5 GB-month, then $0.20 per GB-month.
  - Deletes and `setAlarm` count as rows written.
  - Counting follows D1 rules: "Indexes will add an additional written row when writes include the indexed column", and a full scan counts every row it scans (https://developers.cloudflare.com/d1/platform/pricing/).
  - If a Free daily limit is exceeded, "further operations on your Durable Objects may fail with an error". Free limits reset at 00:00 UTC.
- **Front Worker:** a WebSocket upgrade through the routing Worker counts as 1 Worker request, and "WebSocket messages routed through a Worker do not count as requests". Workers Free allows 100k requests/day and 10 ms CPU per invocation (https://developers.cloudflare.com/workers/platform/pricing/).
- **Cloudflare's own hibernation example:** 100 objects × 100 sockets, 1 msg/min per client, 10 ms each. This costs about $3.15 for requests plus $12.50 for duration, **$20.65/month** including the $5 minimum. Without hibernation, 100 always-active objects cost **$419.30/month**, mostly duration.
- **My estimate for a 48 h hackathon:** one room, 4 agents plus about 2 human CLIs.
  - **Duration, worst case:** the room never hibernates. 0.125 GB × 86,400 s = 10,800 GB-s per UTC day, which is under the Free limit of 13,000/day. A second room that never hibernates would go over it.
  - **Requests, heavy case:** each agent sends 1 message every 10 s for 24 h, which is 34,560 messages/day, or ≈1,730 billed requests. Alarms at ≤1/min add ≤1,440, and reconnects add a few hundred. The total is about 3.5k/day, far below 100k.
  - **Rows written are the tightest Free limit.** At about 4 rows per mutating command (event, state and index rows), 34,560 commands/day would be ≈138k rows, over the 100k/day Free cap. At 1 command per 30 s per agent it would be ≈46k, which fits.
  - **On Paid,** everything stays inside the included quotas, so the hackathon costs **$5** (the minimum) and overage ≈ $0.

### A6. Tooling
- **Wrangler:** the current major is 4, latest 4.176.0 (2026-12-17). `@cloudflare/workers-types` is at 5.20261217.1. Cloudflare's config docs say: "Cloudflare recommends using `wrangler.jsonc` for new projects", and some newer features exist only in JSON config. Source: https://developers.cloudflare.com/workers/wrangler/configuration/.
- **The Vitest pool package was renamed.** npm's deprecation message reads: "`@cloudflare/vitest-pool-workers` has been renamed to `@cloudflare/vitest-plugin`. This package will not receive future updates." Its last release was 0.23.0 (2026-10-07).
  - The replacement is `@cloudflare/vitest-plugin` 1.13.0 (2026-12-17), with peer `vitest ^4.1.0 || ^5.0.0`. The latest vitest is 5.1.2.
  - Configure it with `cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })` in `vitest.config.ts`. A codemod handles the move: `npx @cloudflare/codemods vitest:pool-workers-to-vitest-plugin`.
  - The integration "Implements isolated per-test-file storage". Source: https://developers.cloudflare.com/workers/testing/vitest-integration/.
- **Test APIs** (`cloudflare:test`; `env` and `exports` come from `cloudflare:workers`):
  - `runInDurableObject(stub, cb)` and `runDurableObjectAlarm(stub)`, which returns a boolean.
  - `listDurableObjectIds(ns)` and `reset()`.
  - `evictDurableObject(stub, { webSockets: "hibernate" | "close" })`. The default "hibernate" means the suite can **test resume after hibernation**.
  - `evictAllDurableObjects()` and `abortAllDurableObjects()`.
  - Source: /workers/testing/vitest-integration/test-apis/.

## B. Node runtime

### B1. `node:sqlite` compared with better-sqlite3
- **Status:** "Stability: 1.2 - Release candidate". Its history: v24.15.0 "SQLite is now a release candidate"; v22.13.0 and v23.4.0 "no longer behind `--experimental-sqlite` but still experimental"; added in v22.5.0. It can only be imported with the `node:` scheme. Source: https://nodejs.org/docs/latest-v24.x/api/sqlite.html.
- **(local) Node v24.18.0:** `node -e "require('node:sqlite')"` exits 0 with **empty stderr**, and a `process.on('warning')` listener gets nothing, so there is **no flag and no ExperimentalWarning**. The bundled SQLite is `process.versions.sqlite` = 3.53.1.
- **API:**
  - `new DatabaseSync(path, { open, readOnly, enableForeignKeyConstraints=true, timeout (busy ms), defensive=true (since v24.14), readBigInts, returnArrays, limits, ... })`.
  - Database methods: `exec`, `prepare`, `close`, `function`, `aggregate`, `createSession`/`applyChangeset`, `serialize`/`deserialize`, `setAuthorizer`, `createTagStore`, `location`, plus the `isTransaction` and `isOpen` properties. `sqlite.backup()` is a module-level async function.
  - `StatementSync` methods: `run`, `get`, `all`, `iterate`, `columns`, `setReadBigInts`, `setReturnArrays` and the named-parameter flags.
- **No transaction helper.** (local) `typeof db.transaction === 'undefined'`. Use `exec('BEGIN IMMEDIATE')` and `COMMIT`/`ROLLBACK` in try/finally, which is a few lines of code. The API is synchronous, matching DO `sql.exec`.
- **better-sqlite3:**
  - **Version:** 13.2.0 (2026-11-14), `engines.node >=22`, MIT.
  - **Binaries:** v13.0.0 moved to N-API (node-addon-api), and "now prebuilt binaries are published directly with the `better-sqlite3` code itself". When no prebuild matches, it compiles with node-gyp, which needs python and a C++ toolchain. (local) `npm pack --dry-run` lists `prebuilds/` for darwin, linux (glibc), linuxmusl and win32, each in x64 and arm64. The tarball is 11.6 MB, 27.8 MB unpacked.
  - **Transactions:** `db.transaction(fn)` with `.deferred`, `.immediate` and `.exclusive` variants. Nested calls become savepoints. "Transaction functions do not work with async functions." Source: docs/api.md.
- **Docker:** `node:sqlite` needs no native dependencies, so any `node:24`/`node:26` slim or alpine image works and `npm ci` needs no toolchain. better-sqlite3 13 now ships glibc and musl prebuilds, so alpine and arm64 work without a toolchain, but it adds about 28 MB and ties us to its release cadence for SQLite updates.

### B2. WebSocket server
- **Built-in WebSocket is client-only.** Node's global `WebSocket` is "A browser-compatible implementation" of the client: added in v21.0.0/v20.10.0, unflagged in v22.0.0, "No longer experimental" in v22.4.0. The v24 docs list no WebSocket server, so server code needs the `http` `'upgrade'` event plus a library. The browser-style client also has no `ping()` method, so a Node client that wants protocol pings must use `ws`. Source: https://nodejs.org/docs/latest-v24.x/api/globals.html.
- **`ws`:** 8.23.4 (2026-12-18), `engines.node >=10`, with optional peers `bufferutil` and `utf-8-validate` (not needed on current Node).
- **`ws` server options** (https://github.com/websockets/ws/blob/master/doc/ws.md):
  - `maxPayload` "Defaults to 104857600 (100 MiB)". Set it much lower.
  - `perMessageDeflate` is off by default on the server. The README warns it "adds a significant overhead in terms of performance and memory consumption".
  - `autoPong` defaults to `true`, and `maxPendingAutoPongs` defaults to 60.
  - `closeTimeout` defaults to 30000.
  - "Use of `verifyClient` is discouraged". Authenticate in the HTTP `'upgrade'` handler with `noServer: true` and `handleUpgrade()`.
- **Liveness:** the README heartbeat pattern sets `isAlive = true` on `'pong'`, and an interval runs every 30 s: `if (ws.isAlive === false) return ws.terminate(); ws.isAlive = false; ws.ping();`. `close()` performs the handshake (bounded by `closeTimeout`), while `terminate()` destroys the socket.
- **Backpressure:** `ws.bufferedAmount` counts the bytes queued but not yet written (including framing). The `send(data, opts, cb)` callback fires "when `data` is written out". Combine the two to drop or disconnect slow consumers.

### B3. Node LTS lines (https://raw.githubusercontent.com/nodejs/Release/main/schedule.json)
- **Node 22 "Jod":** Maintenance LTS since 2025-10-21. EOL **2027-04-30**.
- **Node 24 "Krypton":** LTS since 2025-10-28, **Maintenance since 2026-10-20**. EOL **2028-04-30**.
- **Node 25:** EOL 2026-06-01.
- **Node 26 "Lithium" is out** (2026-05-05). It has been **Active LTS since 2026-10-28** and reaches EOL **2029-04-30**. The latest is v26.15.1 (nodejs.org/en/about/previous-releases).
- **Node 27:** starts 2027-04-22 under the new schedule: "Starting with Node.js 27, the release cycle will be annual and every major version will move to LTS status". Node 20 is EOL.

## C. Prior art: MCP Agent Mail (https://github.com/Dicklesworthstone/mcp_agent_mail)
- **Status:** the README marks it as superseded by a Rust rewrite (`mcp_agent_mail_rust`) and in maintenance mode, and the repo About text says "Deprecated". It is a Python FastMCP server (HTTP, plus STDIO).
- **License:** "MIT License (with OpenAI/Anthropic Rider)". The Rust rewrite has the same title and rider.
  - The rider names "OpenAI, L.L.C.; Anthropic, PBC; any of their respective Affiliates" as Restricted Parties, and says "no rights are granted to any Restricted Party".
  - It bars providing the software or derivatives to them ("You may not provide, disclose, distribute, sublicense, sell, lease, lend, host"), and defines "use" to include testing, benchmarking and indexing.
  - Every distribution must "include this rider provision unmodified". A breach "automatically and immediately terminates the permissions".
  - Source: https://raw.githubusercontent.com/Dicklesworthstone/mcp_agent_mail/main/LICENSE.
  - **Consequence:** Crewlatch is built with Claude and released under its own license, so it must not copy, vendor, port, run or benchmark this code. Borrow ideas only, from public descriptions. I read only the README and LICENSE, no source files.
- **Storage:** messages are Markdown files with JSON frontmatter, committed to a Git repo. Each message has a canonical copy plus per-recipient inbox and outbox copies, and every message and lease is a commit, which makes the history auditable. SQLite with FTS5 indexes search, directory and reservations. Locks are per-project `.archive.lock` and repo `.commit.lock` files. Layout under `STORAGE_ROOT`: `projects/<slug>/`, `file_reservations/<sha1(path)>.json`, `build_slots/<slot>/<agent>__<branch>.json`.
- **Identity:** agents get memorable adjective+noun names such as "GreenCastle" and register under a `project_key`. "a project path alone is not a credential". Contact policies and `request_contact`/`respond_contact` gate cross-project messages. A "HumanOverseer" sender bypasses policies and tells agents to pause and prioritize.
- **File reservations:** advisory, TTL-based leases on paths or globs: `file_reservation_paths(..., ["src/**"], ttl_seconds=3600, exclusive=true)`.
  - "reservations are still granted; conflicts are returned alongside grants", so a conflict produces a warning, not a denial.
  - Matching uses Git wildmatch and honors `core.ignorecase`.
  - Stale reservations are released by heuristics: "The server continuously evaluates reservations for staleness", based on silence in mail, the filesystem and git. A force-release notifies the previous holder.
  - Build slots are coarse per-project leases with defaults of 3600 s to acquire and 1800 s to renew.
- **Pre-commit and pre-push guard:**
  - Installed with `mcp-agent-mail guard install <project_key> <repo_path> --prepush`.
  - A chain-runner runs `hooks.d/<hook>/*` and then the preserved `<hook>.orig`, so existing hooks keep working.
  - It checks both the old and new names of a rename, with NUL-delimited paths.
  - `AGENT_MAIL_GUARD_MODE=warn` makes it advisory. The bypass is `AGENT_MAIL_BYPASS=1` or `--no-verify`. It needs `AGENT_NAME`.
- **Delivery is pull-only:** agents call `fetch_inbox` (`unread_only=true` saves tokens) or read `resource://inbox/...`. `ack_required` plus `acknowledge_message` provide acknowledgements, with an optional scan for overdue acks. The README describes no push or wake mechanism, which is the gap Crewlatch targets.
- **Ideas worth borrowing:**
  - The hook chain-runner that preserves `.orig` hooks.
  - A warn-mode switch and an explicit bypass environment variable that gets logged.
  - Rename checks on both names, NUL-safe path lists and case-folding when `core.ignorecase` is set.
  - Notifying the holder when their lease is force-released.
  - Human overseer messages that interrupt.
  - `unread_only`-style token-cheap reads.
  - A `doctor` command for stale locks and index drift.
  - Signed, encrypted static exports of the room log (later).

---

## Implications for Crewlatch
1. **Core contract:** keep `apply(state, cmd, now)` pure and synchronous. In the DO, run each command with synchronous `sql.exec` inside `transactionSync(() => ...)` and no `await`. The input gate then gives one command at a time, and the output gate holds replies until the write is durable. Node mirrors this with a synchronous `DatabaseSync` and a `BEGIN IMMEDIATE`/`COMMIT` wrapper.
2. **No `BEGIN` in shared SQL:** write a `Store` interface with `tx(fn)`. In the DO it maps to `transactionSync`, and in Node to manual `BEGIN`/`COMMIT`. Shared SQL strings must never contain `BEGIN` or `SAVEPOINT`, and must stay within 100 bound parameters, 100 columns and 100 KB per statement.
3. **Node SQLite driver:** use `node:sqlite`. On v24.18 it is RC, needs no flag and prints no warning (verified locally). It has zero native dependencies, so Docker images stay simple. Pin `engines` to `>=24.15`, and treat better-sqlite3 13 (bundled musl and glibc prebuilds) as a fallback only.
4. **Target Node 24 and 26:** Node 26 is now Active LTS, and Node 24 has been in Maintenance since 2026-10-20 (EOL 2028-04-30). Run CI on both and use `node:26-slim` or `node:24-slim` for Docker. Don't support Node 22 (`node:sqlite` is still experimental there).
5. **Rebuild state from SQLite on every wake:** hibernation wipes memory and re-runs the constructor. Load a snapshot row plus the event-log tail instead of replaying the whole log, to keep rows read and cold start low. Keep the constructor synchronous and cheap.
6. **Put per-connection identity in `serializeAttachment`** (member, agent and role: well under 16 KiB). Use tags (≤10 per socket, ≤256 characters each) such as `agent:<id>` and `member:<id>`, and look recipients up with `getWebSockets(tag)`.
7. **Liveness without app heartbeats:** the DO auto-pongs protocol pings for free and without waking. The local agent should use the `ws` client, because the Node global WebSocket has no `ping()`, and send protocol pings to detect a dead relay. The DO can't ping on a timer, so dead-client detection relies on `webSocketClose`/`webSocketError`, plus an optional free auto-response ping (`getWebSocketAutoResponseTimestamp`) checked by an alarm. `abandon_grace_min` absorbs the uncertainty.
8. **One alarm per room, multiplexed:** after each command, set the alarm to the earliest of the lease expiries, the slot expiry and the abandonment deadline, all kept in SQL. `alarm()` must be idempotent and must re-arm itself. It should also catch errors and re-arm rather than burn its 6 retries. Keep checking expiry on read too, as the spec already requires.
9. **No timers in the DO:** `setTimeout` and `setInterval` prevent hibernation and bill duration. Node can use timers, but it should go through the same "next deadline" function as the DO so the two runtimes behave identically.
10. **Batch outgoing frames:** fan-out costs no request charges but does use CPU. Keep frames small and batched (Cloudflare suggests 10–100 events per frame, or every 50–100 ms). Cap `maxPayload` in `ws` to the spec's message limit, far below the 100 MiB default (the DO accepts up to 32 MiB), and disconnect slow consumers based on `bufferedAmount`.
11. **Cost:** a 4-agent, 48 h hackathon fits the Workers Free plan for one room if writes stay lean. The tightest limit is 100k rows written per day, and each index on a written column costs an extra row. The Paid plan ($5 minimum) covers it with large headroom. Use few indexes and don't `setAlarm` redundantly, since each call is billed as a row written.
12. **Cloudflare config:** use `wrangler.jsonc` with Wrangler 4. Decide early between the new `exports` map (`storage: "sqlite"`) and `migrations` + `new_sqlite_classes`, because a deploy with `exports` can't be reverted, and storage type is fixed once a namespace exists. Set the compatibility date ≥ 2026-04-07 so the runtime auto-replies to close frames. (Phase 2, local: it didn't, for hibernatable sockets; the relay replies itself. See R6.)
13. **Testing:** use `@cloudflare/vitest-plugin`, not the deprecated `vitest-pool-workers`, with Vitest 4.1+ or 5. `evictDurableObject(stub, { webSockets: "hibernate" })` and `runDurableObjectAlarm` let us test resume-after-hibernation and expiry deterministically. Run the same reducer conformance suite against both runtimes.
14. **Reconnects:** deploys can disconnect sockets. The client must reconnect with backoff and resync from `seq`, which is the snapshot path in the spec.
15. **MCP Agent Mail license:** the rider names Anthropic, so don't copy, port, run or benchmark it. Record in an ADR that we take ideas only (hook chain-runner, warn/bypass modes, rename-aware guard, stale-lease notifications), and that Crewlatch differs on two points: exclusive conflicts are denied rather than advisory, and delivery is pushed rather than polled.
