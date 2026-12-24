# What a hackathon costs on Cloudflare

- **Date:** 2026-12-20. **Prices:** Cloudflare's Durable Objects and Workers pricing pages as read on 2026-12-19 (`docs/research/R5-relay-runtimes.md`, A5).
- **Measured:** rows written, rows read and `setAlarm` calls per operation, on workerd 1.20261216.1 (`packages/relay-cloudflare/test/workerd/cost.test.ts`, which pins every number in the first two tables and fails if one changes).
- **Assumed:** how often agents send commands. No real agent traffic exists until Phase 3, so the hackathon estimates use two rates, one command per agent every 30 s ("typical") and every 10 s ("heavy"). Replace them with measured rates once Phase 3 agents run.
- **Assumed (UNDOCUMENTED):** production counts rows the way local workerd's SQL cursors report them (`rowsWritten`, `rowsRead`). Cloudflare bills by the same counters, and says a full scan counts every row it scans, but no page says the local runtime matches.

## Measured: rows per operation

| Operation | Rows written | Rows read | setAlarm (billed as a row written) |
|---|---|---|---|
| `hello`, member-only CLI | 0 | 1 | 1 (the socket's hello deadline) |
| `join` (event, token, invite use) | 3 | 3 | 0 |
| `hello`, new agent (2 events) | 2 | 3 | 0 |
| `hello`, resuming agent (missed events sent) | 3 | 11 (1 + the missed events) | 1 |
| Alarm: hello deadline, nothing to close | 0 | 0 | 1 (re-arms the sweep) |
| `task_import` of 2 tasks (4 events + idem) | 5 | 4 | 0 |
| `claim_task`, one `touches` pattern | 3 | 2 | 0 |
| `agent_status`, `send`, `task_update` (one event + idem) | 2 | 1 | 0 |
| `lease_acquire` | 2 | 1 | 1 (brings the alarm forward) |
| A refused command (idem row only) | 1 | 0 | 0 |
| A retry of a stored command (replay) | **0** | 1 | 0 |
| `invite_create` (invite + idem) | 2 | 1 | 0 |
| `slot_token` (token + idem), once per merge | 2 | 0 | 0 |
| `push_check` (token gone + idem), once per merge | 2 | 3 | 0 |
| A disconnect (`agent_offline`) | 1 | 1 | 0 |
| Alarm: a lease expires | 1 | 1 | 1 |
| Alarm: liveness sweep, nothing due | **0** | 0 | 1 |

| Periodic work | Rows written | Rows read |
|---|---|---|
| Every 100 events: the snapshot (row + one part per 1.5 MB of state) and its pruning | 2 + one per pruned row | about 7 + one per pruned row |
| Once a day: pruning idem rows older than 24 h | one per row deleted | the whole idem table |
| **Waking from hibernation** (the constructor boots) | 0 | **12 + one per event since the snapshot**: 62 on average at 100 events per snapshot |

Rows are deleted as well as written, and a delete is billed as a row written. In a long-running room each event is deleted once it is past the retained log (10,000 events or 7 days), and each idem row about a day after its command expires. **Over a room's life a state-changing command therefore costs about 4 rows written**: 2 when it runs and 2 when pruned.

## A 48-hour hackathon: one room, 4 agents, 2 people's CLIs
Worst case: the agents work around the clock, both days. Per UTC day:

| | Typical: 1 command per agent per 30 s | Heavy: 1 per agent per 10 s | Free plan |
|---|---|---|---|
| Commands | 11,520 | 34,560 | |
| Rows written, day 1: commands + alarms + snapshots + events past 10,000 | ≈ 23k + 2k + 0.2k + 2k = **27k** | ≈ 69k + 4k + 0.7k + 25k = **99k** | 100,000 |
| Rows written, day 2: adds day 1's idem rows, pruned | ≈ 23k + 2k + 0.2k + 12k + 12k = **49k** | ≈ 69k + 4k + 0.7k + 35k + 35k = **144k** | 100,000 |
| Rows read: commands, pruning, the daily idem scan | ≈ 12k + 12k + 12k | ≈ 35k + 35k + 35k | |
| Rows read: wakes (estimate below) | ≈ 3,200 × 62 ≈ 0.2M | ≈ 630 × 62 ≈ 0.04M | |
| Rows read, total | **≈ 0.24M** (worst case 0.8M) | **≈ 0.15M** | 5M |
| Requests: incoming WebSocket messages at 20:1, plus alarms and connects | ≈ 1.5k + 2k | ≈ 2.6k + 4k | 100,000 |
| Duration: active 128 MB × wall-clock (estimate below) | ≈ 8,000 GB-s (at most 10,800) | ≈ 10,600 GB-s (at most 10,800) | 13,000 GB-s |
| Stored data | < 50 MB | < 100 MB | 5 GB |

- **Wakes.** An idle room hibernates "after 10 seconds of inactivity" (R5), and each wake re-runs the constructor, which reads the snapshot and the events since it. Treating commands as random arrivals (a combined rate of one per 7.5 s typical, one per 2.5 s heavy), about 26% of gaps exceed 10 s typically, and about 2% when heavy. Sweep alarms (720 a day) wake a hibernated room the same way. The worst case for typical use, a wake before every event, is about 12,200 wakes and 0.8M rows read, a sixth of the 5M limit (it would be 3.3M at 500 events per snapshot).
- **Duration.** The room is billed while active, which includes the 10 s before it hibernates: about 74% of the day typically, almost all of it when heavy. A room that never hibernates uses 10,800 GB-s a day, under the Free plan's 13,000.
- **Requests.** The counts include the clients' 30 s pings (6 sockets × 2,880 a day) as billed incoming messages; whether auto-answered pings count is UNDOCUMENTED. If they don't, requests drop by about 860 a day.
- **Alarms.** The liveness sweep runs every 2 minutes while any socket is open (720 `setAlarm` a day). Lease and slot deadlines add about one per ten commands, and each new socket adds one for its hello deadline plus one to re-arm the sweep.

**Verdict.**
- **Typical use fits the Workers Free plan** for one room: about half the rows-written allowance and about 5% of the rows-read allowance. Rows written is the tightest limit, as R5 predicted.
- **Heavy use exceeds the Free plan's rows written on day 2**, and is at the edge on day 1. On Free, "further operations on your Durable Objects may fail" until 00:00 UTC, so a team expecting heavy use should take the Paid plan.
- **On Paid ($5 a month minimum)** everything fits inside the included quotas: 50M rows written a month (heavy use is about 0.25M for the hackathon), 25 billion rows read, 1M requests, 400,000 GB-s. **The hackathon costs $5**, with no overage.
- More rooms add up linearly. Duration runs out first on Free: a second room that rarely hibernates passes 13,000 GB-s a day.

## What keeps it cheap
- One idem row per command, `WITHOUT ROWID` (a TEXT primary key in a rowid table doubles each insert: measured 2 rows against 1).
- No secondary indexes. Pruning finds old events through the primary key, and reads about what it deletes. The log floor is a `MIN(seq)` lookup, not a scan. Idem rows, which have no time index, are pruned once a day.
- `setAlarm` only when the target is earlier than what is armed.
- Retries cost 0 rows written and refusals cost 1.
- The room hibernates between events, and pings are answered by the runtime without waking it.
- A snapshot every 100 events, not 500 (decided 2026-12-20): a wake's average reads drop from 262 to 62, for about 1.6 more rows written per 100 events.
