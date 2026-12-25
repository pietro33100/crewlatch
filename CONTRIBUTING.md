# Contributing

Bug reports are welcome, with the version (`crewlatch --version`), the output of `crewlatch doctor`, and what you did. For a security problem, see [SECURITY.md](SECURITY.md). For anything larger than a fix, please open an issue first: the design is written down in [docs/DESIGN.md](docs/DESIGN.md) and [docs/adr](docs/adr), and a change to it starts there.

## Working on it

You need Node 24.15 or newer and git, and Claude Code for the contract tests and the demos.

```sh
corepack enable
pnpm install
pnpm lint && pnpm typecheck && pnpm test
pnpm test:contract        # the real Claude Code against a stub of the API: no login, no tokens
pnpm demo                 # two sessions on your own login; see docs/demo.md
```

- **Tests come first** for anything in the room engine (`packages/core`), which stays free of I/O, clocks and randomness.
- **No new runtime dependencies** without a good reason. There are six, and all of them end up in one npm package.
- Source files begin with `// SPDX-License-Identifier: Apache-2.0`. Commit messages are conventional (`fix(cli): …`).
- What you contribute is under the Apache License 2.0, as the rest is.

`CLAUDE.md` has the layout of the code and all commands, for people as well.

## Versions

One number for everything: the command, the plugin and the relay that comes with them. While it begins with `0.`, the middle number changes when something breaks. These are covered:

- the commands, their options and their exit codes, but not the wording of what they print;
- `.crewlatch.json` and `tasks.yaml`: a file that works goes on working;
- the protocol between a relay and its clients. The relay is updated first: it goes on talking to clients of the same middle number, older ones included.

The files that Crewlatch keeps for itself, under `.git/crewlatch`, `~/.crewlatch` and Claude Code's plugin data, aren't.

## Releasing (maintainers)

1. **Set the version** in `packages/plugin/.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` and the top of `CHANGELOG.md`. A test fails if they differ.
2. **Check it:**
   ```sh
   pnpm lint && pnpm typecheck && pnpm test:cov && pnpm test:contract
   pnpm demo --auto && pnpm demo --release
   claude plugin validate . && claude plugin validate packages/plugin --strict
   ```
3. **Push a branch, and wait for CI.** Don't move `main` yet: from the moment `main` names a version, new installs ask npm for it.
4. **Run the `release` workflow** on the branch, with the version. It tests again, builds the package and hands it in to npm, where it waits.
5. **Look at it and approve it,** on npmjs.com under *Staged Packages* or with `npm stage list`, `download` and `approve`. This takes your second factor, and only then can people install it. A version number can be used only once, ever.
6. **Move `main`** to the commit, and tag it `v<version>`.

People get it with `npx crewlatch`, and the plugin with the two update commands in its README.

A version with a hyphen, such as `0.2.0-rc.1`, gets npm's tag `next`, and any other `latest`.

**The very first version** needs this repository to be public, since people's Claude Code reads the marketplace from it. It is published by hand, because npm lets you set up trusted publishing only for a package that exists:

```sh
node packages/plugin/scripts/pack.ts --tgz                                # makes packages/plugin/release/crewlatch-<version>.tgz
npm publish packages/plugin/release/crewlatch-<version>.tgz --tag next    # logged in, with two-factor authentication
npm dist-tag ls crewlatch                                                 # `npx crewlatch` needs a `latest`
```

If `latest` isn't in that list: `npm dist-tag add crewlatch@<version> latest`.

Then, once:
- on npmjs.com, in the package's settings: add this repository and `release.yml` as a trusted publisher, with nothing but staging allowed, and disallow tokens. **Run the workflow and approve its version within two days,** or npm drops the setting again;
- on GitHub: turn on private vulnerability reporting, which `SECURITY.md` points to, and protect `main`.
