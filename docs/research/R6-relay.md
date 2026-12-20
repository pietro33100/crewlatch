# R6: Facts the Cloudflare relay relies on (Phase 2)

- **Date:** 2026-12-20.
- **Versions:** wrangler 4.176.0, @cloudflare/vitest-plugin 1.13.0, miniflare 5.20261216.0, workerd 1.20261216.1 (installed by wrangler), vitest 5.1.2, TypeScript 7.1.2, Node 24.18, macOS.
- **Conventions:** "(doc)" means stated in Cloudflare's docs, quoted from the page named. "(local)" means checked on this machine, by the test or command named. "UNDOCUMENTED" means neither, and the design works around it.

## Time
- **Production `Date.now()` is frozen while code runs (doc).** "`Date.now()` returns the time of the last I/O. It does not advance during code execution" (Workers security model). "APIs that return timers, including performance.now() and Date.now(), only advance or increment after I/O occurs" (Performance and timers).
- **`performance.now()` gives no monotonic clock (doc).** "In the Workers runtime, the `timeOrigin` property returns 0". It is frozen the same way. Nothing documents a monotonic clock across events or across hosts.
- **Local workerd doesn't freeze (doc).** "In local development, however, timers will increment regardless of whether I/O happens or not."
- **A DO can move hosts (doc).** "the `alarm()` handler may be re-instantiated on another machine" (Alarms). "Cloudflare can also reschedule Workers across physical machines" (security model). Nothing is said about clock values across a move.
- **UNDOCUMENTED:** whether `Date.now()` is NTP-disciplined, whether an alarm can fire early, and what `setAlarm` does with a past time.
  - The relay re-arms after every tick, and a `tick` with nothing due emits nothing.
  - (local) A far-future `setAlarm` (2031) is kept, and `runDurableObjectAlarm` fires it. First checked by a canary test in step 1 (since deleted); `test/workerd/time.test.ts` and the acceptance suite rely on it now.

## Durability and output
- **Output gates (doc):** "hold outgoing network messages (responses, fetch requests) until pending storage writes complete" (Rules of Durable Objects). **UNDOCUMENTED:** whether `ws.send()` counts.
  - So the relay awaits `ctx.storage.sync()` ("Synchronizes any pending writes to disk", Storage API) before it sends any frame that reports a commit.
  - (local) `sync()` resolves in workerd.
- SQLite calls are synchronous, and "`sql.exec()` cannot execute transaction-related statements". The relay uses `transactionSync` (R5 A1).

## WebSockets (doc unless marked)
- `acceptWebSocket(ws, tags)`: tags are set at accept time, at most 10 of up to 256 chars, and there can be up to 32,768 sockets per object. Identity known only after `hello` goes in `serializeAttachment` (≤ 16,384 bytes), not in tags.
- `setWebSocketAutoResponse(pair)` replies without waking the object (strings ≤ 2,048 chars). `getWebSocketAutoResponseTimestamp(ws)` returns "the most recent `Date` on which the given WebSocket sent an auto-response", or `null`.
- The close handshake: `web_socket_auto_reply_to_close` is "enabled by default on compatibility dates on or after `2026-04-07`". We use 2026-12-17.
- "Connections accepted with the WebSocket Hibernation API remain connected when a Durable Object adopts new code after hibernating", but "A forced code update disconnects WebSockets attached to the running instance". So after a restart, an agent can be online in state with no socket, which is why the relay reconciles at boot.
- **UNDOCUMENTED:** how fast a silently dead client is detected, and the largest outgoing message. The relay sweeps for stale sockets on an alarm, and chunks outgoing frames over 1 MiB (A15).

