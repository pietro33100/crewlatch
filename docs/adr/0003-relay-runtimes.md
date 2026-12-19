# ADR 0003: Two relay runtimes share a pure core and one adapter interface

- Status: Accepted (Phase 0)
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
  - Protocol pings with `ws`. A Dockerfile on `node:26-slim` (pending §15 Q3).
- **Cloudflare** (`relay-cloudflare`, Phase 7):
  - One Durable Object class per room, keyed by room id, on SQLite storage.
  - `ctx.storage.transactionSync` and the WebSocket Hibernation API (`acceptWebSocket`, with `setWebSocketAutoResponse` for pings).
  - One alarm set to the earliest deadline.
  - State is rebuilt from snapshot plus tail in the constructor, because hibernation wipes memory.
  - `wrangler.jsonc`, Wrangler v4, tests with `@cloudflare/vitest-plugin`.
- The **same integration suite** runs against both through a `RelayTarget` abstraction (spec Phase 7).

## Consequences
- The core stays deterministic and property-testable. Runtime code is about 300 lines per host.
- Cloudflare's single-threaded input gate gives one command at a time for free. Node gets the same through an explicit queue.
- On Cloudflare, rows-written billing (F32) argues for snapshotting every 500 events and adding no secondary indexes.
