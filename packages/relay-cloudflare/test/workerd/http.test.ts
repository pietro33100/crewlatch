// SPDX-License-Identifier: Apache-2.0
// The Worker's routes: the create secret (fail closed), bodies, ids, 404s.
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../../src/index.js";
import { SimAgent } from "../harness/sim-agent.js";
import { T0 } from "./clock.js";
import { post, workerd as R, SECRET, stub } from "./target.js";

beforeEach(() => R.clock.set(T0));

/** A request as the runtime delivers it to a Worker (cf properties aren't needed here). */
type IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

const refusedCreate = {
  status: 403,
  body: { code: "forbidden", message: "creating a room needs the relay's create secret" },
};

describe("POST /v1/rooms", () => {
  it("needs the create secret as a bearer token", async () => {
    const body = { admin_name: "Ada" };
    expect(await post("/v1/rooms", body)).toEqual(refusedCreate);
    expect(await post("/v1/rooms", body, { Authorization: `Bearer ${SECRET}x` })).toEqual(
      refusedCreate,
    );
    expect(await post("/v1/rooms", body, { Authorization: SECRET })).toEqual(refusedCreate);
    const ok = await post("/v1/rooms", body, { Authorization: `Bearer ${SECRET}` });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ room_id: expect.stringMatching(/^r_/), role: "admin" });
  });

  it("refuses every create when the relay has no secret set", async () => {
    const req = new Request("http://relay.test/v1/rooms", {
      method: "POST",
      headers: { Authorization: "Bearer ", "Content-Type": "application/json" },
      body: JSON.stringify({ admin_name: "Ada" }),
    });
    const { ROOM_CREATE_SECRET: _unset, ...noSecret } = env;
    const res = await worker.fetch(req as IncomingRequest, noSecret);
    expect({ status: res.status, body: await res.json() }).toEqual(refusedCreate);
    const empty = { ...env, ROOM_CREATE_SECRET: "" } as Env;
    const req2 = new Request(req.url, {
      method: "POST",
      headers: { Authorization: "Bearer x" },
      body: "{}",
    });
    expect((await worker.fetch(req2 as IncomingRequest, empty)).status).toBe(403);
  });

  it("checks the body: one JSON object, at most 16 KiB, valid fields", async () => {
    const auth = { Authorization: `Bearer ${SECRET}` };
    expect((await post("/v1/rooms", "not json", auth)).status).toBe(400);
    expect((await post("/v1/rooms", [1, 2], auth)).status).toBe(400);
    expect((await post("/v1/rooms", { admin_name: "/etc/passwd" }, auth)).status).toBe(400);
    const big = { admin_name: "Ada", settings: { shared_paths: ["x".repeat(17_000)] } };
    expect(await post("/v1/rooms", big, auth)).toEqual({
      status: 413,
      body: { code: "too_large", message: "request body too large" },
    });
    // The Worker picks the room id; a client can't choose or collide with one.
    expect(await post("/v1/rooms", { admin_name: "Ada", room_id: "mine" }, auth)).toEqual({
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
    const tables = await runInDurableObject(stub(id), (_i, s) =>
      s.storage.sql.exec("SELECT name FROM sqlite_master").toArray(),
    );
    expect(tables).toEqual([]);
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
      const res = await exports.default.fetch(`http://relay.test${path}`, { method });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    const res = await exports.default.fetch(`http://relay.test/v1/rooms/${c.room_id}/ws`);
    expect(res.status).toBe(426);
  });
});
