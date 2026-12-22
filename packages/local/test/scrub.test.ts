// SPDX-License-Identifier: Apache-2.0
// Nothing that names this machine or its user may leave it (DESIGN §12).
import { describe, expect, it } from "vitest";
import { makeScrubber } from "../src/scrub.js";

const leaks = makeScrubber({
  home: "/Users/pat",
  root: "/work/secret-client/app",
  token: "tok_abcdefghijkl",
});

describe("scrubber", () => {
  it.each([
    ["the home directory", "see /Users/pat/notes.md"],
    ["another user's home", "log is in /home/sam/x.log"],
    ["a mac temp path", "wrote /private/tmp/out.txt"],
    ["a Windows path", "open C:\\Users\\pat\\a.ts"],
    ["a Windows path with slashes", "open c:/Users/pat/a.ts"],
    ["a UNC path", "\\\\fileserver\\team\\a.ts"],
    ["a file URL", "file:///etc/hosts"],
    ["the repo's own location", "in /work/secret-client/app/src/a.ts"],
    ["$HOME", "cd $HOME/x"],
    ["%USERPROFILE%", "dir %USERPROFILE%"],
    ["a tilde path", "see ~/projects/x"],
    ["the token", "my token is tok_abcdefghijkl ok"],
    ["an env dump", "PATH=/x\nSHELL=zsh\nEDITOR=vi"],
  ])("refuses %s", (_name, text) => {
    expect(leaks(text)).toBe(true);
    expect(leaks({ payload: { nested: [{ note: text }] } })).toBe(true);
  });

  it.each([
    "src/auth/login.ts is done",
    "GET /api/users returns 200; see https://example.com/docs/a",
    "ratio 3:/4, about ~5 min, and a and/or b",
    "set NODE_ENV=test when running it",
    "app/[id]/page.tsx",
    "http://127.0.0.1:8787/v1",
  ])("lets ordinary text through: %s", (text) => {
    expect(leaks(text)).toBe(false);
  });

  it("checks keys, and copes with odd values", () => {
    expect(leaks({ "/Users/pat/x": 1 })).toBe(true);
    expect(leaks([null, 1, true, undefined, { a: null }])).toBe(false);
    let deep: unknown = "/Users/pat/x";
    for (let i = 0; i < 200; i++) deep = [deep];
    expect(leaks(deep)).toBe(true);
  });

  it("doesn't treat a missing or very short home or token as a match", () => {
    const bare = makeScrubber({ home: "/", root: null, token: "" });
    expect(bare("GET /api/users")).toBe(false);
  });
});
