# Proposed amendments to docs/MASTER_PROMPT.md (Phase 0)

Each item gives the spec text, the evidence, and the proposal. **Status: pending your answer.** Until you answer, DESIGN.md marks each affected place "(pending A#)". Nothing has been implemented, because Phase 0 contains no product code.

## A1. Hook server name and matchers (§8 sketch). Clarification only.
- **Spec:** `"server": "agentroom"`.
- **Evidence:** plugin servers are addressed as `plugin:<plugin>:<server>`. Model-facing tool names are `mcp__plugin_<plugin>_<server>__<tool>`, and a matcher on the bare server key never fires (F2, S-a).
- **Proposal:** use `"server": "plugin:agentroom:agentroom"` and the matcher `mcp__plugin_agentroom_agentroom__.*`. If the plugin is renamed (§15 Q1), these strings change with it.

## A2. SessionStart on startup and resume can't use `mcp_tool` (§8 hooks table)
- **Spec:** SessionStart(startup, resume, compact) connects and injects ≤ 600 chars, implicitly through the same `mcp_tool` transport.
- **Evidence:** at launch, "mcp_tool hooks are not available for the 'SessionStart' hook event (no MCP client context)". This held for `startup` and `resume` in both `-p` and interactive sessions. `compact` and `clear` work (F8, S-b, S-e).
- **Proposal:**
  - SessionStart(`startup|resume`) becomes a **command hook**, `node ${CLAUDE_PLUGIN_ROOT}/dist/hook-session-start.js`, at about 60 ms and only once per launch. It reads the room snapshot that the local process last wrote to `CLAUDE_PLUGIN_DATA/<repo-key>/context.json` and prints the ≤ 600-char context. With no snapshot, it prints the one-line join hint, or nothing if the repo has no `.agentroom.json`. It never touches the network.
  - SessionStart(`clear|compact`) stays `mcp_tool`.
  - **Backstop:** the first UserPromptSubmit after a process start includes the room context if the snapshot was missing or stale. This happens once and counts against the 800-char digest budget.

## A3. Hidden hook tool (§8 "Hook handlers")
- **Spec:** if a tool can't be hidden, expose one `_hook` tool whose description says never to call it.
- **Evidence:** a hook can call a tool that the server leaves out of `tools/list`. The model never sees it and the call works (F9, S-d). This is undocumented.
- **Proposal:** `_hook` is **unlisted**, so it costs 0 tokens. A contract test in Phase 3 asserts this on each supported Claude Code version. Fallback: a listed `_hook` with a "never call" description, or a deny rule.

## A4. Idle-wake mechanism and an extra IPC path (§8 Delivery, §4 "no port discovery")
- **Spec:** choose between a plugin monitor, a channel, and a Stop hook with asyncRewake.
- **Evidence:** all three, plus the inbox socket, meet the < 2 s budget (24–246 ms to turn start, about 0.9–1.2 s to the model's first tool call). Channels need a dev flag and a dialog on every launch. asyncRewake is documented and flag-free, but is killed at its `timeout` (F19–F23, S-c).
- **Proposal:**
  - **Primary:** an asyncRewake Stop-hook "waiter". It is a command hook that long-polls the local process over a **per-process Unix socket** at `CLAUDE_PLUGIN_DATA/run/<CLAUDE_PID>.sock`, mode 0600. It exits 2 with a fixed, plugin-authored line, and the UserPromptSubmit `mcp_tool` hook then injects the labelled event.
  - **Fallback:** a plugin monitor (`experimental.monitors`) on the same socket.
  - Channels become a later opt-in. The inbox socket is tracked but not used.
  - This adds one local IPC path. It is used only for wake, so all lease and digest traffic stays on `mcp_tool`. The socket is a filesystem path, not a TCP port, so the §12 Host and Origin checks don't apply. Access is restricted by file mode.
- **Long timeout verified:** `timeout: 3600` still woke the session after 657 s idle (turn start +145 ms). The waiter uses a 4 h timeout and re-arms at every Stop, so the monitor fallback stays off by default.
- **Budget wording:** spec §3 "idle agent woken < 2 s" is met when measured to turn start (24–246 ms). The model's first action after a long idle period is about 3 s, because the prompt cache has gone cold. Proposal: Phase 4 measures turn start against the budget, and reports time-to-first-action separately.

## A5. Mid-turn delivery hook (§8 PostToolUse row)
- **Spec:** PostToolUse on all tools injects urgent events.
- **Evidence:** PostToolBatch fires once per batch of parallel tool calls and reaches the model (F10, S-b). PostToolUse fires once for each tool.
- **Proposal:** use **PostToolBatch** for urgent mid-turn delivery. That gives one injection per batch and no duplicates. Keep a PostToolUse hook only where per-tool data is needed. None is needed in v0.1.

## A6. SessionEnd fires on `/clear` (§8 SessionEnd row)
- **Evidence:** SessionEnd runs with `reason: "clear"`, then SessionStart(`clear`) brings a new `session_id`, in the same process (F13, F15, S-e).
- **Proposal:** SessionEnd marks the agent offline **unless** `reason` is `clear`. `/clear` keeps the same agent and its claims, and the new `session_id` is mapped to it (ADR 0006).

## A7. Positioning text (§2). Update only.
- **Evidence (F35–F37):**
  - Cross-session messaging now wakes idle sessions and reaches the same account's other machines.
  - MCP Agent Mail now has pre-push guards and authenticated networked HTTP. It still polls, has no account model, and has no merge queue.
- **Proposal:** reword §2 so it no longer says these lack waking or networking. AgentRoom's niche, different people and accounts plus structured coordination plus push, still holds. Agent Mail's license rider means **ideas only**: no code, no running or benchmarking it. That affects the backlog "benchmark harness" item only if it ever meant comparing against Agent Mail.

## A8. Runtime baseline (§15 Q3 and §4). Depends on your answer.
- **Evidence:** Node 26 is now the Active LTS, and Node 24 has been in maintenance since 2026-10-20. `node:sqlite` works unflagged on 24.18 (F34).
- **Proposal:** "current Node LTS" means `engines: >=24.15`, with CI on 24 and 26 and development on 26. The plugin bundles plain JS, so whatever `node` is on PATH runs it. If `node` is missing, `doctor` and SessionStart print the requirement.
