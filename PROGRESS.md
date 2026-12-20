# Progress

## Current phase
**Phase 2: the Cloudflare Durable Object relay. Complete, and CI is green.** Branch `phase-2` is pushed to `pietro33100/crewlatch`, and `main` is fast-forwarded to it. The CI run on 2026-12-20 passed all four jobs (Ubuntu and Windows, Node 24 and 26), 345 tests each, so the workerd tests run on Windows too. Nothing has been deployed and no Cloudflare resources exist. Phase 3 starts in plan mode in a new session.

## Phase 2 (2026-12-20)
Per §15 Q5 this is the spec's Phase 7 relay, built first. It meets the spec's Phase 2 acceptance criteria on workerd, locally, with no Cloudflare account. ADR 0010 records the design.

**Built:**
- **`packages/core` additions** (pure; tests first):
  - `protocol.ts`: zod schemas for the v1 frames (`hello`, `welcome`, `cmd`, `ack`, `err`, `evt`, `part`), the exact ping/pong texts, close codes, frame limits (A15), `chunkFrame`, `settingsHash`, the relay's HTTP bodies and its invite commands;
  - `sql.ts`: the relay schema shared with Phase 7 (`events`, `snapshot`, `snapshot_parts`, `idem`, `tokens`, `invites`, `meta`), text-keyed tables `WITHOUT ROWID`, and `splitText` (snapshot parts that never split a surrogate pair).
- **`packages/relay-cloudflare`** (about 1,600 lines in `src/`; the only runtime dependency is `@crewlatch/core`):
  - `src/engine/`: one room's relay logic, host-neutral, for reuse by the Phase 7 Node relay: storage and boot, sessions, auth and invites, limits, the outbox, alarms, reconcile.
  - `src/room.ts`: the `Room` Durable Object (Hibernation API, SQLite, `ctx.storage.sync()` before any frame that reports a commit).
  - `src/index.ts`: the Worker: `POST /v1/rooms` (needs `ROOM_CREATE_SECRET`, fails closed), `POST /v1/rooms/:room/join`, `GET /v1/rooms/:room/ws`.
  - `scripts/dev.ts` (`pnpm --filter @crewlatch/relay-cloudflare dev`), `scripts/smoke.ts` (`… smoke`), `bench/latency.ts` (`… bench`).
- **Dev dependencies:** wrangler 4.176.0, @cloudflare/vitest-plugin 1.13.0 (workerd 1.20261216.1), fast-check 5.0.1. Justified in ADR 0010.
- **Docs:** ADR 0010; A15; ADR 0005, DESIGN §9 and §11 updated; `docs/research/R6-relay.md` (verified facts, with versions); `docs/cost-cloudflare.md`; `docs/deploy-cloudflare.md` (a guide, not run).

**How the relay gets the time:** `Room.now()` returns `Date.now()`, read once per inbound event before any `await`, so production's frozen clock and local workerd's running one behave alike. Core clamps it to the room's last event time, which is persisted, so a host with a clock behind can't revive an expired lease; step-backs are counted. Tests inject a manual clock: on Node through `Host.now`, on workerd through `TestRoom`, which shares the test's isolate, and fire alarms with `runDurableObjectAlarm`. The production `Room` is also tested on the real clock.

**Tests:** 345 in 36 files (core 239 in 22, relay on Node 80 in 9, relay on workerd 26 in 5).
- **Acceptance, on workerd:**
  - 50 agents claim one task at once: one ack, 49 `conflict`, everyone sees one `task_claimed`;
  - overlapping exclusive leases race: one winner;
  - resume from `last_seq` with no loss or duplicate, in events mode and in snapshot mode (below the log floor);
  - abandonment at the grace period and not 1 ms before;
  - a restart mid-stream: acked work and idem rows survive, retries get the stored outcomes, snapshot plus tail equals live state;
  - an agent whose socket a restart dropped goes offline at the next event; hibernation keeps sockets and identities.
