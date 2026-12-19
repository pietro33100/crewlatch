# Spike b: injecting `additionalContext` from hooks

**Question.** Can `mcp_tool` hooks inject text into the model's context on PostToolUse, PostToolBatch, UserPromptSubmit and SessionStart, and on which SessionStart sources do they run?

**Environment.** Claude Code 2.1.353, macOS 27.0.1, Node 24.18.0, `--model haiku`, `-p` (resume checked interactively in spike e). Measured 2026-12-19.

## Commands
```sh
spikes/b-additional-context/run.sh
```
The server injects a distinct nonce per event: `NONCE-UPS-…`, `NONCE-POST-…`, `NONCE-BATCH-…` and `NONCE-SS-MCP-… source=<source>`. A command hook on SessionStart injects `NONCE-SS-CMD-… source=<source>`. The model is asked to list every nonce it can see. The script also counts which hooks ran, from the server log and the hook log.

## Measured
| Event (hook type) | Ran? | Reached the model? | Rendered as |
|---|---|---|---|
| UserPromptSubmit (`mcp_tool`) | yes, every prompt | **yes** | system reminder next to the prompt: "UserPromptSubmit hook additional context: …" |
| PostToolUse, matcher `Read` (`mcp_tool`) | yes | **yes** | next to the tool result |
| PostToolBatch (`mcp_tool`) | yes, once per batch | **yes** | after the batch's results |
| SessionStart `startup` (`mcp_tool`) | **no**: "mcp_tool hooks are not available for the 'SessionStart' hook event (no MCP client context)" | no | – |
| SessionStart `resume` (`mcp_tool`) | **no**, same error | no | – |
| SessionStart `compact` (`mcp_tool`) | yes | **yes** | system message: "SessionStart hook additional context: …" |
| SessionStart `clear` (`mcp_tool`) | yes (spike e) | not checked separately; same path as compact | – |
| SessionStart, every source (`command`) | yes | **yes** for startup, compact and resume (spike e: the model quoted a random token injected on resume) | system message |

Each injection is stored in the transcript as a `hook_additional_context` attachment. A hook that returns `{}` adds no attachment and nothing to the request (spike a).

## Findings
1. `additionalContext` from `mcp_tool` works mid-turn on PostToolUse and PostToolBatch, and per prompt on UserPromptSubmit. That validates the spec's delivery paths: urgent events at the next tool call, and a digest per prompt.
2. **PostToolBatch fires once after a batch of parallel tool calls.** PostToolUse fires once per tool. For urgent delivery, inject from PostToolBatch, or dedupe in the local process so the same event isn't injected twice.
3. **SessionStart at launch (`startup`, launch-time `resume`, `fork`; see spike e) cannot use `mcp_tool`,** because the hook runs before MCP clients connect. In-session `/resume` can. They need a `command` hook (about 60 ms to spawn `node`, spike a). That process can't reach the session's MCP server through Claude Code, so it reads a context snapshot that the local process writes to `CLAUDE_PLUGIN_DATA`. On first launch there is no snapshot yet, so the first UserPromptSubmit carries the room context instead. This is amendment A2 in `docs/AMENDMENTS.md`.
4. Docs (R1) cap `additionalContext` at 10,000 characters per field, well above the 300, 800 and 600 character budgets in §3.
