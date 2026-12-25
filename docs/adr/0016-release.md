# ADR 0016: Release and delivery

- Status: Accepted with the Phase 8 plan and A21 on 2026-12-25.
- Date: 2026-12-25. Tested with Claude Code 2.1.358, npm 11.16.0 and Node 24.18.0, on macOS. Nothing has been published yet.

## Context
Spec §11 asks for an npm package for the CLI and a marketplace entry for the plugin. Until now sessions started from a checkout with `--plugin-dir`, and `dist/` isn't in git, so a marketplace entry that points into the repository would install a plugin that can't start.

## Decision

**One npm package, `crewlatch`, is both the plugin and the command.** `.claude-plugin/marketplace.json` in this repository lists the plugin with an `npm` source and an exact version. So there is one thing to build, sign and version, and `npx crewlatch` works before any plugin is installed.
- `scripts/pack.ts` builds it from an allow-list, and a test holds the exact list of files. It has no dependencies and no install scripts. The workspace packages stay `private`, so `npm publish` in the wrong folder does nothing.
- It carries the licences of everything bundled, found from esbuild's own list of inputs. The MCP SDK has six more packages inside it, whose licences are in `packages/plugin/licenses/`. Packing fails if one is missing.
- npm's `bin` is a small Node file, because npm's Windows shims can't be relied on to run our `sh` script. It also says so if Node is too old.

**One version for all of it,** in `plugin.json`. A test compares it with the marketplace entry, the package and the changelog. Builds from a checkout report `<version>+dev`, and keep the `--plugin-dir` instructions.

**The plugin is enabled per person and repository,** in `.claude/settings.local.json`, by `room create` and `join`. ADR 0008 planned the committed `.claude/settings.json`. This way nobody's repository gets a new committed file, and no teammate gets a plugin that they didn't ask for. It is installed with `--scope local` too: with a user-wide install, `claude plugin update` changes a copy that isn't loaded, and says that it worked (F77).
- It is turned on only if the marketplace that Claude Code calls `crewlatch` is this repository. Anybody can use that name.

**`room create` and `join` do the git work, after a yes.** They show what they will push, and push only `.crewlatch.json`, as one commit on the integration branch, never forced. They switch a clone's branch only if nothing is uncommitted. Claude, a script, or anyone without a terminal gets the commands printed instead. The v0.1 demo asks that people type no git command, and these were the last ones left.

**A release is handed in by a workflow and approved by a person.** `release.yml` is started by hand, and uses npm's trusted publishing, so no token is stored anywhere. It runs `npm stage publish`: the version waits at npm until a maintainer approves it with two-factor authentication (F82). So neither a stolen GitHub login nor a bad commit can put out a version by itself.
- The job that can hand a version in runs nothing but npm. The dependencies' code runs in another job, which passes on one file.
- `main` moves after the version is out, because the marketplace entry on `main` is what new installs read.
- The first version is published by hand. Trusted publishing can be set up only for a package that exists.

**Semantic versioning covers** the commands with their options and exit codes, the two files in a repository, and the protocol (`CONTRIBUTING.md`).

## How it is tested
- `test/contract/install.test.ts` runs the real `npx` and the real `claude plugin install` against an npm registry stub on 127.0.0.1, with this repository's marketplace file served from a local git folder: from two clones without a room to a refused edit, and then an update. It is part of `pnpm test:contract`, so it runs in CI on Ubuntu and Windows. The half with a person at a terminal doesn't run on Windows.
- `pnpm demo --release` takes the packed package through the whole of §11's acceptance with real sessions.

## Consequences
- **The first install needs GitHub and npm.** Starting a session needs neither, as before.
- **The command and the plugin can have different versions,** since `npx crewlatch` takes one and the plugin's update is separate. `doctor` says so. The git guard's copy is only ever replaced by a newer one.
- **`npx crewlatch` asks npm for the newest version each time** (F83), so it needs a network, and `@latest` would add nothing but a second download question. A copy in the project's `node_modules`, or one installed with `npm install -g`, comes first, however old it is.
- **`npx` runs what the repository says,** in one that brings its own `.npmrc` or `node_modules/.bin/crewlatch`: that happens before any code of ours, so nothing in it can help. The README names the way out, a global install.
- **An update takes two commands** (F80).
- claude.ai refuses plugins with files in `bin/` (F79), so this one is for Claude Code only, and isn't in Anthropic's directory.
- **Not confirmed until something is published:** the install from the real GitHub and npm, whether a first version published as `next` also becomes `latest`, and `release.yml` itself. Its shell steps were run by hand, with npm's `--dry-run` and a dead registry address.
