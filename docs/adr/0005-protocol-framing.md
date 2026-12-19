# ADR 0005: Protocol framing v1

- Status: Accepted (Phase 0)
- Date: 2026-12-19

## Decision
- Messages are WebSocket **text** frames, each holding one JSON object of at most 16 KiB. Every frame has `"v": 1`. A frame with an unknown `v` gets `err{code:"bad_request"}`, and the connection closes with code 1002.
- Client → relay:
  - `{v, kind:"hello", token, agent_id?, agent:{machine_label, cc_version, branch?}, last_seq?}`
  - `{v, kind:"cmd", id:<uuid v4>, type, payload}`
- Relay → client:
  - `{v, kind:"welcome", agent:{id, name}, room:{id, settings_hash}, mode:"events"|"snapshot", events?|snapshot?, seq}`
  - `{v, kind:"ack", id, result}`
  - `{v, kind:"err", id?, code, message}`
  - `{v, kind:"evt", seq, at, type, payload}`
- Error codes: `bad_request`, `unauthorized`, `forbidden`, `conflict`, `not_found`, `rate_limited`, `too_large`, `paused`, `idempotency_conflict`, `internal`. `idempotency_conflict` was added in Phase 1 (ADR 0009).
- Ordering: `evt.seq` is strictly increasing per room. A client that sees a gap sends `hello` again with its `last_seq`.
- Idempotency: `(member, cmd.id)` is unique for 24 h. A retry with the same type and payload gets the original `ack` or `err`. A retry with the same id and a different payload gets `err{code:"idempotency_conflict"}`, and nothing is applied (ADR 0009).
- `agent_id` comes from the local `sessions.json` (ADR 0006). The relay re-attaches the connection to that agent **only if the agent belongs to the token's member**. Otherwise it creates a new agent. Claude Code session ids never leave the machine; they change on `/clear` and fork, so they can't be the identity anyway.
- Liveness uses protocol-level ping/pong only. There are no application heartbeats.
- Every frame is validated with zod on both ends. The schemas live in `core`.
- Agent-agnostic: nothing in the protocol is specific to Claude Code. `cc_version` is an optional label.

## Consequences
The protocol is simple to implement on both runtimes. 16 KiB frames fit the DO attachment and message limits with room to spare, and they bound the cost of a broadcast. A snapshot larger than 16 KiB is sent in chunks: `kind:"welcome", part:n/N`.
