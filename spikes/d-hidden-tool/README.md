# Spike d: an MCP tool that hooks can call but the model can't see

**Question.** Can AgentRoom's hook handler (`_hook`) be callable from `mcp_tool` hooks while staying out of the model's tool list?

**Environment.** Claude Code 2.1.353, macOS 27.0.1, Node 24.18.0, `--model haiku`, `-p`. Measured 2026-12-19.

## Commands
```sh
spikes/d-hidden-tool/run.sh unlisted    # the server omits _hook from tools/list but still handles tools/call _hook
spikes/d-hidden-tool/run.sh deny-rule   # _hook is listed, and the session adds --disallowedTools mcp__plugin_spike_spike___hook
```
Each run tries an edit of `src/locked.txt`, which the hook denies. It then asks the model to list every tool whose name contains `spike`. The script counts occurrences of `_hook` in the API request blobs stored in the transcript.

## Measured
| Variant | Hook called `_hook`? | Decision applied? | Hook round trip | Tools the model lists | `_hook` in model requests |
|---|---|---|---|---|---|
| **unlisted** (not in `tools/list`) | **yes** | deny applied | 10 ms | `spike_ack` only | **0** |
| deny-rule (`--disallowedTools`) | yes | deny applied | 3 ms | `spike_ack` only | 0 |
| baseline (spike a, listed) | yes | yes | p50 4 ms | `spike_ack`, `_hook` (as deferred names) | yes, the name only |

## Findings
1. **Claude Code does not check `mcp_tool` hook calls against the server's advertised tool list.** A tool that is never returned by `tools/list` is still called by hooks, and its result is parsed normally. The model never sees it; it appears only in local `data-flow-records` telemetry in the transcript, not in any request.
2. **Permission deny rules also hide a listed tool from the model without blocking hooks.** That needs settings on every machine, so the unlisted approach is simpler and needs no user config.
3. **Consequence for the §3 token budget:** the hook handler costs **0 model-facing tokens**. In a repo without `.agentroom.json`, the server can return an empty `tools/list` and still answer hooks, so they can return `{}` at once.
4. Plugin MCP tools reach this model as **deferred** tools: only the name is listed until Claude loads the schema with tool search. The full-description budget (≤ 2,000 tokens) still applies once loaded, and the always-on cost is the 7 names. Whether to mark some tools `alwaysLoad` is a Phase 3 measurement.

**Verdict.** Use an unlisted `_hook` tool. The spec's fallback, a visible `_hook` tool with a "never call this" description, isn't needed. A spec clarification is proposed in `docs/AMENDMENTS.md`.

**Risk.** This is undocumented behaviour, not a documented guarantee. A Phase 3 contract test (an unlisted tool reached from a hook) will catch a regression in a future Claude Code version. The fallback is the deny-rule variant, or a listed `_hook` with a "never call" description.
