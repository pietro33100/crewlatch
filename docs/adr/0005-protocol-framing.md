# ADR 0005: Protocol framing v1

- Status: Accepted (Phase 0)
- Date: 2026-12-19

## Decision
- Messages are WebSocket **text** frames, each holding one JSON object of at most 16 KiB. Every frame has `"v": 1`. A frame with an unknown `v` gets `err{code:"bad_request"}`, and the connection closes with code 1002.
- Client → relay:
  - `{v, kind:"hello", token, agent:{session_ref, machine_label, cc_version, branch?}, last_seq?}`
  - `{v, kind:"cmd", id:<uuid v4>, type, payload}`
- Relay → client:
  - `{v, kind:"welcome", agent:{id, name}, room:{id, settings_hash}, mode:"events"|"snapshot", events?|snapshot?, seq}`
  - `{v, kind:"ack", id, result}`
  - `{v, kind:"err", id?, code, message}`
  - `{v, kind:"evt", seq, at, type, payload}`
- Error codes: `bad_request`, `unauthorized`, `forbidden`, `conflict`, `not_found`, `rate_limited`, `too_large`, `paused`, `internal`.
- Ordering: `evt.seq` is strictly increasing per room. A client that sees a gap sends `hello` again with its `last_seq`.
- Idempotency: `(member, cmd.id)` is unique. A retry gets the original `ack` or `err`.
- `session_ref` is an opaque, salted hash of the Claude Code `session_id`. It is used only to re-attach after reconnects, never as an identity on its own.
- Liveness uses protocol-level ping/pong only. There are no application heartbeats.
- Every frame is validated with zod on both ends. The schemas live in `core`.
- Agent-agnostic: nothing in the protocol is specific to Claude Code. `cc_version` is an optional label.

## Consequences
The protocol is simple to implement on both runtimes. 16 KiB frames fit the DO attachment and message limits with room to spare, and they bound the cost of a broadcast. A snapshot larger than 16 KiB is sent in chunks: `kind:"welcome", part:n/N`.
