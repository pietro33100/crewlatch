// SPDX-License-Identifier: Apache-2.0
// The shared route tests on workerd, and the Worker with an environment of the test's own.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../../src/index.js";
import { http, internalError, refusedCreate } from "../harness/suite/http.js";
import { SECRET, workerd } from "./target.js";

http(workerd);

/** A request as the runtime delivers it to a Worker (cf properties aren't needed here). */
type IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

describe("the Worker's environment", () => {
  it("refuses every create when the relay has no secret set", async () => {
    // A well-formed bearer, even the configured one: only the missing secret refuses it.
    const req = (token: string) =>
      new Request("http://relay.test/v1/rooms", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ admin_name: "Ada" }),
      }) as IncomingRequest;
    const { ROOM_CREATE_SECRET: _unset, ...noSecret } = env;
    for (const e of [noSecret, { ...env, ROOM_CREATE_SECRET: "" } as Env]) {
      for (const token of [SECRET, "x", "undefined"]) {
        const res = await worker.fetch(req(token), e);
        expect({ status: res.status, body: await res.json() }).toEqual(refusedCreate);
      }
    }
    // The same request passes when the secret is set: the refusal above is the unset secret's.
    expect((await worker.fetch(req(SECRET), env)).status).toBe(201);
  });

  it("answers a failed room call with a fixed internal error", async () => {
    const failing = {
      ...env,
      ROOM: {
        getByName: () => ({
          create: () => Promise.reject(new Error("peer text that must not be echoed")),
          join: () => Promise.reject(new Error("peer text that must not be echoed")),
        }),
      },
    } as unknown as Env;
    const call = (path: string, auth: Record<string, string>, body: unknown) =>
      new Request(`http://relay.test${path}`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }) as IncomingRequest;
    for (const req of [
      call("/v1/rooms", { Authorization: `Bearer ${SECRET}` }, { admin_name: "Ada" }),
      call("/v1/rooms/r_aaaaaaaaaaaaaaaa/join", {}, { invite: "x", name: "Bo" }),
    ]) {
      const res = await worker.fetch(req, failing);
      expect({ status: res.status, body: await res.json() }).toEqual(internalError);
    }
  });
});
