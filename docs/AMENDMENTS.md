# Proposed amendments to docs/MASTER_PROMPT.md (Phase 0)

Each item gives the spec text, the evidence, and the proposal. **Decided 2026-12-19**, then revised before Phase 1:
- All of A1–A13 are approved.
- A10 is in its committed-files-only form, with no approval path.
- A13 sets the grace period to 30 min.
- A8 is settled by §15 Q3.

Each item's decision is recorded under its heading.

## A1. Hook server name and matchers (§8 sketch). Clarification only.
- **Decision (2026-12-19): approved.**
- **Spec:** `"server": "crewlatch"`.
- **Evidence:** plugin servers are addressed as `plugin:<plugin>:<server>`. Model-facing tool names are `mcp__plugin_<plugin>_<server>__<tool>`, and a matcher on the bare server key never fires (F2, S-a).
- **Proposal:** use `"server": "plugin:crewlatch:crewlatch"` and the matcher `mcp__plugin_crewlatch_crewlatch__.*`. If the plugin is renamed (§15 Q1), these strings change with it.

## A2. SessionStart on startup and resume can't use `mcp_tool` (§8 hooks table)
- **Decision (2026-12-19): approved.**
- **Spec:** SessionStart(startup, resume, compact) connects and injects ≤ 600 chars, implicitly through the same `mcp_tool` transport.
- **Evidence:** at launch, "mcp_tool hooks are not available for the 'SessionStart' hook event (no MCP client context)". This held for `startup`, launch-time `resume` (`--resume` and `--continue`) and `fork`, in both `-p` and interactive sessions. `compact`, `clear` and in-session `/resume` work (F8, S-b, S-e).
- **Proposal:**
  - SessionStart(`startup|resume|fork`) becomes a **command hook**, `node ${CLAUDE_PLUGIN_ROOT}/dist/session-start.js`. It costs about 60 ms, once per launch. It never touches the network.
    - It looks up the `session_id` in `sessions.json`. For a known agent, it prints that agent's snapshot (`context/<agent_id>.json`, ≤ 600 chars).
    - For an unknown session (a fresh start or a fork), it prints only room-level context: who's online, the top ready tasks, and how to claim. It prints no claims.
    - With no credentials it prints the one-line join hint. Without `.crewlatch.json` it prints nothing.
    - It also prints nothing if the local process for this `CLAUDE_PID` is already running. That happens on in-session `/resume`, where the `mcp_tool` hook injects instead, so nothing is injected twice.
  - SessionStart(`clear|compact|resume`) also has the `mcp_tool` hook, which only runs when not at launch.
  - **Backstop:** the first UserPromptSubmit after a process start includes the room context if the snapshot was missing or stale. This happens once and counts against the 800-char digest budget.

## A3. Hidden hook tool (§8 "Hook handlers")
- **Decision (2026-12-19): approved.**
- **Spec:** if a tool can't be hidden, expose one `_hook` tool whose description says never to call it.
- **Evidence:** a hook can call a tool that the server leaves out of `tools/list`. The model never sees it and the call works (F9, S-d). This is undocumented.
- **Proposal:** `_hook` is **unlisted**, so it costs 0 tokens. A contract test in Phase 3 asserts this on each supported Claude Code version. Fallback: a listed `_hook` with a "never call" description, or a deny rule.

