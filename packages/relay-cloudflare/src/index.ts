// SPDX-License-Identifier: Apache-2.0

import { DurableObject } from "cloudflare:workers";
import { emptyState } from "@crewlatch/core";

export class Room extends DurableObject<Env> {
  protected now(): number {
    return Date.now();
  }
  override async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.headers.get("Upgrade") === "websocket") {
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (url.pathname === "/alarm") {
      await this.ctx.storage.setAlarm(Number(url.searchParams.get("at")));
      await this.ctx.storage.sync();
      return Response.json({ alarm: await this.ctx.storage.getAlarm() });
    }
    return Response.json({ now: this.now(), seq: emptyState().seq });
  }
  override async webSocketMessage(ws: WebSocket, msg: string | ArrayBuffer): Promise<void> {
    ws.send(JSON.stringify({ echo: msg, now: this.now() }));
  }
  override async alarm(): Promise<void> {
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS t(x)");
    this.ctx.storage.sql.exec("INSERT INTO t VALUES (?)", this.now());
  }
}

export default {
  fetch(req, env) {
    return env.ROOM.getByName("probe").fetch(req);
  },
} satisfies ExportedHandler<Env>;
