# Spike f: contract checks against the real `claude`, with no tokens and no login

**Question.** Can the behaviours Crewlatch relies on be checked against the real Claude Code binary without an account? And do Phase 0's facts still hold on 2.1.355?

**Environment.** Claude Code 2.1.355 (and 2.1.319, 2.1.352, 2.1.353 where noted), macOS 27, Node 24.18.0. Measured 2026-12-22.

## How it works
- `stub.mjs` is a loopback stand-in for the Messages API: scripted replies (text or tool calls), and every request recorded.
- `lib.mjs` runs `claude` in a throwaway repo with its own `CLAUDE_CONFIG_DIR`, every inherited `CLAUDE*`/`ANTHROPIC*` variable removed, `ANTHROPIC_BASE_URL` set to the stub and a dummy `ANTHROPIC_AUTH_TOKEN`. The user's own plugins and settings can't interfere.
- Interactive sessions run under `_shared/drive.py` (a pty). A first launch shows three dialogs (theme, security notes, folder trust); `ready()` answers them by reading the screen. No login prompt appears.

## Commands
```sh
node spikes/f-token-free-harness/u1.mjs                      # unlisted _hook: called by the hook, unseen by the model
node spikes/f-token-free-harness/u2.mjs                      # in-session /resume, the --resume control, process ids
node spikes/f-token-free-harness/crash.mjs p|interactive     # server dies on a hook call ("p once": only the first time)
node spikes/f-token-free-harness/rewake.mjs p|interactive    # an asyncRewake Stop hook's line reaches the model
node spikes/f-token-free-harness/enable.mjs                  # defaultEnabled:false with --plugin-dir and a marketplace
node spikes/f-token-free-harness/inline.mjs settings.json|settings.local.json|flag
SPIKE_CLAUDE=<path to another version> node spikes/f-token-free-harness/env.mjs
```

## Measured
| Check | Result |
|---|---|
| **U1**: a hook calls `_hook`, which `tools/list` omits | Holds. The deny blocks the edit, and `_hook` appears in 0 of 4 requests. The whole `-p` run takes 0.5 s |
| **U2**: `mcp_tool` SessionStart on in-session `/resume <id>` | Holds: `source=resume`, the resumed id, the same server process, and its context is in the next request |
| Control: launch with `--resume` | The `mcp_tool` hook doesn't run (as documented) |
| **`CLAUDE_PID` in the server's environment** | **Never set**, on all four versions. Phase 0's F17 was wrong; its own logs show the variable missing |
| The server's **parent pid** | Equals the hooks' `CLAUDE_PID`, on all four versions |
| Server dies during a hook call, interactive | Not restarted: 1 start, later hooks skipped, edits go through (F7 holds, so A11 stands) |
| Server dies during a hook call, `-p` | Restarted on the next hook call. The interrupted call is **not** retried |
| asyncRewake exit 2, interactive | Starts a turn about 110 ms after the hook exits; stderr reaches the model; UserPromptSubmit fires |
| asyncRewake exit 2, `-p` | Nothing: the run ends first |
| `defaultEnabled: false` with `--plugin-dir` | **The plugin doesn't load.** `enabledPlugins["<name>@inline"]: true` in `settings.json`, `settings.local.json` or `--settings` turns it on |
| `defaultEnabled: false` from a marketplace | Off after install (user settings get an explicit `false`); a repo's `enabledPlugins` turns it on |

**Verdict.** The harness works for both `-p` and interactive sessions, so the contract tests need no account and can run in CI, and `crewlatch doctor` can probe an unknown version by itself.

2.1.354 says `mcp_tool` hooks are retried "when their server restarts or its connection keeps dropping". A crash during a call didn't trigger it here. Handlers are idempotent regardless.