## A4. Idle-wake mechanism and an extra IPC path (§8 Delivery, §4 "no port discovery")
- **Decision (2026-12-19): approved, after first being declined. On Windows the socket becomes a named pipe, and the waiter never forwards what it reads.**
- **Spec:** choose between a plugin monitor, a channel, and a Stop hook with asyncRewake.
- **Evidence:** all three, plus the inbox socket, meet the < 2 s budget (24–246 ms to turn start, about 0.9–1.2 s to the model's first tool call). Channels need a dev flag and a dialog on every launch. asyncRewake is documented and flag-free, but is killed at its `timeout` (F19–F23, S-c).
- **Proposal:**
  - **Primary:** an asyncRewake Stop-hook "waiter". It is a command hook that long-polls the local process over a **per-process Unix socket** at `$TMPDIR/crewlatch-<uid>/<CLAUDE_PID>.sock`. The directory is 0700. The path is short, to stay under macOS's 104-byte socket limit, and a stale socket is unlinked on start. The waiter exits 2 with a fixed, plugin-authored line, and the UserPromptSubmit `mcp_tool` hook then injects the labelled event. The local process answers a waiter only while the agent is idle, meaning between Stop and the next UserPromptSubmit. On UserPromptSubmit it dismisses the waiter, so a wake never duplicates mid-turn PostToolBatch delivery.
  - **Fallback:** a plugin monitor (`experimental.monitors`) on the same socket.
  - Channels become a later opt-in. The inbox socket is tracked but not used.
  - This adds one local IPC path. It is used only for wake, so all lease and digest traffic stays on `mcp_tool`. The socket is a filesystem path, not a TCP port, so the §12 Host and Origin checks don't apply. Access is restricted by file mode.
- **Long timeout verified:** `timeout: 3600` still woke the session after 657 s idle (turn start +145 ms). The waiter uses a 4 h timeout and re-arms at every Stop, so the monitor fallback stays off by default.
- **Budget wording:** spec §3 "idle agent woken < 2 s" is met when measured to turn start (24–246 ms). The model's first action after a long idle period is about 3 s, because the prompt cache has gone cold. Proposal: Phase 4 measures turn start against the budget, and reports time-to-first-action separately.

## A5. Mid-turn delivery hook (§8 PostToolUse row)
- **Decision (2026-12-19): approved.**
- **Spec:** PostToolUse on all tools injects urgent events.
- **Evidence:** PostToolBatch fires once per batch of parallel tool calls and reaches the model (F10, S-b). PostToolUse fires once for each tool.
- **Proposal:** use **PostToolBatch** for urgent mid-turn delivery. That gives one injection per batch and no duplicates. Keep a PostToolUse hook only where per-tool data is needed. None is needed in v0.1.

## A6. SessionEnd fires on `/clear` and in-session `/resume` (§8 SessionEnd row)
- **Decision (2026-12-19): approved.**
- **Evidence:** SessionEnd runs with `reason: "clear"`, then SessionStart(`clear`) brings a new `session_id`, in the same process. In-session `/resume X` runs SessionEnd with `reason: "resume"`, then SessionStart(`resume`) with X, in the same process (F13, F15, S-e).
- **Proposal:** SessionEnd sends `agent_offline` only for exit reasons (`prompt_input_exit`, `logout`, `other`).
  - `clear`: the agent and its claims stay, and the new `session_id` is mapped to it.
  - `resume`: deferred. If the resumed session belongs to a different known agent, the current agent goes offline and that one comes back. Otherwise the current agent continues. See ADR 0006.

## A7. Positioning text (§2). Update only.
- **Decision (2026-12-19): approved, after first being declined.**
- **Evidence (F35–F37):**
  - Cross-session messaging now wakes idle sessions and reaches the same account's other machines.
  - MCP Agent Mail now has pre-push guards and authenticated networked HTTP. It still polls, has no account model, and has no merge queue.
  - Added before Phase 1: **dotcommander/agentroom** (MIT, Go + Redis; F38). It has task claims, TTL leases, inboxes, a `guard` preflight and Claude Code hooks. It is pull-only, uses one shared Redis credential, has no merge queue, and its `guard` is cooperative. Ideas only, no code. Its name, and the other collisions, are why the project was renamed to Crewlatch (§15 Q1).
- **Proposal:** reword §2 so it no longer says these lack waking or networking. Crewlatch's niche, different people and accounts plus structured coordination plus push, still holds. Agent Mail's license rider means **ideas only**: no code, no running or benchmarking it. That affects the backlog "benchmark harness" item only if it ever meant comparing against Agent Mail.

## A8. Runtime baseline (§15 Q3 and §4). Depends on your answer.
- **Decision (2026-12-19): settled by §15 Q3: Node ≥ 24.15.**
- **Evidence:** Node 26 is now the Active LTS, and Node 24 has been in maintenance since 2026-10-20. `node:sqlite` works unflagged on 24.18 (F34).
- **Proposal:** "current Node LTS" means `engines: >=24.15`, with CI on 24 and 26 and development on 26. The plugin bundles plain JS, so whatever `node` is on PATH runs it. If `node` is missing, `doctor` and SessionStart print the requirement.

## A9. Case-insensitive lease comparison (§5 overlap rules)
- **Decision (2026-12-19): approved, after first being declined.**
- **Spec:** "exact vs exact: the paths are equal".
- **Evidence:** macOS and Windows default to case-insensitive filesystems, so `src/Auth.ts` and `src/auth.ts` are the same file there. The model passes whatever case it typed, as an absolute `file_path` (F11).
- **Proposal:** add a room setting `case_insensitive` (default `true`, chosen at `room create`). When it's on, overlap compares case-folded paths and stores the original case. When off, comparison is byte-exact, exactly as the spec says. **Until you answer, the design follows the spec: case-sensitive.**

## A10. Never run commands that come from the relay (§9 merge step 4, invariant 9)
- **Decision (2026-12-19): approved in a tightened form, after first being declined. See the proposal below.**
- **Spec:** `crewlatch merge` runs `test_cmd` and the task's `done_when`.
- **Risk:** `done_when` is task metadata that any member can author through the relay. Running it executes peer-supplied text with no permission prompt, which breaks invariant 9.
- **Proposal (as approved):** `crewlatch merge` reads `.crewlatch.json` and `tasks.yaml` **as committed on `origin/<integration>` before this merge**, so a task branch can't change its own check.
  - It runs `test_cmd` only from that `.crewlatch.json`, and `done_when` only from that `tasks.yaml`.
  - If the task has no committed entry, or the relay's text differs, the merge refuses with a fixed message and the task returns to `claimed`.
  - The relay stores `done_when` for display only.
  - A human approves a command by committing it. There is deliberately **no** interactive approval path, because a model that can run Bash without prompts could fake one, for example with `script`.
  - `tasks import` warns about tasks whose `done_when` isn't committed yet.
  - Peer text never executes.

## A11. A local-process crash disables the gate for the rest of an interactive session (§11 Phase 3 acceptance)
- **Decision (2026-12-19): approved, after first being declined.**
- **Evidence:** in interactive mode, Claude Code doesn't restart a crashed plugin server. Every later `mcp_tool` hook is skipped silently, and edits go through unchecked until the user reconnects in `/mcp` (F7, S-a). Only `-p` respawns it.
- **Proposal:** keep fail-open, as the spec says, and make the crash visible and unlikely:
  1. The local process is split into a tiny, never-throwing stdio front, which holds the cache and answers hooks, and a restartable worker thread for the relay connection.
  2. The Stop waiter checks the local socket. If the repo is configured and nothing answers, it wakes Claude once per process with `[crewlatch] the Crewlatch server is not running, so edits aren't lease-checked. Ask your user to reconnect plugin:crewlatch:crewlatch in /mcp.`
  3. Add to the Phase 3 acceptance criteria: "killing the local process makes hooks fail open **and the user is told within one turn**".

## A12. Permission prompts for Crewlatch's tools (§3 goal 1)
- **Decision (2026-12-19): approved, after first being declined. `join` also makes sure `settings.local.json` is git-ignored.**
- **Evidence:** plugins can't ship allow rules (F27). In default permission mode, every model call to `room_status`, `claim_task` and the rest prompts the user. Hooks don't need permission.
- **Proposal:** `crewlatch join`, which a human runs, offers once, with a y/N question, to add `"permissions": {"allow": ["mcp__plugin_crewlatch_crewlatch__*"]}` to the repo's `.claude/settings.local.json`. That file is not committed and belongs to that user. Saying no keeps the prompts. Nothing peer-controlled can change permissions (invariant 9).

## A13. `abandon_grace_min` default (§5 settings)
- **Decision (2026-12-19): approved, with a 30-minute default.**
- **Observation (reviewer):** closing a laptop drops its WebSocket. With a 10-minute grace, a sleeping agent's claims go back to `ready` and someone else can take them, while the branch stays linked.
- **Question:** keep 10 (the spec default), or use 30 for hackathons? This is a default value only; rooms can change it.

## A14. Brackets and braces in lease patterns (§5 lease patterns, ADR 0007)
- **Decision (2026-12-20): approved with a change.** `[ ]` and `( )` are literal characters, for Next.js and SvelteKit routes such as `app/[id]`, `[...slug]` and `(group)`. `{ }` are **refused**, with an error that suggests separate patterns, because `src/{a,b}.ts` silently read as a literal path would leave both files unprotected. `*`, `?` and `!` stay refused anywhere outside a trailing `/**` (the decision didn't change ADR 0007 for them). Implemented in Phase 1 with tests.
- **Spec:** "a pattern is either an exact repo-relative path or a directory prefix written `dir/**`. Reject all other glob syntax." ADR 0007 read "glob syntax" as the characters `* ? [ ] { } !`.
- **Evidence (Phase 1):** brackets are ordinary file name characters in the frameworks hackathon teams use most:
  - Next.js App Router has `app/[id]/page.tsx`, `app/[...slug]/` and `app/[[...slug]]/`;
  - SvelteKit has `src/routes/[slug]/+page.svelte`;
  - Nuxt has `pages/[id].vue`.
  
  Under ADR 0007, those files can't be named in `touches` or leased. When the edit gate's auto-lease (Phase 3) tries `lease_acquire{patterns:[path]}`, it gets `bad_request`. `*` and `?` are different: they can't appear in Windows file names, so refusing them costs nothing.
- **Proposal:** keep refusing `*`, `?` and a leading `!`, which is the usual negation prefix. Treat `[ ] { }` as literal characters in exact paths and in `dir/**` prefixes. Matching stays literal everywhere except the trailing `/**`, so nothing new is interpreted. This is a two-line change in `patterns.ts` plus its tests.
- **Downside:** someone who writes `src/{a,b}.ts` meaning a glob gets a literal path that matches nothing, instead of an error. The planner (Phase 5) writes plain prefixes, which limits this.

## A15. Frame size (§7 protocol, ADR 0005)
- **Decision (2026-12-20): approved with a change.** Until a connection has completed a successful `hello`, inbound frames are capped at **16 KiB**; a larger one gets `err{code:"too_large"}` and the connection closes with 1009. The 1 MiB limit applies only to authenticated connections. A test covers both limits. Implemented in Phase 2 (`packages/relay-cloudflare`, ADR 0010) with tests on Node and on workerd.
- **Spec:** "message size" is one of the relay's limits; ADR 0005 fixed every frame at ≤ 16 KiB.
- **Evidence (Phase 2 plan):** a valid `task_import` of 500 tasks, which core accepts, is far over 16 KiB, and so is a snapshot of a busy room. Splitting commands across frames would break their atomicity.
- **As approved:**
  - inbound, before `hello` succeeds: ≤ 16,384 UTF-8 bytes, else `too_large` and close 1009 (a failed `hello` leaves this cap in place);
  - inbound, after `hello`: ≤ 1,048,576 bytes, else `too_large` with no idempotency row, and the socket stays open;
  - binary frames: `bad_request`, close 1003;
  - outbound frames over 1 MiB (large snapshots) are sent as ordered `part` frames `{v, kind:"part", id, n, of, data}`, reassembled by the client;
  - core's per-field limits (500 tasks, 1,000-character summaries, …) still bound everything.

## A16. Your own ended session blocks you (§8 SessionEnd row, §5 leases)
- **Decision (2026-12-22): approved, option 3.** Built the same day (ADR 0009, "Leases").
- **Spec:** SessionEnd: "Mark the agent offline. Don't release claims; abandonment handles that after the grace period." Under `auto-lease`, "the first edit of an unleased file takes a short exclusive lease".
- **Evidence (Phase 3 demo):** a session edits `src/farewell.js` without a task, and ends. A minute later the same person opens a new session in the same worktree and asks for another change to that file. It is denied, "leased by jolly-llama (Ada) until 16:14", because a new session is a new agent (ADR 0006). The lease lasts up to `lease_ttl_min` (30) after the last edit. `--resume` avoids it, but people often start afresh. `/branch` is another everyday case: the fork is a new agent, and can't edit the files its original has just edited.
- **Options:**
  1. Keep it as it is.
  2. Release automatic leases when a session ends. Others could then edit files in which this person has uncommitted work, and at exit we have only about 0.4 s between the first signal and SIGKILL to do it in (F50).
  3. **Recommended:** when an agent asks for a file held only by an *offline* agent of the *same member*, through an automatic lease with no task, move the lease to the asking agent. Other people stay blocked, tasks and their leases are untouched, and there is still one holder at any time (invariant 2).
- **Cost of option 3:** one rule in core's `lease_acquire` and `checkEdit`, with property tests.
- **As built, beyond the text above:**
  - **It is an exception to invariant 8** ("released after `abandon_grace_min`, and never before"). Such a lease can end earlier, but only by passing to an agent of the same member. The invariant's test now allows exactly that and nothing else.
  - **A lease moves only if all of it is asked for.** Otherwise it blocks as before. Moving part of it would leave the rest open to teammates, or held by both agents. The edit gate leases one file at a time, so people never notice this rule.
  - **Claiming a task follows the same rule**, with or without an id. Otherwise you could edit a file your last session left, but not claim the task that touches it.
  - **"Offline" is what the relay sees.** If your session loses its connection while another of yours is open, the other one may take over its automatic leases.
