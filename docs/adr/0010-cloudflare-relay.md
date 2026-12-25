# ADR 0010: The Cloudflare relay

- Status: Accepted (Phase 2). Decisions Q1–Q3 were taken with you on 2026-12-20; A15 is approved with the pre-`hello` cap. Revised the same day after the phase review (snapshots in parts, revoked members' invites, failed commits, pre-hello sockets, rows read).
- Date: 2026-12-20
- Versions: wrangler 4.176.0, @cloudflare/vitest-plugin 1.13.0, workerd 1.20261216.1, compatibility date 2026-12-17. The facts relied on are in `docs/research/R6-relay.md`.

## Context
§15 Q5 chose Cloudflare first, so the spec's Phase 7 relay is built in Phase 2 and must meet the Phase 2 acceptance criteria (written for the Node relay) on workerd, locally, with no Cloudflare account. Phase 7's Node relay must behave the same way.

## Decision

### Shape
- `packages/relay-cloudflare` has three layers:
  - `src/engine/`: one room's relay logic, **host-neutral**. It imports nothing but core; time, randomness, hashing, storage, sockets and the alarm come through a `Host` interface (`engine/host.ts`). A boundary test enforces this. Phase 7 reuses the engine on `node:sqlite`.
  - `src/room.ts`: the `Room` Durable Object, which adapts the Hibernation API and SQLite to `Host`.
  - `src/index.ts`: the Worker and its three routes.
- **Routes** (everything else is 404):
  - `POST /v1/rooms` creates a room. It needs `Authorization: Bearer <ROOM_CREATE_SECRET>`; the Worker compares SHA-256 digests in constant time and **refuses everything when the secret isn't set** (Q2). The Worker picks the room id (`r_` + 10 random bytes), so a client can't choose or collide with one. Reply: 201 `{room_id, member_id, role, token, invite:{id, code, expires_at, uses}}`.
  - `POST /v1/rooms/:room/join` redeems an invite: 200 `{room_id, member_id, role, token}`. Every refusal reads `403 forbidden "invalid or expired invite"`, so codes can't be probed.
  - `GET /v1/rooms/:room/ws` upgrades to protocol v1 (ADR 0005). Admission is checked before the upgrade: 404 for no room, 429 when authenticated sockets leave fewer than 32 of the room's 256 places.
  - Bodies are one JSON object of at most 16 KiB. Room ids must match `IdSchema`. `create` and `join` reach the object by RPC; only the upgrade uses `fetch`. A failed RPC gets `500 internal "the relay couldn't handle this request"`, never the error's text.
- **Room creation and invites.** The creator becomes the admin and gets one invite (24 h, 10 uses, role member). Admins manage invites with three relay commands outside room state (no events): `invite_create {ttl_min≤10080, uses≤100, role}`, `invite_revoke {invite_id}` and `invite_list {}`. At most 100 usable invites per room.
- **A revoked member's invites die with it.** `member_revoke`'s commit also revokes every invite that member created, and `join` refuses an invite whose creator is revoked or unknown. Otherwise an admin, once revoked, could rejoin through an admin invite made earlier and revoke the others.
- **Secrets at rest.** Tokens are 32 random bytes (base64url, 43 characters); invite codes are 16 random bytes in Crockford base32 (26 characters, typed case- and dash-insensitively, with O→0 and I/L→1). The relay stores only their SHA-256. `invite_create` returns the code once: its idempotency entry stores the outcome with `code: null`, so a retry gets everything but the code.

### Tables
Core's `SCHEMA`/`SQL` (ADR 0004), shared with Phase 7: `events`, `snapshot`, `snapshot_parts`, `idem`, `tokens`, `invites`, `meta`.
- **`tokens(hash → member_id)`** instead of a `members` table: members live in room state, and a token lookup is one primary-key read.
- **`idem` stores the SHA-256 of the canonical command**, not the canonical JSON: an authenticated command may be 1 MiB (A15). Core's `checkRetry` compares whatever string it's given, so the rule is unchanged.
- **Text-keyed tables are `WITHOUT ROWID`.** Measured on workerd: a rowid table with a TEXT primary key reports 2 rows written per insert, and `WITHOUT ROWID` reports 1.
- **A room's tables are created by its first commit.** Boot reads `sqlite_master`, so a request for a room that was never created writes nothing.
- A commit is one `transactionSync`: the events, the idem row, and any extra writes (a new token, an invite use, a revoked member's invites).
- **Every 100 events** (ADR 0004, changed from 500 on 2026-12-20 to bound a wake's reads) the same transaction writes the snapshot and prunes: events below it that are beyond the last 10,000 or older than 7 days, and invites that can never be used again.
  - **The snapshot is stored in parts** (`snapshot_parts`, 500,000 UTF-16 units each, at most 1.5 MB of UTF-8, never split inside a surrogate pair). One row is capped at 8 MB (R5), and core's limits allow a state of 14 MB or more (500 full tasks): a one-row snapshot failed every commit from then on with `SQLITE_TOOBIG`. Boot refuses a snapshot with a missing part.
  - **Pruning reads only what it deletes.** Event times never decrease (core's clamp), so the old events are a prefix of the log: the first event since the age cut is found from the start of the log, then a primary-key range is deleted. The log floor is `MIN(seq)` alone, a b-tree lookup (`MIN` with `MAX` in one query scans).
- **Idem rows are pruned once a day**, not with the snapshot: the delete scans the table (`at` has no index, which would double each insert's cost), and refusals write idem rows without events. The time of the last prune is in `meta`. Rows stay up to 48 h; freshness is decided on read, so a row older than 24 h is never replayed.

### How the relay gets the time
- `Room.now()` returns `Date.now()`. Nothing else in the relay reads a clock.
- **The engine reads it once per inbound event, at the start, before any `await`.** (The plan said "after the hash"; reading first means one read per event on every path, and the rate limiter sees the arrival time.) Every event of one command therefore has the same `at`, and production's frozen clock and local workerd's running clock give the same behaviour. A spy test checks one read per handler.
- **Not monotonic, so core clamps it.** `effectiveNow = max(now, state.clock)`, and `state.clock` is persisted (event times and the snapshot). The relay's own times go through the same clamp: idempotency freshness, invite expiry and log retention. The rate limiter uses the raw clock and never refills on a step back.
- **Step-backs are counted** (`stats().clock_step_back`) when `now < state.clock − 1 s`, with one fixed log line per episode. A forward jump can't be detected without a second clock; it makes expiries happen early in real time, which is safe for invariant 2 (Known issues).
- **Tests:** `TestRoom extends Room` overrides `now()` with a module clock shared with the test (same isolate). Alarms are fired with `runDurableObjectAlarm`. No fake timers: the plugin documents that they don't trigger alarms.

### Durability and ordering
- Frames that report a commit are sent only after `ctx.storage.sync()` resolves: the docs don't say whether the output gate covers `ws.send`. The engine's **outbox** queues frames and closes in order; a handler seals the queue, awaits `durable()`, then flushes everything sealed up to that point. Interleaved handlers can't reorder seqs, and a later handler's flush may carry an earlier one's frames.
- If `sync()` fails, nothing queued is sent, the engine refuses further work, and the object calls `ctx.abort()`, so the next request boots from storage. Clients resume from `last_seq`; retries get the stored outcome.
- For a command, the `evt` frames go to every authenticated socket, and then the sender gets its `ack`.
- **A frame whose handling throws** (in practice, a failed commit) changes nothing: the transaction rolled back and the engine adopts state only after a commit. The sender gets `err internal "the relay couldn't handle this frame"` (with the command's id) and the relay logs a fixed line, instead of the client waiting forever.

### Sessions
- A failed `hello` gets `err unauthorized "unknown or revoked token"` and the socket stays open; the third failure closes it with 4401. A first frame that isn't `hello` counts as a failure (`"send hello first"`). A second `hello` gets `"already said hello"`.
- `agent_id` is reused only if it is the token's member's agent (ADR 0006). Otherwise the relay issues a new id.
- The same agent on a new socket closes the old one with 4409 `replaced`, with no offline blip. The reconnect commits first, so if the commit fails the old socket stays. `member_revoke` closes that member's sockets with 4403.
- A socket that closes while its `hello` waits for the token's hash gets no agent (otherwise its agent would stay online with no socket, and its claims would never be abandoned).
- **Welcome:** a snapshot when `last_seq` is absent, ahead of the room, below the retained log, or more than 1,000 events behind; otherwise the missed events.
- **Command ids are unique per member, not per connection.** Idempotency is keyed by (member, id), and a member's agents and CLI share a token. Clients must generate ids that can't collide across their own connections (Phase 3).

### Liveness, alarms and reconciliation
- The client sends `{"v":1,"kind":"ping"}` every 30 s. The runtime answers `{"v":1,"kind":"pong"}` itself, without waking the object (`setWebSocketAutoResponse`), and `getWebSocketAutoResponseTimestamp` records when. This is DESIGN §9's Cloudflare liveness; the DO can't observe RFC 6455 pings. A host without auto-response (Phase 7) sees the ping in the engine, which answers it and counts it as life.
- **One alarm** at the earliest of: the room's next deadline; each socket's hello deadline (`opened_at + 10 s + 1 ms`) while it hasn't said hello; and, while any socket is open, `now + 2 min` for the liveness sweep. The sweep closes with 4408 a socket past its hello deadline, or one not heard from (frame, ping or hello) for 120 s, and its agent goes offline.
- **At most 32 sockets wait for hello.** A newcomer closes the oldest waiting socket (4408) instead of being refused: refusing let 32 silent sockets, opened by anyone who knows the room id, lock everyone out.
  - `setAlarm` is called only when the target is earlier than what is armed, or when nothing (or a time already past) is armed. Each call is billed as a row written.
  - The alarm handler runs the liveness sweep, then `tick`, then re-arms. A deadline already due is floored at now + 1 s. On any error it logs a fixed line and re-arms in 60 s, instead of burning the runtime's retries.
- **Reconcile at boot.** A deploy or crash drops sockets without delivering their close. At the first event after the object starts, every agent that is online in state with no attached socket gets `agent_disconnect`, so its work is abandoned on time. Hibernation keeps sockets attached, so it disconnects nobody.

### Limits (A15 and DESIGN §9)
- Inbound text frames: **16 KiB until a `hello` succeeds** (larger: `err too_large`, close 1009); **1 MiB after** (larger: `err too_large`, no idempotency row, the socket stays open). Sizes are UTF-8 bytes. Binary frames: `err bad_request`, close 1003.
- Outbound frames over 1 MiB (in practice, large snapshots) go as ordered `part` frames.
- 20 commands per second per connection, burst 40 (`rate_limited`). 256 sockets per room, of which at most 32 wait for hello (the oldest makes way), and at most 100 of one member. 24 places are kept for admins, so members have 200 between them: one person can join several times, and an admin must always get in to remove them. Whoever is over a limit gets 4429. (Both limits are from Phase 8.)

### Close codes
Clients close with 1000. The relay sends: 1002 protocol (unknown `v`) · 1003 binary · 1009 too large (before hello) · 4401 unauthorized (3 failed hellos) · 4403 revoked · 4408 timeout (no hello in 10 s, made way for a newcomer, or stale) · 4409 replaced · 4429 full (core refused `agent_connect`, in practice the agent cap; or one member's share of sockets). A room that doesn't exist, or too many sockets, is refused before the upgrade (HTTP 404, 429).

### Config and dependencies
- `wrangler.jsonc`: `compatibility_date` 2026-12-17 (after 2026-04-07, the date R5 gives for automatic replies to close frames; locally they didn't happen, so `webSocketClose` replies itself, see R6), no `nodejs_compat`, the `ROOM` binding, and the declarative `"exports": {"Room": {"type": "durable-object", "storage": "sqlite"}}`. **Once deployed with `exports`, a Worker can't go back to the `migrations` array, and the storage type is fixed.** `send_metrics: false`.
- `ROOM_CREATE_SECRET` is a Worker secret. Locally it lives in `.dev.vars` (mode 0600, git-ignored), which `scripts/dev.ts` creates.
- **Dev dependencies only:** `wrangler` 4.176.0 (dev server, types, deploy) and `@cloudflare/vitest-plugin` 1.13.0 (tests on workerd), plus `fast-check` 5.0.1 for the differential test, as in core. The only runtime dependency is `@crewlatch/core`. esbuild's and workerd's install scripts stay off (`allowBuilds`): their binaries ship in platform packages.

### `crewlatch relay dev` (Q1)
**Since Phase 7 it runs the Node relay in-process (ADR 0015).** Until then, it spawned this workspace's pinned wrangler (`scripts/wrangler.ts`): `wrangler dev --local --ip 127.0.0.1`, with metrics and the banner off (the banner's npm update check is wrangler's only other request). The published CLI so never carries workerd (112–155 MB per platform).

## Consequences
- Every §6 invariant core proves for `execute()` carries over to the relay: a differential test replays core's random walks through the engine's command path, with restarts, snapshots and pruning, and requires identical outcomes and states after every step.
- The relay sends more frames per command than strictly needed (one `evt` per event per socket); batching is left until measurements ask for it (local fan-out to 50 agents: p50 7.4 ms).
- Production's frozen clock can't be reproduced locally; the read-once rule is what makes local tests representative.