- **A state over 9 MB** (375 tasks at core's field limits) is stored in parts; commands, a restart and a resume keep working on workerd.
- **A15 limits**, on Node and workerd: 16,384 bytes before hello reach the parser and 16,385 close 1009; after hello 1,048,576 are accepted and 1,048,577 are refused with the socket kept; a failed hello keeps the 16 KiB cap; a 1.5 MB snapshot arrives as parts and equals live state.
- **Differential test:** core's random walks run through both `execute()` and the engine's command path, with restarts, snapshots, pruning and clock step-backs; outcomes and states must match after every step. At `FC_NUM_RUNS=2000`: 4,974 restarts, 732 replays, 762 conflicts and 309 step-backs, with snapshots and pruning in every run. This carries core's §6 invariant proofs over to the relay.
- **Cost test:** rows written, rows read and `setAlarm` calls for every operation in the cost note, pinned exactly, plus the snapshot's cost and the reads of a wake from hibernation.
- Coverage (lines): core 99.9%, the engine 97.15%, the Durable Object adapter 93.5%, the Worker 96.9%, all under 90% thresholds. v8 coverage turned out to reach into workerd (R6 corrected). Clean at `FC_NUM_RUNS=2000`.
- **A flake, and its real cause:** a resume test failed about 1 run in 8 locally, and once in CI (run #5, `main`, Windows, Node 24).
  - It was first blamed on `abortAllDurableObjects`, which resets every room in the runtime. The workerd target now resets only the room under test, which is better isolation either way, and test files run in parallel. But the failure came back in CI.
  - The real cause: the room never answered a client's close frame, so every client-initiated close took about 10 s to complete, and the test waited exactly 10 s. `webSocketClose` now replies, closes complete in under 1 ms, and a test checks it (it fails without the fix).
  - This was a relay bug too: real clients' closes would have hung for 10 s.
- **Teeth check** (before the review): ten planted bugs, each caught by the named test and reverted: idem rows not persisted, no reconcile at boot, the clock read twice per event, state booted without `state.clock`, no pre-hello cap, frames sent before `durable()`, no re-arm after a tick, no `evt` to the sender, an agent id reused across members, fan-out in the wrong order.
- **Smoke test against `wrangler dev`:** create (refused without the secret), join by invite, two agents race for one task (one ack, one conflict), wrangler killed and started again on the same state, both resume from `last_seq` with nothing lost and their agent ids kept, and the winner's retried claim returns the stored outcome. All passed.

**Measured** (macOS, Node 24.18, `wrangler dev --local`, 50 agents + 1 CLI, 200 rounds):

| | p50 | p99 | §3 budget (p50) |
|---|---|---|---|
| command → ack | 8.9 ms | 14.7 ms | < 150 ms |
| command → each agent's `evt` | 7.4 ms | 13.8 ms | < 200 ms |
| command → the last agent's `evt` | 9.5 ms | 15.3 ms | |

These are local: production adds the network round trip. Rows written: 2 per state-changing command, 0 per retry, 1 per refusal, 0 rows (plus one `setAlarm`) per idle liveness sweep. Rows read: 1 per command, and 12 plus one per event since the last snapshot each time the room wakes from hibernation. A 48-hour, four-agent hackathon at one command per agent per 30 s fits the Workers Free plan (about half its rows written, about 5% of its rows read); heavy use (one per 10 s) needs Paid, which is $5 with no overage (`docs/cost-cloudflare.md`). The command rates are assumptions until Phase 3 agents run.

**Review** (a fresh reviewer subagent, against the acceptance criteria): every criterion passed, with two blockers and several smaller problems. Each fix has a regression test written first (`test/node/hardening.test.ts`; 11 of its 13 tests failed before the fixes):
- **Blocker: a revoked admin's invites kept working.** A revoked admin could rejoin through an admin invite made earlier and revoke the others. Now `member_revoke`'s commit revokes that member's invites, and `join` refuses an invite whose creator is revoked.
- **Blocker: a snapshot over the 8 MB row limit wedged the room.** Core's limits allow a 14 MB state; once its snapshot fell due, every commit threw `SQLITE_TOOBIG`, forever. Snapshots are now stored in parts of at most 1.5 MB, and a 9 MB room round-trips on workerd.
- A failed commit left the client waiting forever. It now gets `err internal` with a fixed message (and the Worker a fixed 500), and nothing changes.
- 32 silent sockets could lock a room for anyone who knows its id. Now a newcomer closes the oldest waiting socket, and the alarm closes a socket exactly at its 10 s hello deadline.
- A socket closing while its hello was being checked left its agent online forever. Seen on the Node host only; now covered.
- Pruning scanned whole tables, and `MIN` with `MAX` scanned the log on every resume, all billed as rows read. Pruning now reads by key range, the log floor is a `MIN` lookup, and idem rows are pruned once a day (which also stops refusals piling up without snapshots). Rows read are now measured.
- The engine's own ping branch didn't count as hearing from a socket (Phase 7 hosts). Also: a reconnect now commits before closing the agent's older socket.
- Weak tests strengthened:
  - the unset-secret test really sends a valid bearer;
  - the restart test checks every in-flight reply against its retry, and the booted state against the pre-restart state;
  - the abandonment test follows the alarms the room actually arms;
  - the 100-invite cap is tested;
  - `SimAgent` rejects a stale snapshot.
- Doc fixes: R6's coverage note and canary references, the deploy guide's undefined `$SECRET`, close code 1000 (clients send it, the relay doesn't), and "non-core" errors in the alarm (it catches all).
- **Tests changed to the new behaviour** (not weakened): "refuses the 33rd unauthenticated socket" became "a 33rd closes the oldest"; two alarm tests now expect the hello deadline to come first; two snapshot readers read parts; the cost test was rewritten to pin every row of the note.

**Found and fixed along the way:**
- A TEXT primary key in a rowid table costs 2 rows written per insert (measured): the text-keyed tables are now `WITHOUT ROWID`, which brought a command from 3 rows to 2.
- Command ids collided in the bench because every client shared the admin's token; idempotency is per member, so ids must be unique per member (see Next).
- wrangler's banner runs an npm update check; the scripts set `WRANGLER_HIDE_BANNER=true` and `WRANGLER_SEND_METRICS=false`.
- A flaky core property test (the generated input could be a substring of a fixed message) now asserts the message is one of the fixed set, which is stronger.

## Phase 1 (2026-12-19)
**Built:**
- **Workspace:**
  - pnpm 12.30.1 via corepack;
  - TypeScript 7.1.2, strict, with `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`;
  - Biome 2.6.11 for lint and format;
  - vitest 5.1.2 with v8 coverage, and core's threshold at 90% lines;
  - Apache-2.0 `LICENSE`, SPDX headers and `CLAUDE.md`.
- **CI:** `.github/workflows/ci.yml` runs Ubuntu and `windows-latest` on Node 24 and 26, with actions pinned to SHAs. Its first run (2026-12-20) passed on all four jobs: lint, typecheck, and 214 tests at `FC_NUM_RUNS=500` with 99.89% line coverage.
- **`packages/core`:** a pure engine of about 2,700 lines in `src/`. The only runtime dependency is zod 4.6.7, justified in commit `702c0bb`. It includes:
  - lease patterns (ADR 0007, A9) and the zod schemas;
  - JSON-plain state, events and `foldEvent`/`reduceEvent` as the only writer, plus `replay`;
  - `apply`, with authorization per the DESIGN §9 table;
  - handlers for rooms, members, settings, agents, tasks, leases, the slot, messages, contracts and tick;
  - the scheduler, `checkEdit` (for the gate and the guard), and `nextDeadline` (for the relay alarm);
  - `execute()` idempotency with `idempotency_conflict`, plus per-key helpers for SQLite-backed stores;
  - a lease index for overlap queries, and a clock that never goes back past the last event.
- **Docs:**
  - ADR 0009 records every semantic choice core makes.
  - ADR 0005 and DESIGN §9 now include `idempotency_conflict`.
  - DESIGN §5's gate order is corrected.
  - Amendment A14 is approved and implemented (see Decisions).

**Tests:** 214 tests in 20 files; about 3,600 lines in `test/`.
- One property file per §6 invariant, each with random walks over a small universe in which collisions are common:
  - 3 members and 4 agents;
  - a DAG of 3–8 tasks;
  - overlapping and case-variant paths;
  - short TTLs;
  - every command type, including settings changes, re-imports, a second admin, task-linked leases and replies;
  - garbage commands, impostor and never-seen agents, a clock that steps back, and retries (same and changed payloads).
- Checkers run after every step. Replay is compared strictly, conflict refusals must trace to a live lease, and no result or event may share an object with another.
- `reference.test.ts` checks `overlaps`, `covers` and `within` against brute force over every path of a generated alphabet (as ADR 0007 promised), and the lease index against a naive scan.
- `hardening.test.ts` reproduces each problem the review found.
- `walk-coverage.test.ts` pins a seed and fails if the walks stop reaching any deep state (queue, grant, merge, bounce, abandonment, expiry) or any refusal code.
- Results: line coverage 99.9%, branch coverage 94%. Clean at `FC_NUM_RUNS=2000` (5 s).
- **Teeth check:** I planted one bug per invariant, ten in all, and each made its invariant's tests fail. After the review I planted four more (index without removal, index without ancestor prefixes, no clock clamp, current grace only); each was caught. All were reverted.

**Measured** (macOS, Node 24.18):
- With 1,500 leases and 400 tasks: `apply` with a keyed idempotency store takes 0.37 ms per command (`execute()` with its in-memory store, about 1.3 ms). `checkEdit` has a p99 of 0.002 ms, against the gate's 30 ms budget. Replay of 10,382 events takes 4 ms and equals the live state.
- At the lease cap (1,998 leases of 50 patterns): a scheduler claim over 500 ready tasks takes 2.5 ms, and one acquire 0.65 ms. Before the index, the reviewer measured 5.1 s for 60 tasks.

**Found and fixed along the way:**
- fast-check 5's `fc.assert` returns a Promise. Without `await`, a failing property showed up only as an unhandled rejection while the test stayed green.
  - Every call is now awaited.
  - Biome's `nursery/noFloatingPromises` is an error.
- The first walks were shallow: about 10 steps, with actors unrelated to the tasks they acted on, so they reached no merge or abandonment.
  - Walks are now longer and owner-aware.
  - The coverage test guards against this coming back.

**Review** (a fresh reviewer subagent; no blocker; its own 1,600-walk fuzzer found no invariant failure under a non-decreasing clock). Fixed, each with a regression test:
- A relay clock stepping back could revive an expired lease into a second overlapping exclusive lease (invariant 2). Core now acts at `max(now, last event time)`, and the reducer refuses an event from the past.
- The 50-agent cap was skipped when a known offline agent reconnected.
- State had no bound: unlimited contract placeholders and agent records. Contracts are capped at 200; agent records at 200, with idle offline agents forgotten.
- One agent could take all 2,000 leases, and the overlap scan was quadratic. Each agent now gets at most 500, and overlap goes through an index.
- Lowering `abandon_grace_min` after a disconnect shortened that agent's grace (invariant 8). The deadline at disconnect is now recorded and the later one governs.
- ADR 0007's promised reference model for patterns was missing (now `reference.test.ts`).
- `checkEdit` treated a path ending in `/**` as free; it is now `invalid`.
- Results and events shared objects (message refs, settings, the reorder queue, constant error outcomes).
- The reducer silently ignored an unknown event type; it now throws.
- Walk gaps (settings, re-import, admin revocation, linked leases, new agents) and a loose `toEqual` in the replay check.

Recorded rather than changed: the idempotency key has no agent in it (ADR 0005), so agents of one member must not reuse ids; they send uuid v4. `contract_subscribe` is agent-only (DESIGN §9 corrected), the scheduler's "unblocks" count and the full limits list are now in ADR 0009, and update and bounce notes go up to 1,000 as ADR 0009 says.

## Decisions
- **§15 answers:**
  - Q1: **Crewlatch**, renamed from AgentRoom (DESIGN §16).
  - Q2: Apache-2.0.
  - Q3: Node ≥ 24.15.
  - Q4: native Windows in v0.1, through a CI `windows-latest` job.
  - Q5: Cloudflare first. The DO relay is Phase 2 and the Node relay Phase 7.
  - Q6: warn on human commits.
  - Q7: `hack/main`.
- **Amendments:** A1–A13 are approved, with A10 committed-only and A13 at 30 min.
- **Plan review:** a retry with the same id and a different payload gets `idempotency_conflict` (ADR 0009).
- **A14 (2026-12-20):** `[ ]` and `( )` are literal in lease patterns, for route files such as `app/[id]`, `[...slug]` and `(group)`. `{ }` are refused, with an error that asks for one pattern per path. `*`, `?` and `!` stay refused. A refused pattern's error now names the parser's reason, from a fixed list.
- **GitHub (2026-12-20):** a private repo, `pietro33100/crewlatch`. Before the first push, the history was scanned (no secrets, tokens, session ids, logs or home paths), `.gitignore` gained secrets, `.dev.vars`, `.wrangler/` and logs, and every commit's author and committer were rewritten to the GitHub no-reply address. That rewrite changed every commit id, so ids quoted before 2026-12-20 no longer exist. This repo's `user.email` is now the no-reply address.

- **Phase 2 (2026-12-20):**
  - `crewlatch relay dev` spawns this workspace's pinned wrangler until Phase 7, then runs the Node relay in-process, so the published CLI never carries workerd.
  - Room creation needs the relay's create secret and fails closed without one.
  - A15: 16 KiB inbound frames until hello succeeds (larger closes 1009), 1 MiB after (larger is refused, the socket stays open), outbound frames over 1 MiB as parts.
  - **Snapshot interval: 100 events**, not 500 (ADRs 0003, 0004 and 0010 updated). A wake from hibernation reads 12 rows plus the events since the snapshot: 62 on average instead of 262, for about 1.6 more rows written per 100 events.
  - Workerd tests restart only their own room, and test files run in parallel. The room answers client close frames itself (they took 10 s before).

## Next
1. Phase 3, the local agent process and the CLI, starting in plan mode. From Phase 2 it inherits:
   - `crewlatch relay dev` = `scripts/wrangler.ts`'s `startDev` (`wrangler dev --local --ip 127.0.0.1`, state in `.wrangler/state`, the secret in `.dev.vars`);
   - **command ids must be unique per member, not per connection**: a member's agents and its CLI share a token, and idempotency is keyed by (member, id). Use uuid v4;
   - the client sends the exact `{"v":1,"kind":"ping"}` every 30 s, reassembles `part` frames, and resumes with `last_seq`;
   - `scripts/client.ts` is a minimal reference client.
2. Phase branches stay stacked: `phase-3` starts from `phase-2`, and `main` is fast-forwarded once a phase's CI is green.

## Known issues and open items
- **CI notice:** on Windows, `pnpm/action-setup`'s installer prints Node's `DEP0190` deprecation warning (it spawns with `shell: true`). It comes from that third-party action, not from Crewlatch, and is harmless.
- **`gh` lives in `/opt/homebrew/bin`**, which isn't on the PATH of agent shells; call it by full path. Pushes use `gh auth git-credential` as a one-off helper, so the global git config stays unchanged.
- **`rebase_needed` covers lease overlap only.** Overlap with other agents' branches needs git, and comes in Phase 6.
- **The clock is clamped only backwards.** A relay clock that jumps forward expires leases, the slot and abandonment early in real time; that is safe for invariant 2 but surprising. Workers have no monotonic clock that survives a move to another host, so a forward jump can't be detected; it shows up later as a counted step-back.
- **Room state has no byte budget.** Core's per-field limits allow a state of tens of MB (500 full tasks are about 14 MB; 2,000 leases of 50 long patterns could add about 50 MB), against a Durable Object's 128 MB of memory. Storage now copes (snapshot parts), but memory doesn't have a bound. A total-size cap would change the spec's limits, so it is a Phase 8 amendment candidate.
- **Unauthenticated traffic still costs something.** Anyone who knows a room id (it is in the committed `.crewlatch.json`) can open sockets and send frames. Each costs a billed request, and the runtime accepts messages of up to 32 MiB before the relay's 16 KiB check sees them (unconfirmed whether that can exhaust memory). Cloudflare-level rate limiting is outside Crewlatch.
- **Untestable locally:** production's frozen clock (the read-once rule is what makes local tests representative) and whether the output gate covers `ws.send` (the relay awaits `storage.sync()` before any frame that reports a commit, so it doesn't rely on it).
- **The cost figures assume** production counts rows written as local workerd reports them (UNDOCUMENTED), and that auto-answered pings may be billed as incoming messages.
- **The lease index** is a per-process cache of 16 rooms. A relay hosting more rooms in one isolate rebuilds the index when it switches; correct, just slower.
- Carried over from Phase 0:
  - We rely on two undocumented behaviors: hooks calling the unlisted `_hook`, and `mcp_tool` on in-session `/resume`. Both need contract tests in Phase 3.
  - An interactive session doesn't restart a crashed local process (A11 mitigates this).
  - Live Claude Code checks on Windows are unverified.
  - The asyncRewake waiter is deaf after its `timeout`, so it re-arms at every Stop.
  - The asyncRewake and monitor wakes are untested in `-p` mode.
  - `additionalContext` on SessionStart(`clear`) is not separately verified.
  - The Stop waiter costs about 60 ms of CPU in unconfigured repos.
