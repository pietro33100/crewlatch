// SPDX-License-Identifier: Apache-2.0
// The create secret (decision Q2: fail closed) and the id, token and invite encodings.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bearer, sameDigest, secretMatches } from "../../src/engine/auth.js";
import {
  base32,
  base64url,
  newId,
  newInviteCode,
  newToken,
  normalizeInvite,
} from "../../src/engine/ids.js";

const sha256 = async (t: string): Promise<string> =>
  Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t))).toString("hex");

describe("the create secret", () => {
  it("accepts only the configured secret, and refuses everything when none is set", async () => {
    expect(await secretMatches(sha256, "s3cret-value", "s3cret-value")).toBe(true);
    expect(await secretMatches(sha256, "s3cret-valuf", "s3cret-value")).toBe(false);
    expect(await secretMatches(sha256, "s3cret", "s3cret-value")).toBe(false);
    expect(await secretMatches(sha256, null, "s3cret-value")).toBe(false);
    expect(await secretMatches(sha256, "anything", undefined)).toBe(false);
    expect(await secretMatches(sha256, "", "")).toBe(false);
  });

  it("reads a bearer credential, and nothing else", () => {
    expect(bearer("Bearer abc.DEF-123")).toBe("abc.DEF-123");
    for (const h of [
      null,
      "",
      "Bearer",
      "Bearer ",
      "bearer abc",
      "Basic abc",
      "Bearer a b",
      "Bearer é",
    ]) {
      expect(bearer(h)).toBeNull();
    }
    expect(bearer(`Bearer ${"x".repeat(513)}`)).toBeNull();
  });

  it("compares digests in full", () => {
    expect(sameDigest("abcd", "abcd")).toBe(true);
    expect(sameDigest("abcd", "abce")).toBe(false);
    expect(sameDigest("abcd", "abc")).toBe(false);
  });
});

describe("encodings", () => {
  it("base64url matches Node's, without padding", async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ maxLength: 64 }), (b) => {
        expect(base64url(b)).toBe(Buffer.from(b).toString("base64url"));
      }),
    );
  });

  it("base32 is Crockford's, most significant bits first", () => {
    expect(base32(new Uint8Array([]))).toBe("");
    expect(base32(new Uint8Array([0xff]))).toBe("ZW");
    expect(base32(new Uint8Array([0, 0, 0, 0, 0]))).toBe("00000000");
    // "f" = 0x66 = 01100 110(00): "CR" (C = 12, R = 24 in Crockford's alphabet).
    expect(base32(new TextEncoder().encode("f"))).toBe("CR");
    expect(base32(new Uint8Array(16).fill(0xff))).toMatch(/^Z{25}W$/);
  });

  it("tokens, codes and ids have their documented shapes", () => {
    let seed = 1;
    const next = () => {
      seed = (seed * 75) % 65537;
      return seed & 0xff;
    };
    const rnd = (n: number) => Uint8Array.from({ length: n }, next);
    expect(newToken(rnd)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newInviteCode(rnd)).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    for (const p of ["a", "m", "i", "r"] as const) {
      expect(newId(rnd, p)).toMatch(new RegExp(`^${p}_[0-9a-hjkmnp-tv-z]{16}$`));
    }
  });

  it("a typed invite code ignores case, separators and look-alikes", () => {
    expect(normalizeInvite(" abcd-efgh 1234 ")).toBe("ABCDEFGH1234");
    expect(normalizeInvite("o0-iI-lL")).toBe("001111");
    expect(normalizeInvite("---")).toBe("");
  });
});
