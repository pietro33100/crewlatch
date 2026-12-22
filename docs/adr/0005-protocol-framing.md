# ADR 0005: Protocol framing v1

- Status: Accepted (Phase 0). Amended in Phase 2 by A15 (frame sizes and parts) and ADR 0010 (liveness on Cloudflare, close codes); the frame schemas are in `packages/core/src/protocol.ts`.
- Date: 2026-12-19, amended 2026-12-20

## Decision
- Messages are WebSocket **text** frames, each holding one JSON object. Every frame has `"v": 1`. A frame with an unknown `v` gets `err{code:"bad_request"}`, and the connection closes with code 1002.
- **Sizes (A15):** inbound frames are ≤ 16 KiB until a `hello` succeeds (larger: `too_large`, close 1009) and ≤ 1 MiB after (larger: `too_large`, the socket stays open). Binary frames get `bad_request` and close 1003. An outbound frame over 1 MiB is sent as ordered parts.
- Client → relay:
  - `{v, kind:"hello", token, agent_id?, agent:{machine_label, cc_version, branch?}, last_seq?}`
  - `{v, kind:"cmd", id:<uuid v4>, type, payload, as?}`. `as` names one of the member's agents to act for, on a connection that has no agent of its own (A19).
- Relay → client:
  - `{v, kind:"welcome", agent:{id, name}, room:{id, settings_hash}, mode:"events"|"snapshot", events?|snapshot?, seq}`
  - `{v, kind:"ack", id, result}`
  - `{v, kind:"err", id?, code, message}`
  - `{v, kind:"evt", seq, at, type, payload}`
  - `{v, kind:"part", id, n, of, data}`: part `n` of `of` of one oversized frame's JSON text, sent back to back.
- `welcome.agent` is null for a member-only connection (the CLI), which sends `hello` without `agent`. `welcome.member` is `{id, role}`.
- Ping: the client sends the exact text `{"v":1,"kind":"ping"}` every 30 s and gets `{"v":1,"kind":"pong"}`.
- Error codes: `bad_request`, `unauthorized`, `forbidden`, `conflict`, `not_found`, `rate_limited`, `too_large`, `paused`, `idempotency_conflict`, `internal`. `idempotency_conflict` was added in Phase 1 (ADR 0009).
- Ordering: `evt.seq` is strictly increasing per room. A client that sees a gap sends `hello` again with its `last_seq`.
- Idempotency: `(member, cmd.id)` is unique for 24 h. A retry with the same type and payload gets the original `ack` or `err`. A retry with the same id and a different payload gets `err{code:"idempotency_conflict"}`, and nothing is applied (ADR 0009).
- `agent_id` comes from the local `sessions.json` (ADR 0006). The relay re-attaches the connection to that agent **only if the agent belongs to the token's member**. Otherwise it creates a new agent. Claude Code session ids never leave the machine; they change on `/clear` and fork, so they can't be the identity anyway.
- Liveness: WebSocket close events, plus the ping above. On Cloudflare the runtime answers the ping itself, without waking the room, and the relay's alarm checks when it last did (DESIGN §9, ADR 0010); the DO can't observe RFC 6455 pings. It replaces nothing the spec counts as a chatty application heartbeat: one tiny frame per 30 s per socket, never stored.
- Close codes (ADR 0010): clients close with 1000; the relay sends 1002 protocol, 1003 binary, 1009 too large, 4401 unauthorized, 4403 revoked, 4408 timeout, 4409 replaced and 4429 full.
- Every frame is validated with zod on both ends. The schemas live in `core`.
- Agent-agnostic: nothing in the protocol is specific to Claude Code. `cc_version` is an optional label.

## Consequences
The protocol is simple to implement on both runtimes. Commands stay atomic up to 1 MiB, while a connection that hasn't authenticated can send only 16 KiB frames (A15). A snapshot larger than 1 MiB arrives as `part` frames, which replaces Phase 0's `kind:"welcome", part:n/N` sketch.
