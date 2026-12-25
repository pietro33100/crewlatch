// SPDX-License-Identifier: Apache-2.0
// The routes of both relays: the create secret, bodies, ids, 404s.
import { beforeEach, describe, expect, it } from "vitest";
import { SimAgent } from "../sim-agent.js";
import { post, type RelayTarget, T0 } from "../target.js";

export const refusedCreate = {
  status: 403,
  body: { code: "forbidden", message: "creating a room needs the relay's create secret" },
};

export const internalError = {
  status: 500,
  body: { code: "internal", message: "the relay couldn't handle this request" },
};

export const http = (R: RelayTarget): void => {
  beforeEach(() => R.clock.set(T0));

  describe("closing", () => {
    it("answers a client's close at once, not after the runtime's 10 s timeout", async () => {
      // Before the room replied, every client close took about 10 s to complete,
      // which made a test waiting 10 s for it flaky (review of CI run #5).
      const c = await R.createRoom();
      for (let i = 0; i < 5; i++) {
        const a = new SimAgent(R, c.room_id, c.token, { machineLabel: null });
        await a.connect();
        const t = Date.now();
        a.close();
        await a.until(() => a.closed !== null, 2_000);
        expect(Date.now() - t).toBeLessThan(1_000);
        expect(a.closed).toEqual({ code: 1000, reason: R.closeReason("bye") });
      }
    });
  });

  describe("POST /v1/rooms", () => {
    it("needs the create secret as a bearer token", async () => {
      const body = { admin_name: "Ada" };
      expect(await post(R, "/v1/rooms", body)).toEqual(refusedCreate);
      expect(await post(R, "/v1/rooms", body, { Authorization: `Bearer ${R.secret}x` })).toEqual(
        refusedCreate,
      );
      expect(await post(R, "/v1/rooms", body, { Authorization: R.secret })).toEqual(refusedCreate);
      const ok = await post(R, "/v1/rooms", body, { Authorization: `Bearer ${R.secret}` });
      expect(ok.status).toBe(201);
      expect(ok.body).toMatchObject({ room_id: expect.stringMatching(/^r_/), role: "admin" });
    });

    it("checks the body: one JSON object, at most 16 KiB, valid fields", async () => {
      const auth = { Authorization: `Bearer ${R.secret}` };
      expect((await post(R, "/v1/rooms", "not json", auth)).status).toBe(400);
      expect((await post(R, "/v1/rooms", [1, 2], auth)).status).toBe(400);
      // Not UTF-8: refused, instead of stored with other characters than were sent.
      const text = '{"admin_name":"Ada","settings":{"shared_paths":["caf\u00e9.ts"]}}';
      const latin1 = Uint8Array.from(text, (ch) => ch.charCodeAt(0));
      const sent = { headers: auth, body: latin1 };
      expect((await R.request("POST", "/v1/rooms", sent)).status).toBe(400);
      expect((await post(R, "/v1/rooms", { admin_name: "/etc/passwd" }, auth)).status).toBe(400);
      const big = { admin_name: "Ada", settings: { shared_paths: ["x".repeat(17_000)] } };
      expect(await post(R, "/v1/rooms", big, auth)).toEqual({
        status: 413,
        body: { code: "too_large", message: "request body too large" },
      });
      // The relay picks the room id; a client can't choose or collide with one.
      expect(await post(R, "/v1/rooms", { admin_name: "Ada", room_id: "mine" }, auth)).toEqual({
        status: 400,
        body: { code: "bad_request", message: "invalid create request" },
      });
    });
  });

  describe("join and the WebSocket route", () => {
    it("join gives a token that works for hello", async () => {
      const c = await R.createRoom();
      const j = await R.join(c.room_id, c.invite.code.toLowerCase(), "Bo");
      expect(j).toMatchObject({ status: 200, body: { role: "member", room_id: c.room_id } });
      const bo = new SimAgent(R, c.room_id, String(j.body.token));
      const w = await bo.connect();
      expect(w.member).toEqual({ id: j.body.member_id, role: "member" });
    });

    it("a room's tokens, invites and news are its own", async () => {
      const [one, two] = [await R.createRoom(), await R.createRoom()];
      const ada = new SimAgent(R, one.room_id, one.token);
      const eve = new SimAgent(R, two.room_id, two.token);
      await ada.connect();
      await eve.connect();
      const stray = new SimAgent(R, one.room_id, two.token);
      await expect(stray.connect()).rejects.toThrow("unknown or revoked token");
      expect(await R.join(one.room_id, two.invite.code, "Eve")).toEqual({
        status: 403,
        body: { code: "forbidden", message: "invalid or expired invite" },
      });
      // An admin there is nobody here.
      const revoke = await eve.cmd("member_revoke", { member_id: one.member_id });
      expect(revoke).toMatchObject({ kind: "err", code: "not_found" });
      const before = eve.events.length;
      await ada.ok("lease_acquire", { patterns: ["src/**"], mode: "exclusive" });
      await eve.ok("lease_acquire", { patterns: ["src/**"], mode: "exclusive" });
      await eve.until(() => eve.events.length > before);
      const said = JSON.stringify(eve.events.slice(before));
      expect(eve.types().slice(before)).toEqual(["lease_acquired"]);
      expect(said).not.toContain(ada.agentId ?? "no agent");
    });

    it("refuses unknown rooms without creating any storage", async () => {
      const id = "r_neverexisted";
      expect(await R.join(id, "ABC", "Bo")).toEqual({
        status: 404,
        body: { code: "not_found", message: "no such room" },
      });
      expect(await R.open(id)).toEqual({
        status: 404,
        body: { code: "not_found", message: "no such room" },
      });
      expect(await R.tables(id)).toEqual([]);
    });

    it("everything else is 404, and the socket route needs an upgrade", async () => {
      const c = await R.createRoom();
      for (const [method, path] of [
        ["GET", "/"],
        ["GET", "/v1/rooms"],
        ["GET", `/v1/rooms/${c.room_id}/join`],
        ["POST", `/v1/rooms/${c.room_id}/ws/x`],
        ["POST", "/v1/rooms/bad%20id/join"],
        ["POST", `/v1/rooms/${"x".repeat(80)}/join`],
      ] as const) {
        const res = await R.request(method, path);
        expect(res.status, `${method} ${path}`).toBe(404);
      }
      const res = await R.request("GET", `/v1/rooms/${c.room_id}/ws`);
      expect(res.status).toBe(426);
    });
  });
};
