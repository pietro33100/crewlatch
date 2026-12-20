// SPDX-License-Identifier: Apache-2.0
// Ids, tokens and invite codes, from the host's random bytes.
// - tokens: 32 bytes, base64url without padding (43 characters);
// - invite codes: 16 bytes in Crockford base32 (26 characters), typed by humans;
// - ids: a one-letter prefix and 10 bytes in lowercase base32 (`a_…`, `m_…`, `i_…`).

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Crockford base32, most significant bits first, the last group zero-padded. */
export const base32 = (bytes: Uint8Array): string => {
  let out = "";
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += CROCKFORD[(acc >>> bits) & 31];
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += CROCKFORD[(acc << (5 - bits)) & 31];
  return out;
};

export const base64url = (bytes: Uint8Array): string => {
  let out = "";
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      out += B64URL[(acc >>> bits) & 63];
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += B64URL[(acc << (6 - bits)) & 63];
  return out;
};

export type IdPrefix = "a" | "m" | "i" | "r";

export const newId = (random: (n: number) => Uint8Array, prefix: IdPrefix): string =>
  `${prefix}_${base32(random(10)).toLowerCase()}`;

export const newToken = (random: (n: number) => Uint8Array): string => base64url(random(32));

export const newInviteCode = (random: (n: number) => Uint8Array): string => base32(random(16));

/**
 * A typed invite code, normalized: case, spaces and dashes are ignored, and
 * Crockford's look-alikes are read as digits (O → 0; I, L → 1).
 */
export const normalizeInvite = (typed: string): string =>
  typed
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
