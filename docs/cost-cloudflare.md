# What a hackathon costs on Cloudflare

- **Date:** 2026-12-20. **Prices:** Cloudflare's Durable Objects and Workers pricing pages as read on 2026-12-19 (`docs/research/R5-relay-runtimes.md`, A5). **Counts:** measured on workerd 1.20261216.1 by `packages/relay-cloudflare/test/workerd/cost.test.ts`, which fails if they grow.
- **Assumption (UNDOCUMENTED):** production counts rows written the way local workerd's SQL cursors report them (`cursor.rowsWritten`). Cloudflare bills SQLite rows by the same counter, but no page says the local runtime matches.

## Measured: rows written per operation

| Operation | Rows written | setAlarm calls (also billed as a row) |
|---|---|---|
| A state-changing command (`agent_status`, `send`, `task_update`, `lease_acquire`, …): one event + one idem row | 2 | 0, or 1 when it brings the alarm forward |
| `claim_task` on a task with one `touches` pattern (2 events + idem) | 3 | 0–1 |
| `task_import` of 2 tasks (4 events + idem) | 5 | 0 |
| A refused command (idem row only) | 1 | 0 |
| A retry of a stored command (replay) | **0** | 0 |
| `hello` of a new agent (2 events; system commands keep no idem row) | 2 | 0 |
| `hello` of a member-only CLI | 0 | 1 (the first socket starts the liveness sweep) |
| A disconnect (`agent_offline`) | 1 | 0 |
| `join` (event, token, invite use) | 3 | 0 |
| `invite_create` (invite + idem) | 2 | 0 |
| Alarm: a lease expires | 1 | 1 |
| Alarm: liveness sweep, nothing due | **0** | 1 |
| Every 500 events: the snapshot, plus what it prunes | 1 + 1 per pruned row | 0 |

Rows are deleted as well as written, and a delete is billed as a row written. In a long-running room each event is deleted once it is past the retained log (10,000 events or 7 days), and each idem row 24 h after its command. **Over a room's life a state-changing command therefore costs about 4 rows**: 2 when it runs and up to 2 when pruned. In a 48-hour room that never reaches 10,000 events, nothing but idem rows is ever pruned.

## A 48-hour hackathon: one room, 4 agents, 2 people's CLIs
Worst case: the agents work around the clock, both days.

| | Typical: 1 command per agent per 30 s | Heavy: 1 per agent per 10 s | Free plan, per day |
|---|---|---|---|
| Commands | 11,520 / day | 34,560 / day | |
| Rows written, day 1 (commands + alarms + events past 10,000) | ≈ 23k + 2k + 2k = **27k** | ≈ 69k + 4k + 25k = **98k** | 100,000 |
| Rows written, day 2 (adds idem rows pruned after 24 h) | ≈ 23k + 2k + 12k + 12k = **49k** | ≈ 69k + 4k + 35k + 35k = **143k** | 100,000 |
| Requests: WebSocket messages at 20:1, plus alarms and connects | ≈ 1.5k + 2k | ≈ 2.6k + 4k | 100,000 |
| Duration if the room never hibernates (128 MB × 86,400 s) | 10,800 GB-s | 10,800 GB-s | 13,000 GB-s |
| Rows read, stored data | negligible (< 1% of 5M; < 50 MB) | negligible | 5M rows; 5 GB |

- The request counts include the clients' 30 s pings (6 sockets × 2,880 a day) as if they were billed incoming messages. Whether auto-answered pings count is UNDOCUMENTED; if they don't, requests drop by ≈ 860 a day.
- Alarms: the liveness sweep runs every 2 minutes while any socket is open (720 `setAlarm` a day), plus about one per ten commands for lease and slot deadlines.

**Verdict.**
- **Typical use fits the Workers Free plan** for one room, with about half the rows-written allowance left. Rows written is the tightest limit, as R5 predicted.
- **Heavy use exceeds the Free plan's rows written on day 2** (and is at the edge on day 1). On Free, "further operations on your Durable Objects may fail" until 00:00 UTC, so a team expecting heavy use should take the Paid plan.
- **On Paid ($5 a month minimum)** everything fits inside the included quotas: 50M rows written a month (heavy use is ≈ 0.25M for the hackathon), 1M requests, 400,000 GB-s. **The hackathon costs $5**, with no overage.
- More rooms add up linearly, and duration is what runs out first on Free: a second room that never hibernates passes 13,000 GB-s a day.

## What keeps it cheap
- One idem row per command, `WITHOUT ROWID` (a TEXT primary key in a rowid table would double the insert: measured 2 rows against 1).
- No secondary indexes; the invite lookup scans at most 100 rows.
- `setAlarm` only when the target is earlier than what is armed.
- Retries and refused commands cost 0 and 1 rows.
- The room hibernates between events, and pings are answered by the runtime without waking it.
