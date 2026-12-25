# Phase 0 spikes (throwaway)

These spikes check the Crewlatch design's bets against the real Claude Code (2.1.353). Each spike's README gives the commands, the environment and the measured numbers. Logs and work directories live in `spikes/.work/` and `logs/`, both gitignored. Transcripts and pty logs can contain account details, so they are never committed.

| Spike | Question | Headline |
|---|---|---|
| [a](a-mcp-tool-hook/README.md) | Can an `mcp_tool` PreToolUse hook use the plugin's own server? | Yes. p50 4 ms (a command hook is 61 ms). Fails open on timeout, crash or not-yet-connected. **Interactive: a crashed server stays down for the session.** |
| [b](b-additional-context/README.md) | Does `additionalContext` injection work from `mcp_tool`? | Yes on UserPromptSubmit, PostToolUse, PostToolBatch and SessionStart(compact/clear). **Not on SessionStart startup/resume.** |
| [c](c-idle-wake/README.md) | How do we wake an idle agent? | asyncRewake 24 ms, channel 27 ms, inbox socket 31 ms, monitor 246 ms to turn start. Primary: asyncRewake; fallback: monitor. |
| [d](d-hidden-tool/README.md) | Can a tool be callable by hooks but hidden from the model? | Yes: leave it out of `tools/list`. It costs 0 tokens. |
| [e](e-session-identity/README.md) | Session identity across /clear, compaction, resume | `session_id` changes on `/clear` and fork. There is one server per CC process, and it survives `/clear` and in-session `/resume`. `mcp_tool` is skipped only at launch. |
| [f](f-token-free-harness/README.md) | Can we check these behaviours without an account? (Phase 3) | Yes: the real `claude` against a loopback API stub, `-p` and interactive. **The server never gets `CLAUDE_PID`; its parent pid is right.** |
| [g](g-delivery/README.md) | How do messages reach Claude, and what becomes of late answers? (Phase 4) | A wake can be told from a typed prompt. A dropped hook answer is announced to the server. |
| [h](h-tasks/README.md) | Can our Stop hook keep a turn going, and do hooks see `!` commands? (Phase 5) | Yes, any number of times if tools are used between. No hook runs for `!`. |
| [i](i-git-hooks/README.md) | Which git hooks run when, and how do they tell Claude from a person? (Phase 6) | By `CLAUDE_CODE_SESSION_ID`; `!` commands have it too. A command that outlives its timeout goes on in the background. |
| [j](j-npm-install/README.md) | Can the plugin be installed from npm, and tested before it is published? (Phase 8) | Yes, with a registry stub. **Installed for the user and enabled in a repo, a plain update leaves sessions on the old version**; installed with `--scope local`, it doesn't. |

Shared harness (`_shared/`):
- `server.mjs`: a zero-dependency stdio MCP server whose behavior is driven by `logs/control.json`.
- `hooklog.mjs`: a command-hook logger.
- `trigger.mjs`, `monitor.mjs`, `wake-wait.mjs`: the wake test parts.
- `drive.py`: a pty driver for interactive sessions.
- `hooktimes.mjs`: a `--debug-file` latency parser.
- `env.sh`: per-spike setup. It strips inherited `CLAUDE*` env vars and runs nested sessions with `--model haiku`.

Requirements: Claude Code ≥ 2.1.328, Node ≥ 22, python3 and a logged-in `claude`. The interactive spikes answer the folder-trust dialog the first time.
