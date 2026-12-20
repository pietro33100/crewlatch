// SPDX-License-Identifier: Apache-2.0
// Secrets aren't in wrangler.jsonc, so `wrangler types` can't see them.
// ROOM_CREATE_SECRET: `wrangler secret put ROOM_CREATE_SECRET` in production;
// .dev.vars locally (scripts/dev.ts writes one). Unset means creation is refused.
declare namespace Cloudflare {
  interface Env {
    ROOM_CREATE_SECRET?: string;
  }
}
interface Env {
  ROOM_CREATE_SECRET?: string;
}
