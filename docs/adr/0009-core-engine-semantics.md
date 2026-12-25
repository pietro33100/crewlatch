# ADR 0009: Core engine semantics

- Status: Accepted (Phase 1). The idempotency rule follows your plan review on 2026-12-19. A14 (literal `[ ]` and `( )`, refused braces) was approved on 2026-12-20, and A16 (your next session takes over what your last one left leased) on 2026-12-22.
- Date: 2026-12-19

## Context
The spec fixes the domain model (§5), the invariants (§6) and the authorization rules (§7, DESIGN §9). It leaves many small choices open: when exactly a lease counts as expired, what a re-import may change, who may renew the slot, and so on. This ADR records each choice that `packages/core` makes, so both relays behave identically and the property tests have a written reference. Wherever possible, the simplest rule was chosen.

## Decision

### Shape
- **State** is JSON-plain: records, arrays, strings, numbers, booleans and null. A snapshot is `JSON.stringify`.
- **`foldEvent` is the only writer.** `apply` copies the records once per command into a draft. Handlers emit events, and each event is folded into the draft immediately, so later reads see it. Entities are replaced rather than mutated, so input states are never touched; the tests deep-freeze them.
- **Events carry every decided value** (ids, expiries, names, resulting status). Folding is bookkeeping only, so `replay(events, from?)` reproduces live state from empty or from a snapshot (invariant 5). `foldEvent` refuses an event whose `seq` doesn't follow.
- **Order of checks in `apply`:**
  1. The command type is known, else `bad_request`.
  2. The room exists, except for `room_create`, else `not_found`.
  3. The caller is allowed to send the command (below).
  4. The payload is a strict zod object, else `bad_request`.
  5. The handler runs.
  
  A rejection returns **the input state object itself** and no events. Only `CoreError` becomes a rejection; any other exception is a bug and propagates.
- **Callers:**
  - The `system` audience is the relay itself: `room_create`, `member_join`, `agent_connect`, `agent_disconnect` and `tick`.
  - Every other command needs a member that exists and isn't revoked, else `unauthorized`. An `agent_id`, when present, must belong to that member, else `unauthorized`.
  - Admin commands need `role=admin`, else `forbidden`.
  - Agent commands need an agent, else `bad_request`, and the agent must not be offline, else `conflict`. That rules out commands from an agent whose socket is already closed.
  - `send` is open to any member, with or without an agent.
