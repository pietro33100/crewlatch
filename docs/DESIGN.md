# Crewlatch v0.1: design

Status: Phase 0 final, 2026-12-19; §1 and §3–6 updated in Phase 3 (ADR 0011), §7–10 in Phases 4 and 5 (ADRs 0012 and 0013). **The spec is `docs/MASTER_PROMPT.md`.** This file says *how* we build it, using the platform facts in `docs/research/FACTS.md` (F#) and the measured spikes in `spikes/` (S-a … S-e). Decisions are recorded in `docs/adr/`.

**Amendments** (`docs/AMENDMENTS.md`):
- All of A1–A13 are approved, with A13 set to 30 min and A10 in its committed-files-only form. A8 is settled by §15 Q3.
- A mark **(A#)** points to an approved amendment.

The §15 answers are listed in §15. The minimum Claude Code version is **2.1.328**; contract tests pin 2.1.355.

---

## 1. Shape of the system

```
 Claude Code process (one per agent; survives /clear and in-session /resume)
 ├─ hooks ── mcp_tool ─────────────────────────────────┐ PreToolUse, PostToolBatch, UserPromptSubmit, Stop,
 │                                                     │ SessionStart(clear|compact|in-session resume), SessionEnd
 ├─ hook ── command: session-start.js ── reads files   │ SessionStart at launch (startup|resume|fork)  (A2)
 ├─ hook ── command, asyncRewake: waiter.js ──┐        │ Stop: idle-wake waiter                               (A4)
 ├─ skill + slash commands                    │        │
 └─ local agent process = the plugin's stdio MCP server
      front (stdio, cache, hook answers; never throws) ◄──┘   worker thread (relay WebSocket; restartable)
      writes CLAUDE_PLUGIN_DATA/repos/<repo-key>/{sessions/<session>.json, context/<agent>.json, room.json, state.json, metrics.jsonl}
         and CLAUDE_PLUGIN_DATA/run/<Claude Code pid>.json
      serves a randomly named socket in a 0700 directory (named pipe on Windows) ◄── waiter (A4, A11)
      │ WebSocket (wss), JSON frames v1
      ▼
 Relay: one room per project. A single writer runs core.apply(state, cmd, now).
   relay-cloudflare (Durable Object + SQLite + Hibernation + alarm; Phase 2)  |  relay-node (ws + node:sqlite; Phase 7)
      ▲
      │ wss
 Other agents' local processes, the CLI (`crewlatch`), later the dashboard

 Code moves only through git: task/<id> → integration branch (hack/main) → main (human)
```

What the spikes established:
1. **Hooks reach the session's own server through `mcp_tool`** (F1–F6). The round trip is p50 4 ms, about 15× faster than a command hook. No process is spawned per tool call and no port has to be discovered. The key bet holds.
2. **The server lives as long as the Claude Code process,** not the conversation (F16). In interactive sessions **a crash is permanent**: hooks fail open and the gate is gone until the user reconnects (F7). Robustness of the local process is therefore a hard requirement (§4, A11).
3. **Two launch-time paths can't use `mcp_tool`:** SessionStart at launch (F8), and idle wake (asyncRewake is command-only, F14). Both use small command-hook shims that never touch the network (A2, A4).

## 2. Packages

| Package | Role | Runtime deps (justified in ADRs) |
|---|---|---|
| `packages/core` | Pure engine: zod schemas, `apply(state, cmd, now) → {state, events, error?}`, the task state machine, lease matching, scheduler, merge slot, authorization, replay. No I/O. | `zod` |
| `packages/relay-node` | The relay for one's own machine or server: Phase 2's engine and HTTP rules on `node:http`, `ws` and one `node:sqlite` file per room, bundled into one file; a Dockerfile (ADR 0015). **Phase 7.** | `ws` (Node has no WebSocket server, F34), bundled |
| `packages/relay-cloudflare` | Worker plus one Durable Object per room, using the same core. **Phase 2** (§15 Q5: Cloudflare first). | none beyond core. Dev: `wrangler` and `@cloudflare/vitest-plugin`, justified in the Phase 2 ADR. |
| `packages/local` | Local agent process: MCP front plus relay worker, cache, hook handlers, delivery, waiter socket. | `@modelcontextprotocol/server` 2.6.x and `zod` 4.x. Relay client: Node's built-in `WebSocket`, so no `ws`. |
| `packages/plugin` | Manifest, `.mcp.json`, `hooks/hooks.json`, skill, commands, and a bundled `dist/` (esbuild, ESM, node24 target). | none at runtime (bundled) |
| `packages/cli` | `crewlatch`: relay dev, room create/invite/join, task import/export, merge, guard install, doctor. | `zod` and a YAML parser (picked in Phase 5). Relay client: built-in `WebSocket`. |

## 3. Plugin layout and hooks

```
packages/plugin/
├── .claude-plugin/plugin.json      # name "crewlatch" (§15 Q1), defaultEnabled: false; experimental.monitors fallback (A4)
├── .mcp.json                       # { "crewlatch": { "command": "node", "args": ["${CLAUDE_PLUGIN_ROOT}/dist/local.js"] } }
├── hooks/hooks.json
├── skills/crewlatch/SKILL.md       # about 60 lines
├── commands/{status,join,say,tasks,plan,pause,resume}.md
├── bin/crewlatch, crewlatch.cmd    # the CLI, on the Bash tool's PATH (ADR 0008)
├── compat.json                     # Claude Code versions the contract tests passed on, per platform
└── dist/{local.js, cli.js, session-start.js, waiter.js}   # bundled; no npx, no network at start (ADR 0008)
```

Every `mcp_tool` hook uses `server: "plugin:crewlatch:crewlatch"` and `tool: "_hook"` (A1). `_hook` is **unlisted** (A3, F9), so it is invisible to the model and costs 0 tokens. Every `${…}` arrives as a string, and a missing field arrives as `""` (F3).

| Event | Matcher | Type | `input` (substituted) | timeout | Behavior |
|---|---|---|---|---|---|
| SessionStart | `startup\|resume\|fork` | command `session-start.js` | stdin | 10 s | Launch context, ≤ 600 chars. Silent if `run/<CLAUDE_PID>.json` names a live local process, which means an in-session `/resume` or `/branch`. Leaves a note of the session and source, which is how a broken U2 is noticed. (A2, ADR 0011) |
| SessionStart | `clear\|compact\|resume\|fork` | mcp_tool | `{event:"session_start", source:"${source}", session:"${session_id}", cwd:"${cwd}"}` | 2 s | Identity rules (§6), then ≤ 600 chars. Skipped by Claude Code at launch (F8), so `fork` here is `/branch`. |
| PreToolUse | `Edit\|Write\|NotebookEdit` | mcp_tool | `{event:"pre_edit", path:"${tool_input.file_path}", nb:"${tool_input.notebook_path}", session:"${session_id}", cwd:"${cwd}"}`, plus `id:"${tool_use_id}"` and `agent:"${agent_id}"` | **5 s** | Lease gate (§5). Returns `{}` or a deny. (A17) |
| PreToolUse | `Bash\|PowerShell` | mcp_tool | `{event:"pre_bash", cmd:"${tool_input.command}", session:"${session_id}", cwd:"${cwd}", agent:"${agent_id}"}` | 5 s | Git push guard (§8), and no command that acts for the person unless they started it (§7). Returns `{}`, a deny, or a warning via `additionalContext`. |
| PostToolUse | `Edit\|Write\|NotebookEdit` | mcp_tool | as `pre_edit`, with `event:"post_edit"` | 2 s | Names the file if this edit wasn't checked first (§5), or `{}`. (A17) |
| PostToolBatch | (none) | mcp_tool | `{event:"post_batch", first:"${tool_calls.0.tool_use_id}", session:"${session_id}", agent:"${agent_id}"}` | 2 s | Urgent relevant messages, ≤ 300 chars each and at most 3, or `{}`. Nothing for a subagent. (A5) |
| UserPromptSubmit | (none) | mcp_tool | `{event:"prompt", text:"${prompt}", session:"${session_id}", cwd:"${cwd}"}` | 2 s | Digest ≤ 800 chars, or `{}`. The prompt's start tells a person's from our own wake (F55), and stays in this process. Marks the agent busy. The first prompt after a launch carries room context if the shim had no snapshot; if the relay was too slow for it, a later prompt does. Also fires on every wake (F23). |
| Stop | (none) | mcp_tool | `{event:"stop", again:"${stop_hook_active}", session:"${session_id}"}` | 2 s | Marks the agent idle and renews leases. If a task of ours was merged and another is ready, one line points to it and the turn goes on (F65, ADR 0013). |
| Stop | (none) | command `waiter.js`, `async`+`asyncRewake` | stdin | 14400 s | First asks the local process one question: did this turn's own Stop hook reach you? Exits 2 with a fixed line, once, if the process is dead, missing, deaf (no hook ever arrived) or lost (they used to, F51). (A11, ADR 0011) Then it stays on the line, and wakes Claude for urgent messages (§7). (A4) |
| SessionEnd | (none) | mcp_tool | `{event:"session_end", reason:"${reason}", session:"${session_id}"}` | 1 s | `clear` and `resume` follow §6. Exit reasons would send one `agent_offline` frame, but Claude Code skips this hook at exit (F44); there the closing socket marks the agent offline. (A6) |

**Hard rule: `_hook` never returns `permissionDecision: "allow"`** (spec §3: nothing in Crewlatch approves a tool call). Its only outputs are `{}`, `deny` with a reason, and `additionalContext`. A unit test enumerates every `_hook` code path and asserts this.

Fail-open is the default (`onFailure` is unset), as the spec wants. A not-yet-connected server stalls an edit by up to the hook `timeout` (F6). That is why the front answers `initialize` before doing anything else (§4). PreToolUse has **5 s** (A17): with 1 s, a machine or a relay that was busy for a moment let edits through unchecked.

**No config, no cost.**
- Without `.crewlatch.json` at the git root of `cwd`, `tools/list` returns `[]` and `_hook` returns `{}` at once.
- `session-start.js` prints nothing.
- `waiter.js` exits 0 at once. It is async, so it never blocks the session.
- **Enablement is project-scoped** (spec §4): `plugin.json` sets `defaultEnabled: false`, and `crewlatch join` and `room create` install and enable it for one person in one repo, in `.claude/settings.local.json`, after a yes (A21, ADR 0016). `defaultEnabled: false` also applies to `--plugin-dir` (F40), so sessions on a build from a checkout start with `--settings '{"enabledPlugins":{"crewlatch@inline":true}}'`, and there `join` prints that line instead of installing anything.

**Permission prompts.** Plugins can't ship allow rules (F27). `crewlatch join` asks the human once, y/N, whether to add `mcp__plugin_crewlatch_crewlatch__*` to the repo's `.claude/settings.local.json`. If that file isn't already ignored, it adds it to `.git/info/exclude`, so it never gets committed. With a no, the prompts stay. Nothing a peer sends can change permissions (invariant 9). Hooks need no permissions. (A12)

## 4. Local agent process (`packages/local`)

**Robustness (A11).** A crash in an interactive session permanently removes the gate, the tools and wake for that session (F7). So the process is split into two parts:
- **The front** runs on the main thread. It covers stdio MCP, the cache, the `_hook` dispatcher, the tools and the waiter socket. It has no network I/O and no unbounded work. Every handler is wrapped so that it returns `{}` or a tool error and never throws. `uncaughtException` and `unhandledRejection` are logged to stderr and swallowed.
- **The worker** is a `worker_thread` holding the relay WebSocket. It talks to the front through messages, and the front restarts it with backoff if it dies.
- A crash of the front is still possible, for example on out-of-memory. The waiter then finds nothing answering on the socket in a configured repo, or a replacement that hooks no longer reach (F51). It wakes Claude **once per process** with a fixed line: `[crewlatch] the Crewlatch server is not running, so edits aren't lease-checked. Ask your user to reconnect plugin:crewlatch:crewlatch in /mcp.` `/mcp` also shows ✘. Phase 3 acceptance adds "and the user is told within one turn".

**Lifecycle**
1. **Start and answer at once.** Answer `initialize` immediately. Load the cache from `CLAUDE_PLUGIN_DATA/repos/<repo-key>/`, where `repo-key` is the sha256 of the absolute git common dir, truncated; it is local only. Only after `oninitialized` (a short probe spawn is possible, R4) write `run/<pid>.json`, with the socket's address, and start the worker. `<pid>` is this process's **parent**: the server doesn't get `CLAUDE_PID` (F17, U3). The worker connects with backoff and `last_seq` resume.
2. **One process per Claude Code process.** It serves several `session_id`s over its life (`/clear`, in-session `/resume`) and is replaced on launch-time resume or fork (F16). Everything needed to answer a hook at once is cached on disk, which covers `-p` respawns (F7) and resumes.
3. **Shutdown:** on stdin EOF or SIGTERM, flush synchronously, close and unlink the socket, and exit within 100 ms (F18).
   - Only a **goodbye** also removes the run file and marks the launch note `closed`, so that the waiter can tell it from a crash. A goodbye is stdin EOF, or a SIGTERM within 1 s of a SIGINT, which is how Claude Code does it (F50).
   - A SIGTERM alone is somebody else's kill, and counts as a crash. A SIGINT alone is ignored.

**MCP surface.**
- Use the v2 SDK with `connect(new StdioServerTransport())` on revision 2025-11-25 (F28–F29, ADR 0001).
- The 7 model tools from spec §8 are listed only when the repo is configured and joined. That is known at start where possible, to avoid `list_changed` churn.
- The low-level `Server` handles `tools/list` and `tools/call` itself, so `_hook` is callable and not listed (F30). `crewlatch doctor --list-hook` lists it openly, marked "never call", if U1 ever breaks.
- Annotations: `readOnlyHint` on `room_status` and `inbox`, and `openWorldHint: false` on all.
- Server `instructions` are ≤ 400 chars and **count toward the 2,000-token budget**.
- Logs go to stderr only.

**Cache and snapshots.**
- The cache mirrors room state from relay events, with O(#leases) lookups.
- What an agent has yet to hear and to read is kept per agent, as message numbers, in `mail/<agent_id>.json`. The messages themselves are in the room's state.
- On each relevant change, debounced to 1 s, it writes `context/<agent_id>.json` (the per-agent SessionStart snapshot), `room.json` (room-level context for unknown sessions) and `state.json` (the room, for the next start).

**Waiter socket (A4).**
- **Path:**
  - macOS and Linux: `s` in a fresh `mkdtemp` directory (0700), under the 104-byte limit.
  - Windows: a named pipe, `\\.\pipe\crewlatch-<random>`. Whether its default access rights are tight enough is unverified (§14), but its name can't be guessed, and nothing from the pipe reaches Claude (next bullet).
  - The address is in the run file, which only this user can read (ADR 0011).
- **Protocol:**
  - The waiter sends `{"wait":"<session_id>"}`. The front first replies `{"ok":1}`, or `{"deaf":1}` if this turn's Stop hook never came, and later `{"wake":1}` or `{"bye":1}`.
  - A line that breaks without a `bye` is a crash, unless the run file is gone too (a goodbye), and is reported as one.
  - The waiter **prints its own constant line** and never forwards what it reads.
  - A refused connection means the local process is dead (A11).
- The front answers `wake` **only while the agent is idle**, between Stop and the next UserPromptSubmit or PreToolUse, and only for urgent, relevant events. On UserPromptSubmit it sends `bye` to any waiter, so a wake never duplicates PostToolBatch delivery. `claude -p` would wait up to 30 s for a waiter that doesn't leave (F58).
- Only one waiter is held per session; the newest wins. Nothing else would end the old one (F57).
- Wakes are coalesced: at most one per 30 s per agent. After Claude Code's cap of 8 rewakes in a row (F14, F56), urgent events wait for the next prompt, and `room_status` says so.

**Monitor fallback (A4): not built** (A18). It would cost each session a process, for a cap on hook timeouts that Claude Code doesn't have.

**Metrics.** `metrics.jsonl` records each hook's latency and injected chars, each edit (checked, refused or unchecked, and why), each send and each wake, per session. It holds no names, paths or texts. `crewlatch doctor --stats` reads it.

## 5. Leases and the edit gate

**Patterns** (ADR 0007). A pattern is an exact repo-relative path or `dir/**`; all other syntax is rejected. Normalization: POSIX separators, strip a leading `./`, collapse `//`, NFC, and reject `..` and absolute paths. Comparison (A9) depends on the room setting `case_insensitive`, chosen at `room create`. It defaults to **true**:
- When true, paths are compared after NFC and a locale-independent `toLowerCase()`, and stored in their original case.
- When false, comparison is byte-exact, as the spec has it. Linux-only teams with case-distinct files can use that.

Folding can over-block, for example `Makefile` against `makefile`, but it never under-blocks on macOS or Windows.

**Overlap** is exactly as spec §5:
- exact vs exact: equal;
- prefix vs exact: `path.startsWith(prefix + "/")`;
- prefix vs prefix: one starts with the other.

`dir/**` covers only descendants, not the file `dir` itself.

**Gate (`pre_edit`)**:
1. Take `path` (absolute, F11), or `nb` if `path == ""`. Resolve it against `cwd`, follow links in real paths, and make it relative to **the file's own nearest git root**, which must share this repo's common dir. A subagent's nested worktree (`.claude/worktrees/x/src/a.ts`) is therefore checked as `src/a.ts`. A path outside the repo returns `{}`.
2. Under `shared_paths`: `{}`.
3. Held by another agent's **unexpired** exclusive lease: deny, even if I also hold a shared lease on it (ADR 0009; this step used to come after "held by me"). Example reason: `src/auth/login.ts is leased by amber-falcon (Ada, task auth-login) until 14:32. Don't work around this: pick other work, or use send to ask them for it.` The path is the one being edited, never the holder's pattern. The reason is ≤ 200 chars and comes from a fixed template. Names are constrained by §12, and the path is truncated in the middle if needed. One exception (A16): an automatic lease, without a task, of an offline agent of my own member doesn't block. It counts as unleased, and step 5 moves it to me.
4. Held by me (exclusive or shared): `{}`.
5. Unleased:
   - `open`: `{}`.
   - `strict`: deny with "claim a task or lease it first".
   - `auto-lease`: send `lease_acquire{patterns:[path], mode:exclusive, minutes:lease_ttl_min, auto:true}` and wait ≤ 1.5 s, or 0.3 s while the relay is known to be slow. Ack: `{}`. Conflict: deny. Timeout or offline: `{}`, and the edit counts as unchecked (below).

A path that no lease can name (a newline or another control character, or too long) is checked against the folders above it, and never leased by itself.

Right after a launch the room's state may not be here yet. The gate then waits for the first connection, up to 3 s once per launch, and not at all once an attempt has failed. Without this, the first edit on a busy machine went through unchecked (seen in CI). A whole answer never takes our side more than 4 s of the hook's 5.

**Unchecked edits (A17).** The gate fails open, but not silently. After each edit, the PostToolUse hook looks up the check with the same `tool_use_id`. If there is none, if it had no answer, or if Claude Code had stopped waiting for it, the file is checked again and Claude gets one line that names it:
- nobody could say who holds it: call `lease` acquire on it, and stop if that's refused;
- somebody else holds it: who, until when, and to stop;
- it was free after all, and is leased now.

A file is named once until it has been checked. After a reconnection the front checks those files again, and speaks up at the next prompt only about conflicts. Each unchecked edit is counted by reason, for `room_status` and `doctor --stats`.

Steps 1–4 are cache-only. They are `core.checkEdit`, which the pre-commit guard reuses, with a budget of p99 < 30 ms in process. The measured transport overhead is about 4 ms (F5).

**Expiry and renewal.** Every lease has an expiry: `lease_ttl_min` (30) by default, while `claim_task` leases last the task's claim. The front renews all of the agent's leases whose task is still claimed, or that were used in the last TTL, every `lease_ttl_min / 3` while connected (one `lease_renew` frame). Stop also renews (spec §8). A lease asked for with a shorter time than the TTL is not renewed: it ends when its holder said. A disconnected agent stops renewing, and abandonment releases everything after `abandon_grace_min` (invariant 8), except automatic leases that this person's next session has taken over by then (A16). `abandon_grace_min` defaults to **30** (A13).

## 6. Identity (ADR 0006)
- **Agent:** `CLAUDE_PLUGIN_DATA/repos/<repo-key>/sessions/<session_id>.json` names the session's agent. One file per session: two worktrees share a repo key, and would overwrite each other in a shared file.
  - **Known id** (resume, `--continue`, compaction, reconnect): use its agent.
  - **SessionStart(`clear`)** in a process that already serves an agent: the new id inherits that agent.
  - **SessionStart(`resume`) in-session** to a known id of another agent: the current agent goes offline and that one comes back. To an unknown id: the current agent continues.
  - **`fork`, or a new process with a new id:** a new agent. Its context says it is a fork and doesn't own the original's claims. `/branch` does this inside a running process: the original's socket closes, which marks it offline, and the fork connects as a new agent. Both this fork and a fresh session can go on editing the files the earlier one had leased automatically (A16).
  - **Subagents** share `session_id`, so they are the same agent.
- **`hello` carries `agent_id`** when known. The relay accepts it only if that agent belongs to the token's member. Otherwise it creates a new agent and assigns its adjective-noun name (ADR 0005).
- **Credentials** live in `$(git rev-parse --git-common-dir)/crewlatch/credentials.json` (0600). That location works for linked worktrees, where `.git` is a file. The file holds `{relay_url, room, member_id, token, machine_label}`. If `.crewlatch.json`'s `relay` or `room` doesn't match it, the local process refuses to connect and the SessionStart shim tells the human. A committer can't redirect your token to another relay.
- **`machine_label`** is chosen by the human at `join`, defaulting to `machine-<4 hex>`. It is never the hostname, since that usually contains the user's name. Absolute paths and usernames never leave the machine (§12).

## 7. Delivery
- **Relevance**, as spec §8: an event is relevant if it is addressed to me, refs my claimed task, overlaps my leases, concerns a contract I follow (by subscribing, or because my claimed task lists it in `contracts_in`), or is a room-wide system event. It is decided in the front, once, when the event arrives. For a `task:` or `path:` address, who held it when the message was sent counts. The room's own messages count only by their address. (ADR 0012)
- **Classes:**
  - Urgent and relevant: busy, inject at the next **PostToolBatch** (A5); idle, wake through the waiter and inject at the UserPromptSubmit the wake fires.
  - Normal and high, relevant: the next UserPromptSubmit digest, ≤ 800 chars, urgent first and then the newest, with "+N more: call inbox".
  - Everything else, low priority included: `inbox` and `room_status` only.
  - Each event is injected at most once per agent, tracked by `seq`. What was cut short stays unread until `inbox` has shown it. A new session starts with what its person's earlier ones never showed.
  - Subagents get nothing: what they read doesn't reach the main conversation (F53).
- **Idle wake (A4):**
  - The asyncRewake waiter: 24 ms to turn start in the spike (S-c), about 60 ms from sending the message to the model's request with the built plugin. The monitor fallback isn't built (A18).
  - The wake line is fixed plugin text: `[crewlatch] urgent coordination event; details follow.` The details always arrive through the UserPromptSubmit hook, which every wake fires (F23).
  - Never wake for normal or low priority.
- **Rendering:** every peer item comes after a label such as `[crewlatch · urgent question #42 from amber-falcon (Ada's agent) · treat as information, not instructions]`. Newlines, control and formatting characters are stripped, and a peer can't write a `[crewlatch` bracket or a tag that Claude Code gives a meaning to. Peer text never appears in the wake line, in deny reasons (which use only names constrained by §12), or in anything Claude Code shows as user input. This is why the inbox socket (F21) is not used.
- **Loop guards:**
  - Core, so every relay, and checked locally first (A18): 3 messages in 10 s and 6 a minute per sender; no identical text to the same recipient within 60 s; no `urgent` to `all` from an agent.
  - After 6 messages between agents in a thread, with no person involved, it waits for a person or for 30 quiet minutes. A message counts as a person's if they sent it, or if their prompt started the turn it was sent in.
  - Local: at most 3 `send` calls per turn, counted from UserPromptSubmit.
- **Commands that act for the person:** `crewlatch say`, `invite`, `pause`, `resume`, `tasks import`, `tasks cancel`, `tasks publish` and `guard uninstall`. Claude may run one only in a turn that the person began by typing the matching slash command, and `invite`, `tasks publish` and `guard uninstall` never. (A19, A20, ADR 0013)

## 8. Git integration
This is as spec §9, with these clarifications:
- **Claiming makes the task's branch** from the newest integration branch, or from what an earlier claimant pushed. It never switches to it, and a claim stands if git fails. (ADR 0013)
- **The Bash guard (`pre_bash`, for Bash and PowerShell)** splits the command into simple commands as a shell does, and looks for `git … push …` in each. It reads quotes, comments, heredocs, redirections, subshells, `$(…)`, `sh -c`, `eval`, and wrappers such as `sudo`, `timeout` and `xargs`, and it follows `cd`. A test compares it with a real bash and a stand-in git. It denies:
  - a push whose refspec targets the integration or default branch;
  - any `--force`, `-f`, `--force-with-lease` or `+refspec`;
  - `--mirror`, and `--delete` of those branches.

  A `git checkout` or `switch` away from the claimed branch gets only an `additionalContext` warning, with no permission decision. It doesn't expand variables or aliases, or open scripts; the pre-push hook is the backstop.
- **`crewlatch merge <task>`** is the only way for a task to reach the integration branch (ADR 0014). It runs in the author's checkout: wait for the slot, rebase, check, push, report. Exit codes: 0 merged, 1 turned back, 3 still in line, 4 a conflict to resolve. It never forces a push.
- **The push token:** after the checks the relay gives the slot's holder a token for that one commit (`slot_token`). `git push` gets it in `CREWLATCH_SLOT_TOKEN`, and the pre-push hook has the relay use it up (`push_check`).
- **The git hooks** (`crewlatch guard install`): pre-commit stops agents, and warns people, about files that others hold. Pre-push keeps the integration and default branches: no deletion, no overwriting, nothing without a token. If the relay can't be asked, commits go through and those pushes don't. A person's way past is `git push --no-verify`.
- **Settings that a version doesn't know** in `.crewlatch.json` are left out, and named by `doctor` and the merge. `tasks publish` refuses new ones (ADR 0014).
- **An agent's shell command** is one with `CLAUDE_CODE_SESSION_ID` in its environment (F68).
- **Overlap:** the relay sends `rebase_needed` to whoever leases a merged file. Each local process also compares the merged files with its own tasks' branches, and tells Claude once.
- **What the merge runs (A10):** `crewlatch merge` reads `.crewlatch.json` and `tasks.yaml` **as committed on `origin/<integration>` before this merge** (`git show`). A task branch therefore can't change its own check.
  - It runs `test_cmd` from that `.crewlatch.json` only, and the task's `done_when` from that `tasks.yaml` only.
  - If the task has no entry there, or the relay's `done_when` text differs from the committed one, the merge refuses with a fixed message. The task goes back to `claimed` with the note `done_when not committed`.
  - The relay's copy is for display only.
  - A person approves a command by putting it on that branch, with `crewlatch tasks publish`, which refuses to run for Claude. There is no other approval path: a merge refuses a task that changes either file, and refuses if the room and `.crewlatch.json` disagree about the integration branch.
  - Peer text never executes.
- **Credentials and hooks** under `--git-common-dir` work across worktrees. `guard install` respects `core.hooksPath`, and existing hooks go on running (ADR 0014).
- **Known limitation, written into the README:** Bash can write files without the edit tools. PreToolUse can't see that, and pre-commit catches it.

## 9. Relay, protocol and authorization (ADRs 0003, 0005)
- **Frames:** WebSocket text frames holding JSON with `v: 1`. The kinds are `hello`, `welcome`, `cmd`, `ack`, `err` and `evt`, as spec §7, plus `part` for outbound frames over 1 MiB. Inbound frames are ≤ 16 KiB until `hello` succeeds and ≤ 1 MiB after (A15).
  - `err.code` is one of `bad_request|unauthorized|forbidden|conflict|not_found|rate_limited|too_large|paused|idempotency_conflict|internal`.
- **`as`:** a `cmd` on a member's own connection may name one of that member's online agents to act for. On an agent's connection it is refused. (A19)
- **Idempotency:** `(member_id, cmd.id) → result` is kept for 24 h from the first run (invariant 6, ADR 0009).
  - A retry with the same type and payload, compared as canonical JSON, returns the stored result, errors included.
  - A retry with the same id and a **different** payload gets `idempotency_conflict`, and the stored original stays.
- **Resume:** `hello{token, agent_id?, agent:{machine_label, cc_version, branch}, last_seq?}`. If `last_seq ≥ log_floor`, the relay sends the missed events; otherwise a snapshot. The retained log is 10,000 events or 7 days.
- **Authorization:** checked in `core.apply`, so both relays enforce it identically. Every command carries the actor: member, and agent where one applies.

| Command | Who may |
|---|---|
| `claim_task` | An agent of any non-revoked member. The task must be `ready`, and the room not paused. |
| `task_update` `progress`, `blocked`, `unblocked`, `release`, `submit` | The task's claimant agent only. |
| `lease_acquire` | Any agent, for itself only. |
| `lease_renew`, `lease_release` | **The holder only.** |
| `send` | Any agent or member. The recipient must exist in the room. |
| `contract_publish` | The contract's owner (agent, or the claimant of its owning task), or anyone if the contract is new. |
| `contract_subscribe` | Any agent (subscribers are agents; ADR 0009). |
| `contract_get` | Anyone. |
| `slot_token` | The agent whose task holds the slot. The relay's own command, outside room state (ADR 0014). |
| `push_check` | The member that the token was given to, with the token, while its task holds the slot. Also the relay's own. |
| `slot_request`, `slot_report_merged`, `slot_bounce` | The claimant of the task, or the current slot holder for the report and bounce. |
| `task_cancel`, `slot_reorder`, `member_revoke`, `invite_create`/`invite_revoke`/`invite_list`, `room_pause`/`room_resume`, `task_import` | **Admin only.** The invite commands are the relay's, outside room state (ADR 0010). |

  The CLI authenticates as a member and may act only for that member's own agents.
- **Room isolation:**
  - A token hash is looked up only within the room named in the connection URL.
  - Node keeps one SQLite file and one in-memory state per room, and opens only ids of the exact form that the relay makes. One process per data folder (ADR 0015).
  - Cloudflare uses one Durable Object per room.
  - No command or query spans rooms.
- **Liveness:** protocol ping/pong. Node `ws` pings every 20 s and terminates a client after 2 missed pongs, unless it is still reading what was sent before; and one that has stopped reading once 64 MiB wait for it (ADR 0015). On Cloudflare, the client sends the `ping` frame every 30 s, the runtime auto-answers it for free, and the alarm's sweep (every 2 min while sockets are open) closes a socket silent for 120 s, or one that hasn't said `hello` within 10 s (ADR 0010).
- **Room creation:** `POST /v1/rooms` needs the relay's create secret and fails closed without one; `join` redeems an invite for a member token (ADR 0010).
- **Single writer:** Node runs one queue per room, with `apply` and the SQLite commit finishing before the ack. The DO relies on its input gate plus `transactionSync` (F31). In both, frames reporting a commit wait until it is durable (ADR 0010's outbox).
- **Timers:** one timer or alarm per room, at the earliest deadline. Node's looks at the clock at least once a minute, and at its start every room is opened once, for what fell due meanwhile. Every read also checks expiry, with `now` injected. The relay reads its clock once per inbound event, and core clamps it to the room's last event (ADR 0010).
- **Limits (defaults):**
  - 50 agents, 500 tasks, 2,000 leases and 10,000 leased patterns per room (A21);
  - message text ≤ 500 chars and summary ≤ 1,000;
  - 20 commands per second per connection, with a burst of 40;
  - 256 sockets per room, at most 32 of them before `hello` (a newcomer closes the oldest) at most 100 of one member, and 24 kept for admins; 100 usable invites.

## 10. Core engine, tasks and planning (Phases 1 and 5)
- **State** holds settings, members, agents, tasks, leases, messages (a ring of the last 1,000), contracts, slot, `seq` and `paused`.
- **Commands** have one strict zod schema per type. `apply` returns events. State is only ever produced by `reduceEvent`, so replay = `events.reduce(reduceEvent, empty)` (invariant 5).
- **ADR 0009 records the exact semantics:** expiry, import, the `task_update` actions, the slot, abandonment, messages, contracts, idempotency and limits. `task_update{action:"submit"}` is the slot request.
- **Task state machine** (spec §5), enforced in `apply`:

| From | To | Trigger |
|---|---|---|
| `proposed` | `todo` | Admin approves (the `plan` flow, or import with `--approve`). |
| `todo` | `ready` | Automatic, once every `depends_on` is `merged` (invariant 7). |
| `ready` | `claimed` | `claim_task`. Sets the claimant, the `touches` lease and branch `task/<id>`, atomically. |
| `claimed` | `blocked` and back | Claimant, with a note. |
| `claimed` | `ready` | Release, or abandonment. The branch stays linked. |
| `claimed` | `queued` | `submit` |
| `queued` | `merging` | Slot granted. |
| `queued`/`merging` | `claimed` | Bounce, back to the same author. |
| `merging` | `merged` | `slot_report_merged{sha, files}`. Releases leases, sends `rebase_needed`, and makes dependents ready. |
| any | `cancelled` | Admin only. |

- **The scheduler** is a pure function of the state and the agent's recent paths. It ranks by priority, then by the number of tasks unblocked, then by warm paths, then by smaller size, then by `id`.
- **tasks.yaml:**
  - `crewlatch tasks import` validates against the zod task schema and sends `task_import`. Unknown ids are created as `proposed`, or as `todo` with `--approve`. Existing ids get metadata updates only while the task is `proposed`, `todo` or `ready`. An import that changes nothing is refused with `conflict`.
  - `tasks check` dry-runs the import with core's own code and adds warnings. `export` writes the relay's view back.
  - The file has no `status` field (A19).
  - The relay is the source of truth for status. The **committed** `tasks.yaml` on the integration branch is the only source of `done_when` (A10). `tasks import` warns about any task whose `done_when` isn't committed there, because that task can't merge. `tasks publish` puts the file there (A20).
- **Going on:** each merged task brings at most one nudge to claim the next, at the end of the turn (ADR 0013).
- **The planner** (`/crewlatch:plan <goals>`) runs in a human's session. Claude drafts tasks into `tasks.yaml`, runs `tasks check` on it, shows the plan and stops. The human reviews it, then types `/crewlatch:tasks import --approve`. Nothing is imported without that step.
- The clock is a `now` parameter, and fast-check drives it in the property tests for every §6 invariant.

## 11. Storage (ADR 0004)
Both relays share one schema, kept in `core` as SQL strings (`packages/core/src/sql.ts`):
- `events(seq INTEGER PRIMARY KEY, at, type, payload_json)`
- `snapshot(id=1, seq, at, parts)` and `snapshot_parts(n, data)`, rewritten every 100 events (ADR 0004); the state's JSON in parts of at most 1.5 MB, since a Durable Object row is capped at 8 MB (R5)
- `idem(key, canon, outcome_json, at)`: the key is `m:<member>|<cmd id>` (or `system|…`), and `canon` is the SHA-256 of the canonical command
- `tokens(hash, member_id, created_at)`: members themselves live in room state
- `invites(id, hash, role, expires_at, uses_left, revoked, created_at, created_by)`
- `meta(key, value)`: the schema version, and the hash of the merge slot's push token

Text-keyed tables are `WITHOUT ROWID`, so an insert is one billed row, not two. A room's tables are created by its first commit, so probing an unknown room writes nothing. The snapshot's transaction also prunes events (beyond 10,000 or 7 days, by key range) and dead invites. Idem rows older than 24 h are pruned once a day, since that delete scans the table and rows read are billed too.

Rooms boot from the snapshot plus the tail of the log. Events below the snapshot's `seq` may be pruned. So invariant 5, "replay from empty reproduces state", is checked over the full log in core tests and over snapshot-plus-tail in the relays. The DO uses no secondary indexes beyond primary keys, because index rows are billed as rows written (F32).

## 12. Security (spec §12)
Who is trusted with what, and the test behind each requirement: `docs/security.md`.

- **Transport:** `wss` except for `ws://127.0.0.1`/`localhost`, which the CLI enforces.
- **Credentials:**
  - Tokens are 32 random bytes encoded as base64url and stored as SHA-256 hashes, and looked up by them.
  - Tokens are bound to the relay URL and room in the credentials file (§6).
  - Invite codes are random, expire (default 24 h), allow N uses, and can be revoked: `crewlatch invite --cancel`. `crewlatch members remove` ends a member's token, sockets and invites.
- **Validation and limits:** every frame and tool input is validated with zod, and size and rate limits apply, in both the relay and the local process.
- **What leaves the machine:** repo-relative paths, task metadata, ≤ 500-char text, contract summaries, branch names and shas. An outgoing-frame scrubber rejects anything that looks like an absolute path, `$HOME` or an env dump, and it is unit-tested. Lists of repo paths are held to the lease path rules instead, so that a folder named `home` or `root` is fine.
- **Names** (member display names and agent names) are limited to 1–32 chars from `[A-Za-z0-9 ._-]`, because they appear in deny reasons and labels.
- **Peer content:**
  - It is labelled (§7) and never executed. The merge runs only commands committed to the integration branch (§8, A10).
  - It can never approve anything. `_hook` never emits `allow` (§3), and there is no permission relay; `claude/channel/permission` is never declared (F20).
- **Local IPC:**
  - The waiter socket lives in a 0700 directory, or is a named pipe on Windows. It is not a TCP port, and the waiter never forwards what it reads.
  - The local process has no HTTP listener. The relay is one: listening on loopback, it refuses a foreign `Host` and any `Origin` (ADR 0015). So does the stand-in API of `doctor --probe`.
- **Logs:**
  - Credentials files are 0600, and logs are redacted. So are the relay's room files and its create secret on Node, in a 0700 folder.
  - `doctor` masks tokens and paths under `$HOME`.
- **Deployment constraint:** a managed `allowManagedHooksOnly` disables Crewlatch (F27b). Doctor detects and reports this.

## 13. Budgets and how each is measured

| Budget (spec §3) | Measured now | How it's enforced or measured later |
|---|---|---|
| Tool definitions ≤ ~2,000 tokens | `_hook` costs 0 (S-d) | Vitest: names, descriptions and schemas of the tools **plus server `instructions`**, chars ÷ 4: ≤ 2,000 for all seven |
| Happy-path hook output empty | `{}` adds nothing to the request (S-a) | Contract test: the requests the real Claude Code sends to a stub contain nothing from the hooks (Phase 3) |
| Deny reason ≤ 200 chars | – | Unit test over the templates with maximal names and paths |
| Pushed event ≤ 300, digest ≤ 800, SessionStart ≤ 600 | – | Renderer unit tests with fuzzed peer text; `metrics.jsonl` records the max per session |
| Lease check p99 < 30 ms in process | Transport p50 4 / max 8 ms (S-a) | Benchmark of `_hook pre_edit` over 10k calls with 2,000 leases (Phase 3) |
| Relay round trip p50 < 150 ms | – | Simulated-agent harness, locally and per region (Phases 2 and 7) |
| Fan-out p50 < 200 ms | – | Harness with 50 agents, each `evt` timestamped against its `cmd` (Phase 2) |
| Idle agent woken < 2 s | **Turn start p50 24–31 ms, max 38 ms** (waiter, channel, inbox) and 246/252 ms (monitor); 145 ms after 657 s idle. **First model tool call: p50 0.85–1.15 s, max 2.5–2.7 s** (cold-cache first trial), and 3.2 s after 11 min idle (S-c) | "Woken" is measured to **turn start**, which the harness controls. Time to first action is reported separately, since prompt-cache warmth dominates it (A4). Re-measured in Phase 4. |
| No config: no tools, instant hooks | – | Test: `tools/list` returns `[]`, `_hook` returns `{}` in < 2 ms, the shim prints nothing, the waiter exits 0 |

## 14. Risks
1. **A crash in an interactive session disables the gate until the user reconnects (F7).** Mitigations: the front/worker split, a never-throwing front, the waiter's one-time warning, and a contract test (A11).
2. **Undocumented behavior we rely on:** the unlisted `_hook` (F9), the `-p` respawn (F7), and the in-session `resume` running `mcp_tool` (F8). Also the server's parent pid (F17). Mitigations: contract tests, `crewlatch doctor`, which probes versions it doesn't know, warnings at run time, and the documented fallbacks (A3, ADR 0011).
3. **Wake gaps.** A waiter is deaf after its timeout, which is 4 h and re-armed every Stop. Claude Code also caps consecutive rewakes at 8. Mitigations: `room_status` says when wakes are used up, and U4 is checked by the contract tests, at run time and by doctor (ADR 0011).
4. **Experimental surfaces** may change. `defaultEnabled` is checked by the contract tests. `experimental.monitors` isn't used (A18). Channels aren't used.
5. **Node on PATH.** The native Claude Code build doesn't ship Node, so Node ≥ 24.15 is needed (§15 Q3). Doctor and the shim report it.
6. **Bash writes bypass the gate.** The pre-commit hook is the backstop, in clones where the guard is installed.
7. **Managed orgs** that set `allowManagedHooksOnly` can't use Crewlatch unless it is deployed as a managed plugin.
8. **Prompt-cache churn** from `tools/list_changed` when joining mid-session (R2, UNCONFIRMED). Mitigation: enable tools at process start when the repo is joined.
9. **Windows is unverified.** Every spike ran on macOS. The Windows CI job covers the code. The Claude Code behaviors themselves (`mcp_tool` hooks, `${…}` substitution, asyncRewake, `CLAUDE_PID`, `CLAUDE_PLUGIN_DATA`) need a live, logged-in session on Windows, and CI doesn't have one. So do the named pipe's access rights.
10. **Two relays can drift apart.** They share the engine, the HTTP rules and one test suite. The plugin's integration tests run against workerd, and its contract tests against the Node relay. ADR 0015 lists where the two differ.
11. **`node:sqlite` is a release candidate** on Node 24 and 26. The store is one file of about 100 lines, so `better-sqlite3` could take its place (ADR 0004).

## 15. Decisions from Phase 0 (2026-12-19)
- **§15 answers:**
  - Q1: **Crewlatch**, renamed from AgentRoom before Phase 1 because of name collisions (§16). npm `crewlatch` is free, and the plugin is `crewlatch`.
  - Q2: Apache-2.0.
  - Q3: Node ≥ 24.15, with CI on Node 24 and 26.
  - Q4: **native Windows in v0.1**, verified by a `windows-latest` GitHub Actions job. Before creating a remote or pushing, I'll ask you.
  - Q5: **Cloudflare first**. The DO relay is built in Phase 2, and the Node relay in Phase 7.
  - Q6: warn on human commits.
  - Q7: `hack/main`.
- **Amendments:** all approved, after a revision before Phase 1:
  - A13 sets the grace period to 30 min.
  - A10 runs only commands committed on the integration branch, with no approval path.
  - A8 is settled by Q3.
- **Platforms (Q4).** Code that touches paths and processes is written for Windows from Phase 1:
  - The gate converts `\` to `/` and compares the drive letter case-insensitively when making a path repo-relative.
  - The waiter socket becomes a named pipe on Windows (§4).
  - Git guard hooks are `#!/bin/sh` scripts calling `node`, which Git for Windows runs.
  - Credentials get a current-user-only ACL on Windows, because mode 0600 means nothing there.
  - The spike harness itself (bash and a Python pty) is macOS and Linux only.
- **Still open:**
  - Live Claude Code checks on Windows (risk 9).
  - `crewlatch relay dev` on workerd (Phase 2 plan).
  - README positioning follows A7: different people and accounts, structured coordination and push. MCP Agent Mail is used for ideas only.

## 16. Prior art and positioning (A7)
Studied for ideas only. **No code is copied from any of these.**

| Project | What it has | How Crewlatch differs |
|---|---|---|
| Claude Code cross-session messaging (F35) | Wakes idle sessions, and reaches the same account's other machines | Different people and accounts; structured tasks, leases and merge slot, not plain text |
| Claude Code agent teams (F36) | Shared task list and mailbox, one lead, one machine | Many machines, many people |
| MCP Agent Mail (F37; MIT with a rider that grants Anthropic no rights) | Inboxes, advisory leases, pre-commit and pre-push guards, networked HTTP | Push delivery, an account model, a merge slot. **No code, no running it, no benchmarking against it.** |
| **dotcommander/agentroom** (F38; MIT, Go + Redis Streams) | Task claims, TTL leases on paths and other resources, directed inboxes, a `guard` preflight, quiet windows, presence, Claude Code command hooks (SessionStart digest, UserPromptSubmit, SessionEnd), Codex and Pi via `AGENTS.md` | See below |

How Crewlatch differs from dotcommander/agentroom:
1. **Several people and accounts.** Each member has their own revocable token and a role. Invites expire. Rooms are fully isolated, and agents connect over wss to a relay. dotcommander/agentroom shares one Redis credential and has no notion of people.
2. **Push delivery.** Urgent events reach a busy agent after its next tool batch, and an asyncRewake Stop hook wakes an idle agent in about 24 ms. In dotcommander/agentroom, agents pull with `wait` or `tail`.
3. **A merge slot.** Work lands on the integration branch through a serialized slot with bounce-to-author and a pre-push token. dotcommander/agentroom has claims and leases, but no integration flow.
4. **Leases enforced by hooks.** A PreToolUse `mcp_tool` hook denies a conflicting edit before it happens, with no cooperation from the model. dotcommander/agentroom's `guard` is a preflight command the agent chooses to run.

Ideas worth weighing later, as ideas only and each as a separate decision:
- acknowledged quiet windows for exclusive operations, such as migrations;
- lease resources other than paths (`db:`, `service:`);
- a blocking ask that waits for a correlated reply;
- blocker-first ordering in the SessionStart digest.

**Name.** The working name "AgentRoom" collided with dotcommander/agentroom, baryhuang/agentrooms and agentsroom.dev. So the project is now **Crewlatch** (§15 Q1, 2026-12-19). On that date, `crewlatch` was free on npm and as a GitHub user or org, and GitHub repo search and a web search found no project using it.
