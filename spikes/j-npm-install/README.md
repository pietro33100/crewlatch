# Spike j: installing the plugin from npm, without publishing it

**Questions (Phase 8).** Can Claude Code install our built plugin from an `npm` source? Does the repo's own setting switch it on (`defaultEnabled: false`)? Is `crewlatch` on the Bash tool's PATH then? Does a new version arrive? Does `npx crewlatch` work from the same package? And can all that be tested before anything is published?

**Environment.** Claude Code 2.1.358, npm 11.16.0, Node 24.18.0, macOS 27. Measured 2026-12-25. The model is spike f's stub (no tokens, no login). The registry is `registry.mjs`: 40 lines on 127.0.0.1 with one package in it. npm gets it through `npm_config_registry`, with an empty cache and no `~/.npmrc`.

## Commands
```sh
pnpm --filter @crewlatch/plugin build
node spikes/j-npm-install/install.mjs         # installed for the user
node spikes/j-npm-install/install.mjs local   # installed for the one repo
node packages/plugin/scripts/pack.ts --tgz && node spikes/j-npm-install/setup.mjs   # what `join` relies on, 4 s
```
In `setup.mjs`, git's `insteadOf` makes `pietro33100/crewlatch` a folder here, so the real command runs without GitHub.

## Measured
| Question | Result |
|---|---|
| An `http` registry on 127.0.0.1 | Accepted, because it is the user's own default registry |
| The package | 22 files, 1.1 MB packed |
| `claude plugin install crewlatch@crewlatch` | Works. The copy is in `plugins/cache/crewlatch/crewlatch/<version>/`, the data folder is `crewlatch-crewlatch` |
| After the install | Off: `enabledPlugins` gets an explicit `false`, in the settings of the scope it was installed for |
| `true` in `.claude/settings.local.json` | On in that repo: our tools are offered, and `crewlatch` is on the Bash tool's PATH |
| What npm is asked for | `/crewlatch` and its tarballs, nothing else |
| `npx crewlatch` and `npx crewlatch@0.0.1` | Work, with a Node start file as the package's `bin` |

**Updates depend on the scope.** `claude plugin update crewlatch@crewlatch`, run in the repo:

| Installed for | On record | The next session loads |
|---|---|---|
| the user, and enabled in the repo | `user 0.0.1`, `local 0.0.2` | **0.0.1, the old one.** `--scope user` updates the right one |
| the repo (`--scope local`) | `local 0.0.2` | 0.0.2 |

Enabling the plugin in the repo's local settings makes a second record, `local`. A plain update changes only that one, says that it worked, and the session goes on with the user's copy.

**The one command**, `claude plugin install crewlatch --marketplace pietro33100/crewlatch --scope local`:

| Case | Result |
|---|---|
| Marketplace unknown | Adds it to the user's settings, over HTTPS if SSH isn't set up, and installs |
| Other settings in `settings.local.json` | Kept. `enabledPlugins` gets the explicit `false` |
| Run again | Exit 0. A `true` that we wrote stays `true` |
| Another marketplace is called `crewlatch` | Refused: "its source doesn't match" |
| The repo's own settings declare one with that name | Ignored in a folder that isn't trusted; ours is added |
| `claude plugin list --json` in the repo | One entry per plugin, with its scope, version and whether it is on **here** |

**An update takes two commands.** After the marketplace moved on, `claude plugin update` said "already at the latest version". It found the new one only after `claude plugin marketplace update crewlatch`.

Not measured: updates from `/plugin` inside a session, auto-update, Windows (CI does that), and a real registry.

**Verdict.** One npm package can carry both. `crewlatch join` installs with `--scope local`, so that the update people will type does what it says, and their other projects stay as they are.