- **Errors:** a fixed code, and a message from a fixed template. A message may name ids and names that have already been validated, and never anything else. A schema error names only the schema path, such as `invalid send payload at to`. A refused path or pattern adds the parser's reason, which comes from a fixed list (`PARSE_REASONS`), such as `invalid lease_acquire payload at patterns.1: braces aren't supported; list each path as its own pattern`.
- **Results and events are fresh objects.** No result, event or stored outcome shares an object with another, so a relay that edits one can't corrupt the next.
- **Ids** that are keys of `Object.prototype` (`constructor`, `toString` and so on) are refused. Every record lookup also goes through `Object.hasOwn`.

### Time and expiry
- `now` is injected, in ms. A lease or the slot is **live while `expires_at > now`**, so at `expires_at` exactly it has expired.
- **Time never goes back.** State keeps `clock`, the time of the last event. Core acts at `max(ctx.now, clock)`: every handler, query and idempotency timestamp uses that clamped time, so event times never decrease, and the reducer refuses an event dated before `clock`. Without this, a relay clock stepping back (NTP, or a Durable Object moving hosts) could revive an expired lease after someone else had taken the path, giving two live overlapping exclusive leases (invariant 2). A clock that jumps forward is not caught; expiry then simply comes early.
- Expiry is enforced **on every read**: conflict checks, the scheduler, `checkEdit` and renewals all compare against `now`. `tick` turns expiry into events, as housekeeping:
  - `lease_expired`;
  - slot expiry, as a bounce back to the author with the note `slot expired`;
  - abandonment.
  
  A tick with nothing due is accepted and emits nothing. That is the one accepted command without events. The relay calls `tick` at `nextDeadline(state)`.

### Leases
- Ids are `L<seq>`, where seq is that of the `lease_acquired` event. The default TTL is `lease_ttl_min`; `minutes` runs from 1 to 1,440.
- **Renewal** works only on a live lease. An expired lease must be acquired again, with conflict checks, because someone else may hold the path by then.
- **`shared_paths`:** in an exclusive request, patterns under `shared_paths` become a separate shared lease. The ack lists them under `shared`.
- **Claim leases:** the task's `touches` are split the same way into at most two leases, exclusive first. They are linked to the task (`task.lease_ids`) and last `lease_ttl_min`; the client renews them while the task stays claimed (DESIGN §5). They are released when the task is released, merged, cancelled or abandoned.
- **`checkEdit` order:**
  1. under `shared_paths`: allowed;
  2. another agent's **live exclusive** lease covers the path: **blocked**, unless it gives way to me (below): then free, even if I hold a shared lease on it;
  3. a live lease of mine covers it: allowed;
  4. otherwise free, under the room's `edit_policy`.
  
  A shared lease of mine never overrides someone else's exclusive one. This corrects the earlier order in DESIGN §5.
- **A lease that gives way (A16).** A new session is a new agent (ADR 0006), so without this rule people would be locked out of the files they were just editing. A live exclusive lease gives way to an agent if all of these hold:
  - it was taken automatically (`auto`) and has no task;
  - its holder is offline;
  - both agents belong to the same member;
  - the request covers every pattern of the lease.

  It is no conflict for that agent in `checkEdit`, `lease_acquire`, `claim_task` and the scheduler. An exclusive `lease_acquire` or a claim that overlaps it ends it (`lease_released`, reason `taken_over`) and leases the files to the new agent in the same command, so teammates never see them free. If the request is refused, nothing moves. For everyone else the lease blocks as before.

  The last condition keeps invariant 2 simple: whatever moves lies inside the request, which has just been checked against every other lease. A first version moved the lease whole, files that weren't asked for included, and broke the invariant when the old agent held one of those files through a second lease. The random walks found it in CI.
- When `shared_paths` changes, existing leases keep their modes.
- `checkEdit` refuses a path of `**` or ending in `/**` as `invalid`: a file literally named `**` is legal on POSIX, but it would read as a directory prefix.
- **Budget:** each agent may hold up to 500 of the room's 2,000 leases, and 2,500 of its 10,000 leased patterns (A21), so one agent can't starve the rest. The patterns are what bounds the size of a room's leases, at about 5 MB. An agent near the cap should lease a directory instead of single files.
- **Overlap queries** go through an index of pattern bases (exact paths, `dir/**` prefixes, and every pattern filed under its ancestor directories), kept up to date by diffing lease objects. It is memoization only: the answers are those of `overlaps` over every live lease, which a reference test checks.

### Tasks
- **Import:**
  - Unknown ids are added as `proposed`, or as `todo` with `approve`.
  - An existing task whose spec is unchanged is skipped.
  - A changed spec is applied only while the task is `proposed`, `todo` or `ready`; otherwise the whole import is refused with `conflict`. A `ready` task whose new dependencies aren't all merged goes back to `todo`.
  - With `approve`, existing `proposed` tasks are approved.
  - Duplicate ids, self-dependencies and cycles are `bad_request`; unknown dependencies are `not_found`.
  - The import is atomic.
  - An import that changes nothing is refused with `conflict`, so every accepted import emits events.
- **Readiness:** after each import, approval and merge, every `todo` task whose dependencies are all `merged` becomes `ready`, in id order (invariant 7). A cancelled dependency keeps its dependents in `todo`.
- **Claim:**
  - The task must be `ready`, else `conflict`. A paused room gives `paused`.
  - The touches must not overlap another agent's live exclusive lease, else `conflict`.
  - The branch is `task/<id>`. It is kept across claimants.
  - An agent may hold several tasks.
  - With no id, the scheduler picks the task (spec §7). "Tasks it unblocks" counts its direct dependents that aren't `merged` or `cancelled`.
- **`task_update`**, by the claimant only:

| Action | From | To |
|---|---|---|
| `progress` | `claimed`, `blocked` | unchanged; the note is updated |
| `blocked` | `claimed` | `blocked` |
| `unblocked` | `blocked` | `claimed` |
| `release` | `claimed`, `blocked` | `ready`; leases released, branch kept |
| `submit` | `claimed` | `queued`, and `merging` at once if the slot is free |

  `submit` is the spec's slot request. Any other combination is `conflict`.
- **Cancel** (admin only) works from any status except `merged` and `cancelled`. It releases the task's leases and frees the slot if the task held it.

### The merge slot
- **FIFO.** The head of the queue is granted the slot whenever the slot is free: after a submit, a merge, a bounce, a cancel, a slot expiry or an abandonment. A grant lasts `slot_ttl_min`.
- **Renewal** is by the holder task's claimant, while the slot is live.
- **`slot_report_merged` and `slot_bounce`** are by the task's claimant. They are accepted from the holder even after its TTL has passed if no tick has run yet, because nobody else can have been granted the slot in between. `slot_bounce` also withdraws a task that is still queued.
- **Merge** releases the task's leases and the slot, and marks the task `merged`. The author stays as `claimant`. Dependents become ready. Each other agent whose **live leases** cover a changed file gets `rebase_needed`. Branch overlap needs git and comes in Phase 6. Then the next task is granted the slot.
- **`slot_reorder`** is admin only, and the new order must be a permutation of the queue, else `bad_request`.

### Agents and members
- **`agent_connect`:**
  - A new agent id registers the agent and assigns its name, which is deterministic from the id and unique in the room.
  - A known id reconnects it and keeps its name.
  - An id that belongs to another member gets `forbidden`; the relay then creates a new agent (ADR 0006).
- **The agent cap** (50) counts only agents that aren't offline, so old sessions don't fill the room. It applies to reconnects too: a known offline agent can't come back while 50 others are connected.
- **Agent records** are capped at 200, offline ones included. A new agent past that forgets the least recently seen offline agent holding no task and no lease (`agent_forgotten`, which also drops its contract subscriptions). If every offline agent still holds work, the new agent gets `too_large`.
- **Revoking** a member takes their agents offline. Abandonment then releases their work after the grace period. The last admin can't be revoked.
- **Abandonment** (invariant 8) happens at the first tick at or after the agent's deadline: the later of `offline_at` plus the grace in force when it went offline (recorded in `agent_offline` as `abandon_at`) and `offline_at` plus the current grace. Changing `abandon_grace_min` therefore never shortens anyone's grace period; raising it extends it. It releases the agent's leases, returns its active tasks to `ready` with their branches kept, and frees the slot if the agent held it. A reconnect before then clears `offline_at`. The one thing that may end earlier is an automatic lease without a task, by passing to the same member's next agent (A16).
- **Pause** stops new claims only. Merges, the slot and messages keep working.

### Messages and contracts
- **Peers send** `question`, `answer`, `heads_up`, `blocked`, `unblocked` and `done`. `contract_changed`, `rebase_needed` and `system` come only from the room, and their text is a fixed template.
- **Recipients** must exist: an agent by name, a member or a task. A `path:` recipient must be a valid pattern.
- **Replies** inherit the parent's thread. The parent must still be in the ring, which keeps the last 1,000 messages.
- **Sending has limits** (A18), all computed from the messages in room state: 3 in 10 s and 6 a minute per sender, no repeat of a text to the same recipient within 60 s, no `urgent` to `all` from an agent, and 6 messages between agents in a thread without a person. A sender is an agent, or a member writing without one. Without a `reply_to`, a message continues the sender's last thread with those it reaches, unless it has been quiet for 30 min. A message records in `reached` which agents a `task:` or `path:` address meant when it was sent.
- **The room writes** to a task's claimant when someone else cancels it (urgent), and to everyone when it is paused or resumed.
- Text is stored exactly as sent. Rendering strips control characters (DESIGN §7).
- **Contracts:**
  - A subscription can come before the first publish; it creates a version-0 placeholder. Subscribers are agents, so `contract_subscribe` needs an agent (DESIGN §9 says "Anyone"; corrected there).
  - A room holds at most 200 contracts, placeholders included.
  - Anyone may publish a new contract. Changing an existing one takes its owner agent, or the active claimant of its owning task.
  - Every publish bumps the version and sends `contract_changed` to the other followers: subscribers, and claimants of active tasks that list the contract in `contracts_in` (ADR 0013).

### Idempotency (invariant 6)
- **The store** is `execute()`'s, kept outside room state. It maps `(member, or system) + command id` to `{canonical JSON of {type, payload}, outcome, first-run time}`, for 24 h from the first run.
- **Same id, same type and payload:** the stored outcome, **errors included**, with `replayed: true`, no events and the same state object.
- **Same id, different type or payload:** `idempotency_conflict`, with no events and no change. The stored original stays, so a later exact retry still gets it.
- Ids are 1 to 128 characters. The key has no agent in it (ADR 0005), so two agents of one member must not reuse an id: clients send uuid v4 ids, and a reused id gets the first command's outcome. Comparison uses canonical JSON (sorted keys) rather than a hash, because core can't import `crypto`, and frames are at most 16 KiB.

### Limits (enforced in core)
- Room size:
  - 100 members;
  - 50 connected agents, and 200 agent records;
  - 500 tasks;
  - 2,000 leases, at most 500 per agent;
  - 10,000 leased patterns, at most 2,500 per agent (A21). Expired leases count until the next tick removes them, and a room from before this limit keeps what it has;
  - 200 contracts;
  - 100 `shared_paths`;
  - 1,000 messages in the ring.
- Text:
  - message text up to 500 chars;
  - task titles up to 200;
  - goals, `done_when`, summaries and notes (task notes, update and bounce notes) up to 1,000;
  - names 1 to 32 chars of `[A-Za-z0-9 ._-]`.
- Per command:
  - 50 patterns per lease and 50 touches;
  - 20 `depends_on` and 20 each of `contracts_in` and `contracts_out` per task;
  - 100 ids per command (lease renew and release, approve);
  - 20 recent paths;
  - 1,000 merged files;
  - 10 refs of each kind.

  Connection rate limits and the 16 KiB frame cap belong to the relay.

## Consequences
- Both relays get identical behavior from one pure function, and the property tests exercise exactly that function.
- The rules above are the reference for the relay integration tests in Phase 2.
- Reads must always pass `now`. Code that skips it would see expired leases as live, so the local gate and the guard call `checkEdit` rather than reading leases directly.
