# ADR 0004: SQLite event log plus snapshot, with `node:sqlite` on Node

- Status: Accepted (Phase 0). Amended 2026-12-20 (Phase 2): snapshots every 100 events, stored in parts; the tables as built are in ADR 0010 and DESIGN §11.
- Date: 2026-12-19

## Context
Invariant 5 says replaying the event log reproduces state, and invariant 6 says commands are idempotent. A relay restart must lose no committed state (Phase 2). The DO runtime offers SQLite only.

## Decision
- The schema is shared between runtimes:
  - `events(seq PK, at, type, payload_json)`
  - `snapshot(id=1, seq, state_json)`, rewritten every 100 events (changed from 500 on 2026-12-20: each wake from hibernation reads the events since the snapshot, 262 rows on average at 500 against 62 at 100, for under 1% more rows written)
  - `idem(member_id, cmd_id, result_json, at)`, kept for 24 h
  - `members`
  - `invites`
- A command commits its events and its idempotency row in **one transaction before the ack is sent**.
- The retained log is 10,000 events or 7 days. Older events are pruned only below the snapshot's `seq`. Clients resuming from below `log_floor` get a snapshot.
- On Node, use the built-in `node:sqlite`. It loads on 24.18 with no flag and no warning, and is a release candidate since 24.15. That avoids a native dependency and a build step in Docker. Fall back to `better-sqlite3`, which now ships prebuilt binaries, if `node:sqlite` regresses. The storage adapter is about 50 lines, so the fallback is a cheap swap.
- The local process cache uses a JSON file per repo (`cache.json`, written atomically), not SQLite, to keep the bundled plugin dependency-free. Revisit if profiling in Phase 3 shows a need.

## Consequences
- There is no runtime database dependency on Node. Its cost is that `node:sqlite` is still a release candidate.
- Replay is tested directly: rebuilding from `events` must equal the snapshot (property test, Phase 1). In the relays, where events below the snapshot are pruned, invariant 5 holds as "snapshot + tail reproduces state". The full replay from empty is a core-level test.
