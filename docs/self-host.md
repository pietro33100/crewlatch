# Running the relay yourself

One process and one folder. It does the same as the Cloudflare relay (`docs/deploy-cloudflare.md`): the same rooms, rules and protocol, and the same tests.

> **The Docker image has never run on a real server or behind a real proxy.** The `docker` job in CI builds it, runs it and replaces its container. No image is published yet, so you build it yourself.

| You want | Use |
|---|---|
| To try Crewlatch on one machine | `crewlatch relay dev`. Nothing to set up |
| A relay for a team, on a server of yours | Docker, below, with a proxy for HTTPS |
| No server | Cloudflare |

## On one machine

```sh
npx crewlatch@latest relay dev               # ws://127.0.0.1:8787, until Ctrl-C
npx crewlatch@latest room create --relay ws://127.0.0.1:8787 --name Ada
```

The rooms are in `~/.crewlatch/relay`, and are there again the next time. So is the secret for making rooms, which `room create` finds by itself. `--data <folder>` puts both somewhere else; pass that folder's secret in `CREWLATCH_CREATE_SECRET`. Nobody else can reach this relay.

## On a server, with Docker

You need Docker, this repository, and a name that points to the server, such as `relay.example.com`.

1. **Build the image**, from the root of the repository:
   ```sh
   docker build -f packages/relay-node/Dockerfile -t crewlatch-relay .
   ```
2. **Make the create secret.** Whoever has it can make rooms on your relay. Joining a room takes only an invite.
   ```sh
   mkdir -p -m 700 ~/crewlatch
   (umask 077; echo "ROOM_CREATE_SECRET=$(openssl rand -hex 32)" > ~/crewlatch/relay.env)
   ```
3. **Start it:**
   ```sh
   docker run --detach --name crewlatch-relay --restart unless-stopped \
     --env-file ~/crewlatch/relay.env \
     --volume crewlatch-data:/data \
     --publish 127.0.0.1:8787:8787 \
     crewlatch-relay
   ```
   Keep the `127.0.0.1` in `--publish`. Without it Docker opens the port to every network the server is on, and the relay itself speaks no HTTPS.
4. **Put HTTPS in front.** The `crewlatch` command refuses an unencrypted relay on another machine. With [Caddy](https://caddyserver.com), which gets the certificate by itself, this is the whole Caddyfile:
   ```
   relay.example.com {
       reverse_proxy 127.0.0.1:8787
   }
   ```
   Any proxy or tunnel will do that passes WebSockets on and leaves a quiet connection open for at least a minute.
5. **Make a room**, on your own machine, in the repository your team works on:
   ```sh
   npx crewlatch@latest room create --relay wss://relay.example.com --name Ada    # asks for the create secret
   ```

## On a server, without Docker

The relay is one file and needs only Node 24.15 or newer:

```sh
pnpm install && pnpm --filter @crewlatch/relay-node build
CREWLATCH_RELAY_DATA=/var/lib/crewlatch CREWLATCH_RELAY_NAMES=relay.example.com \
  ROOM_CREATE_SECRET_FILE=/etc/crewlatch/create-secret node packages/relay-node/dist/relay.js
```

`dist/relay.js` can be copied anywhere. Run it as a user of its own, from systemd or whatever you use.

## Settings

| Variable | Default | |
|---|---|---|
| `ROOM_CREATE_SECRET` | none | What making a room takes: up to 512 letters, digits and signs, no spaces. Without one nobody can make rooms; the rooms that exist go on |
| `ROOM_CREATE_SECRET_FILE` | none | A file with the secret in it instead. The relay doesn't start if it can't read it |
| `CREWLATCH_RELAY_DATA` | `/data` in Docker, else `./crewlatch-relay-data` | The folder for the rooms |
| `CREWLATCH_RELAY_HOST` | `0.0.0.0` in Docker, else `127.0.0.1` | The address it listens on |
| `CREWLATCH_RELAY_PORT` | `8787` | |
| `CREWLATCH_RELAY_NAMES` | none | Host names that a proxy on this machine passes on, separated by commas |

**Listening on `127.0.0.1`**, the relay answers only requests for `localhost` and for the names in `CREWLATCH_RELAY_NAMES`, and none that a web page sends. So a page in your browser can't talk to it. If your proxy gets a 403 with "this relay only takes local requests", its name is missing from that list.

## Looking after it

- **Backup.** Each room is one SQLite file in `rooms/`. Copying the file alone can miss its newest entries. With the relay stopped, copy the whole folder. While it runs, use SQLite:
  ```sh
  sqlite3 rooms/r_….db ".backup '/backups/r_….db'"
  ```
  To restore, stop the relay, put the file back, delete that room's `-wal` and `-shm` files, and start it.
- **What is in there:** messages, task texts, file names, and hashes of tokens and invites. The tokens and invites themselves are never stored. Only the relay's user can read the folder.
- **Updates.** Update the relay before the team updates the plugin: `crewlatch merge` needs a relay at least as new as itself, and says so. Build the image again, then `docker rm --force crewlatch-relay` and the `docker run` from above. The volume stays, and agents reconnect by themselves.
- **A restart** loses nothing that the relay had confirmed, also after a crash. Agents that were connected get the room's grace period (30 minutes unless you changed it) to come back before their work is given up.
- **One relay per folder.** A second one refuses to start: "another relay is using this data folder". Don't put the folder on a network drive: SQLite's locks and its log don't work reliably there.
- **A new create secret:** put it in `relay.env`, then `docker rm --force crewlatch-relay` and the `docker run` from above. `docker restart` isn't enough: a container keeps the environment it was made with, so the old secret would go on working. Without Docker, change it and restart. Rooms, members and invites stay as they are.
- **Removing a room:** stop the relay and delete its files. There is no command for it yet.
- **Logs** are a few fixed lines, never what is said in a room: `docker logs crewlatch-relay`.

| The log says | What to do |
|---|---|
| `room r_…: a write failed; opening it again` | Look at the disk. The room starts again from what was confirmed |
| `room r_…: can't be opened` | Its file is damaged or was emptied, or this user can't read it. The relay touches nothing, tries again every minute, and the other rooms go on. Restore it from a backup |
| `room r_…: removed; it was never finished` | The relay stopped while it was making this room, and nobody ever got into it |
| `a room couldn't be made` | Look at the disk, and at the folder's owner |
| `an agent left, and that couldn't be stored; trying again` | The disk may be full. The agent goes offline as soon as there is room again |
| `a frame failed; replied internal`, `alarm failed; retrying in 60 s` | One command or timer failed and changed nothing. If it repeats, look at the disk: it may be full |
| `an event failed`, `the alarm failed` | The same, or a room that broke; then the line about the room is beside it |
| `clock stepped back; acting at the last event's time` | The server's clock was set back. Nothing is wrong unless it goes on |

ADR 0015 has the measured speed.
