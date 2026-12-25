# Deploying the relay to Cloudflare

> **Not yet run.** Phase 2 built and tested the relay locally only; nothing was deployed and no Cloudflare resources were created. The commands below are from wrangler 4.176.0's own help (checked 2026-12-20) and Cloudflare's docs (R6). Deploying creates resources on your account, so do it yourself, when you choose to.

## What you get
One Worker, `crewlatch-relay`, with one Durable Object class, `Room`, on SQLite storage: one object per room. The URL is `https://crewlatch-relay.<your-subdomain>.workers.dev` unless you add a route or custom domain. It costs nothing on the Workers Free plan for typical use, and $5 a month on Paid for heavy use (`docs/cost-cloudflare.md`).

## Steps
All commands run from the repository root.

1. **Log in** (opens a browser):
   ```sh
   pnpm --filter @crewlatch/relay-cloudflare exec wrangler login
   ```
2. **Check the build** without uploading anything:
   ```sh
   pnpm --filter @crewlatch/relay-cloudflare exec wrangler deploy --dry-run --outdir /tmp/crewlatch-relay-build
   ```
3. **Deploy:**
   ```sh
   pnpm --filter @crewlatch/relay-cloudflare exec wrangler deploy
   ```
   - The config declares the Durable Object with `"exports"` (ADR 0010). **This is one-way:** once deployed with `exports`, the Worker can't go back to the `migrations` array, and the storage type (SQLite) is fixed for the namespace.
   - `send_metrics` is off in `wrangler.jsonc`.
4. **Set the create secret.** Without it every `POST /v1/rooms` is refused, so the relay is safe in between. Make a long random value and keep it somewhere private (a password manager):
   ```sh
   node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
   pnpm --filter @crewlatch/relay-cloudflare exec wrangler secret put ROOM_CREATE_SECRET
   ```
   Paste the value when asked. Anyone with it can create rooms on your account. Joining a room needs only an invite, never this secret.
5. **Check it:**
   ```sh
   RELAY=https://crewlatch-relay.<your-subdomain>.workers.dev
   read -rs SECRET    # paste the create secret; it isn't echoed or kept in shell history
   curl -s -X POST "$RELAY/v1/rooms" -d '{"admin_name":"Ada"}'          # 403: no secret
   curl -s -X POST "$RELAY/v1/rooms" -H "Authorization: Bearer $SECRET" \
        -H "Content-Type: application/json" -d '{"admin_name":"Ada"}'   # 201: a room, a token, an invite
   ```
   The 201 reply holds the admin token and the first invite code. Treat both like passwords. This room was only for the check.
6. **Make your team's room**, in the repository that you work on:
   ```sh
   npx crewlatch@latest room create --relay wss://crewlatch-relay.<your-subdomain>.workers.dev --name Ada
   ```
   It asks for the create secret, and prints an invite code for the others.

## Running it
- **Logs:** `pnpm --filter @crewlatch/relay-cloudflare exec wrangler tail` streams the Worker's log lines. The relay logs only fixed text (`crewlatch-relay: alarm failed; retrying in 60 s`, `crewlatch-relay: clock stepped back; …`), never room content.
- **Rotating the create secret:** run `wrangler secret put ROOM_CREATE_SECRET` again. Existing rooms, tokens and invites are unaffected.
- **If your repo is public**, so is the room's id, in `.crewlatch.json`. Nobody gets in with it, but every knock is a billed request. Put the Worker on a domain of yours in Cloudflare and add a [rate limiting rule](https://developers.cloudflare.com/waf/rate-limiting-rules/) for paths that begin with `/v1/rooms/`, counted per IP address (the Free plan has one rule, with a period of 10 s). Leave room for a team behind one address that reconnects all at once: 100 requests in 10 s is plenty. These rules belong to a domain, so don't count on one for a `workers.dev` address.
- **Updates:** `wrangler deploy` again, before the team updates the plugin: `crewlatch merge` can't push through a relay that is older than itself, and says so. A deploy can drop open WebSockets; clients reconnect and resume from `last_seq`, and agents whose sockets were dropped go offline at the room's next event (ADR 0010), so their work is abandoned on the usual schedule if they don't come back.
- **Removing it:** `pnpm --filter @crewlatch/relay-cloudflare exec wrangler delete` deletes the Worker. Check Cloudflare's docs for what happens to the Durable Objects' stored data before relying on it being gone.

## Locally instead
`pnpm --filter @crewlatch/relay-cloudflare dev` runs the same relay on `http://127.0.0.1:8787` with no account (`wrangler dev --local`). The create secret is in `packages/relay-cloudflare/.dev.vars`, created on first run; pass it to `room create` in `CREWLATCH_CREATE_SECRET`. This is for working on the relay itself. To use Crewlatch on one machine, `crewlatch relay dev` needs no checkout, and `docs/self-host.md` is for a server of your own.