## Config
- **Declarative `exports` (doc, schema).** `"exports": { "Room": { "type": "durable-object", "storage": "sqlite" } }` "replaces the imperative `migrations` array"; "Both flows are supported, but a Worker can only use one at a time". "Once a Worker has been deployed with `exports`, subsequent deploys cannot return to the legacy `migrations` array", and "Storage type is immutable once a namespace exists."
  - (local) The wrangler 4.176 schema has `exports` → `DurableObjectExport {type, storage: "sqlite"|"legacy-kv"}`, and `wrangler deploy --dry-run` builds with it and no login.
- (local) `alias` (esbuild's) maps `@crewlatch/core` to its source, so neither the Worker nor the tests depend on a build of core. Typecheck uses `paths`, and vitest uses `resolve.alias`.
- `send_metrics: false` in both wrangler configs overrides the user setting, so this project sends no usage metrics. Without it, wrangler prints a telemetry notice.
- (local) `wrangler types` writes `worker-configuration.d.ts` (17k lines; runtime types for the compatibility date plus `Env`), so `@cloudflare/workers-types` isn't needed. TypeScript 7.1.2 typechecks it.

## Tests (doc unless marked)
- The plugin: `cloudflareTest({ wrangler: { configPath } })` in a `defineProject`, listed in the root `test.projects` next to plain Node projects.
  - (local) Core (Node), the relay engine (Node) and workerd run in one `vitest run`.
- **The same isolate:** "The `main` Worker runs in the same isolate/context as tests".
  - (local) `TestRoom extends Room`, with `now()` reading a test module, sees the value the test sets (first checked by the step-1 canary, since deleted; now by `test/workerd/time.test.ts`, whose events carry the test clock's time). That is how tests control the relay's clock.
- **Fake timers:** "Advancing fake time does not trigger Durable Object alarms". Use `runDurableObjectAlarm(stub)`, which runs and removes the alarm and returns a boolean. The relay tests don't fake timers.
- **Coverage:** "Native code coverage via V8 is not supported" inside workerd.
  - (local) `vitest run --coverage` with v8 succeeds with the workerd project in it.
  - **Correction (2026-12-20, found in review):** the step-1 note said code run in workerd isn't measured. It is: `test:cov` reports `src/room.ts` and `src/index.ts` (93.5% and 96.9% lines), which import `cloudflare:workers` and so run only in workerd. With plugin 1.13.0, v8 coverage reaches into workerd despite the docs' sentence. Both files are now under the 90% threshold.
- `evictDurableObject(stub, { webSockets: "close" | "hibernate" })` defaults to hibernate. `abortAllDurableObjects()` "does not delete persisted data". Storage is isolated per test file, not per test.
  - `abortAllDurableObjects()` "Resets all Durable Object instances", across test files, so the workerd target now resets only the room under test (`ctx.abort()` through `runInDurableObject`). **Correction:** this was first blamed for a flaky test; it wasn't the cause (see "Close replies").
- (local) `exports.default.fetch(url, { headers: { Upgrade: "websocket" } })` returns a `webSocket` that the test `accept()`s. The upgrade goes through the real Worker routing.

## Install
- (local) pnpm 12 refuses the build scripts of `esbuild` and `workerd` (ERR_PNPM_IGNORED_BUILDS). Both postinstalls only re-check the binary that their platform package already ships, and `wrangler --version` and `workerd --version` work without them. `pnpm-workspace.yaml` therefore sets both to `false` under `allowBuilds`.
- Sizes (`npm view`): wrangler is 9.3 MB unpacked, and `@cloudflare/workerd-<platform>` is 112–155 MB. This is why the published CLI won't carry workerd (Phase 2 plan, Q1).

## Found while building (Phase 2, all local)
- **Rows written (local, `test/workerd/cost.test.ts` and a probe).** `cursor.rowsWritten` after `toArray()`:
  - an insert into a rowid table keyed by `INTEGER PRIMARY KEY`: 1; into a rowid table keyed by `TEXT PRIMARY KEY`: **2** (the row and the automatic index entry); into a `WITHOUT ROWID` table: 1;
  - an upsert that updates, and a delete: 1 each; a `SELECT`: 0.
  - So core's text-keyed tables are `WITHOUT ROWID` (ADR 0010).
- **SQLite details (local).** `SELECT … FROM sqlite_master` works under `sql.exec`, and so does DDL inside `transactionSync`: the relay creates a room's tables in its first commit.
- **Frame sizes (local).** workerd delivered a 1,048,577-byte text frame to `webSocketMessage`, so the relay's own 1 MiB check is what refuses it (R5 gives the runtime's limit as 32 MiB).
- **Auto-response (local, production `Room`).** Sending the exact `PING` text gets `PONG`, and `getWebSocketAutoResponseTimestamp(ws)` then returns a `Date` no earlier than the test's start. (That the reply doesn't wake a hibernated object is from the docs; it can't be observed locally.)
- **Test helpers (local).**
  - `runDurableObjectAlarm(stub)` runs an armed alarm at once, whatever time it was armed for, so tests drive deadlines with the manual clock.
  - `abortAllDurableObjects()` drops the clients' sockets (they see a close) and keeps storage.
  - `evictDurableObject(stub, {webSockets: "hibernate"})` keeps them connected, and their attachments survive.
  - RPC methods on the Durable Object (`create`, `join`) are callable from the Worker and from tests.
- **wrangler dev (local, 4.176.0).**
  - `--local` "Run[s] locally with remote bindings disabled". With `--ip 127.0.0.1`, `lsof` shows every listener on 127.0.0.1: the relay port, the inspector on 9229, and five ephemeral internal ports (node and workerd).
  - The startup banner runs an npm update check (`fetchLatestNpmVersion`); `WRANGLER_HIDE_BANNER=true` skips both, and `WRANGLER_SEND_METRICS=false` keeps metrics off.
  - When it detects an AI agent, the banner also prints a recommendation to install another CLI. The scripts hide the banner; nothing here acts on it.
- **Close replies (local, workerd 1.20261216.1, compatibility date 2026-12-17).** When a client closes a hibernatable socket and `webSocketClose` doesn't call `ws.close()`, the client's `close` event comes about **10 s** later (10.0 s in 4 of 4 tries), when the runtime gives up waiting; the automatic reply expected from the 2026-04-07 date didn't happen. A test that waited 10 s for that close therefore failed now and then (CI run #5, Windows, Node 24, and about 1 run in 8 locally). `webSocketClose` now answers with `ws.close()`: closes complete in under 1 ms (40 of 40), and `test/workerd/http.test.ts` checks it.
- **Row size (local).** A 14 MB value makes `sql.exec` throw `string or blob too big: SQLITE_TOOBIG` (found by the review on `wrangler dev`; R5 gives the limit as 8 MB per string or row). Snapshots are now stored in parts of at most 1.5 MB, and a state over 9 MB round-trips on workerd (`test/workerd/limits.test.ts`).
- **Rows read (local, `cursor.rowsRead`, `test/workerd/cost.test.ts`).**
  - A primary-key lookup that finds nothing reads 0; one that finds a row reads 1.
  - Waking from hibernation (the constructor boots) reads 12 rows plus one per event since the snapshot: `sqlite_master`, two `meta` rows, the snapshot row and its part.
  - A snapshot commit reads about 7 rows plus the events it prunes.
  - SQLite 3.53 (`node:sqlite`, `EXPLAIN QUERY PLAN`): `SELECT MIN(seq)` alone is a b-tree lookup (`SEARCH`); `MIN(seq), MAX(seq)` together is a full `SCAN`.
- **Latency (local, `bench/latency.ts`, macOS, 50 agents + 1 CLI, 200 rounds):** command → ack p50 8.9 ms, p99 14.7 ms; command → each agent's `evt` p50 7.4 ms, p99 13.8 ms; to the last agent p50 9.5 ms, p99 15.3 ms. Production adds the network round trip.
