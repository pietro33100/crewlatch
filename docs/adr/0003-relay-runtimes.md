# ADR 0003: Two relay runtimes share a pure core and one adapter interface

- Status: Accepted. Build order changed on 2026-12-19 (§15 Q5: Cloudflare first). Snapshot interval changed to 100 events on 2026-12-20.
- Date: 2026-12-19

## Context
Spec §3 goal 6: the relay must be self-hostable as Node + SQLite in Docker, and deployable on Cloudflare Durable Objects, from the same core code.

## Decision
- `packages/core` exports `apply(state, cmd, now)`, `reduceEvent(state, evt)`, the schemas, and the SQL schema strings. It has no I/O.
- Each runtime implements a small `RoomHost` interface:
  - `load() → {snapshot, tail}`;
  - `commit(events, snapshot?)`, which is synchronous and transactional;
  - `broadcast(evt, filter)`;
  - `setDeadline(ms)`;
  - `now()`.
- **Node** (`relay-node`):
  - `ws` 8.x for the server, since Node has no built-in WebSocket server.
  - `node:sqlite` (`DatabaseSync`), one file per room in WAL mode.
  - One serialized command queue per room, with `BEGIN IMMEDIATE`/`COMMIT` around each command.
  - Protocol pings with `ws`. A Dockerfile on `node:26-slim` (§15 Q3: Node ≥ 24.15).
- **Cloudflare** (`relay-cloudflare`, **Phase 2**):
  - One Durable Object class per room, keyed by room id, on SQLite storage.
  - `ctx.storage.transactionSync` and the WebSocket Hibernation API (`acceptWebSocket`, with `setWebSocketAutoResponse` for pings).
  - One alarm set to the earliest deadline.
  - State is rebuilt from snapshot plus tail in the constructor, because hibernation wipes memory.
  - `wrangler.jsonc`, Wrangler v4, tests with `@cloudflare/vitest-plugin`.
- **Build order (§15 Q5, Cloudflare first):**
  - Phase 2 builds `relay-cloudflare`. It is tested locally on workerd through `@cloudflare/vitest-plugin` and `wrangler dev`, with no Cloudflare account.
  - Phase 7 builds `relay-node` for self-hosting.
  - Deploying to a Cloudflare account waits for your go-ahead.
- The **same integration suite** runs against both through a `RelayTarget` abstraction, first against Cloudflare alone, and from Phase 7 against both.

## Consequences
- The core stays deterministic and property-testable. Runtime code is about 300 lines per host.
- Cloudflare's single-threaded input gate gives one command at a time for free. Node gets the same through an explicit queue.
- On Cloudflare, rows-written billing (F32) argues for infrequent snapshots and no secondary indexes. Phase 2 measured rows read too: a wake reads every event since the snapshot, so the interval is 100 events, not 500 (ADR 0004).
