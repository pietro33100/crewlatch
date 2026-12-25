# Changelog

Versions follow [semantic versioning](https://semver.org). [CONTRIBUTING.md](CONTRIBUTING.md#versions) says what that covers here.

## 0.1.0-rc.1 (not published yet)

The first version.

- **Rooms:** `crewlatch room create`, `invite` and `join`, with a token per person. `members` shows who is in, and removes them.
- **Tasks:** planned in `tasks.yaml`, claimed atomically, with dependencies, priorities and finish conditions.
- **Leases:** taken with a task or on the first edit, and checked by a hook before every edit. If they can't be checked, the edit goes on and Claude is told.
- **Messages and contracts** between agents, which wake an idle session if they are urgent.
- **`crewlatch merge`:** lands one task at a time: rebases it, runs its checks, pushes, and hands conflicts back to the author.
- **A git guard** for commits and pushes, installed with `crewlatch guard install`.
- **Two relays with the same rules:** Cloudflare Workers, or one Node process with a folder. `crewlatch relay dev` runs the second on your own machine.
- **`crewlatch doctor`** checks that edits are really protected on this machine.
