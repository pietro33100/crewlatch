// SPDX-License-Identifier: Apache-2.0
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { BadSetting, settings, startProblem } from "../src/main.js";
import { FolderInUse } from "../src/rooms.js";

describe("settings from the environment", () => {
  it("has defaults that only this machine can reach, and nobody can make rooms with", () => {
    for (const env of [{}, { ROOM_CREATE_SECRET: "", CREWLATCH_RELAY_NAMES: "" }]) {
      expect(settings(env)).toEqual({
        dataDir: resolve("crewlatch-relay-data"),
        host: "127.0.0.1",
        port: 8787,
        names: [],
        secret: undefined,
      });
    }
  });

  it("takes them all", () => {
    const env = {
      ROOM_CREATE_SECRET: "s",
      CREWLATCH_RELAY_DATA: join("some", "where"),
      CREWLATCH_RELAY_HOST: "0.0.0.0",
      CREWLATCH_RELAY_PORT: "80",
      CREWLATCH_RELAY_NAMES: "a.example.com, b.example.com c.example.com",
    };
    expect(settings(env)).toEqual({
      dataDir: resolve("some", "where"),
      host: "0.0.0.0",
      port: 80,
      names: ["a.example.com", "b.example.com", "c.example.com"],
      secret: "s",
    });
  });

  it("refuses a secret that no request could carry, instead of refusing every request", () => {
    for (const secret of ["correct horse battery staple", "caf\u00e9", "x".repeat(513)]) {
      expect(() => settings({ ROOM_CREATE_SECRET: secret }), secret).toThrow(BadSetting);
    }
    expect(settings({ ROOM_CREATE_SECRET: "x".repeat(512) }).secret).toHaveLength(512);
  });

  it("refuses a port that isn't one", () => {
    for (const port of ["http", "-1", "65536", "80.5"]) {
      expect(() => settings({ CREWLATCH_RELAY_PORT: port }), port).toThrow(BadSetting);
    }
  });
});

describe("what is said when it can't start", () => {
  it("is in words, and never the error's own text", () => {
    const e = (code?: string) => Object.assign(new Error("/home/ada/secret"), { code });
    expect(startProblem(new FolderInUse("another relay is using this data folder"))).toBe(
      "another relay is using this data folder",
    );
    expect(startProblem(e("EADDRINUSE"))).toBe("that port is taken");
    expect(startProblem(e("EACCES"))).toContain("no permission");
    expect(startProblem(e("EADDRNOTAVAIL"))).toContain("doesn't have that address");
    expect(startProblem(e("EIO"))).toBe("it couldn't start (EIO)");
    expect(startProblem(e())).toBe("it couldn't start (error)");
  });
});
