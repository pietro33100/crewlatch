// SPDX-License-Identifier: Apache-2.0
// The relay's room-creation secret (decision Q2: fail closed). The Worker
// checks `Authorization: Bearer <ROOM_CREATE_SECRET>` with this before it
// forwards a create to the room.

/** Compares two strings of equal length without stopping at the first difference. */
export const sameDigest = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

/** What a create secret can be: anything else doesn't fit in the header. */
export const SECRET = /^[\x21-\x7e]{1,512}$/;

/** The credential of an `Authorization: Bearer …` header, or null. */
export const bearer = (header: string | null): string | null => {
  const m = header === null ? null : /^Bearer ([\x21-\x7e]{1,512})$/.exec(header);
  return m === null ? null : (m[1] as string);
};

/**
 * True when `given` equals the configured secret. An unset or empty secret
 * refuses everything. Both sides are hashed first, so the comparison takes the
 * same time whatever the lengths.
 */
export const secretMatches = async (
  sha256: (text: string) => Promise<string>,
  given: string | null,
  expected: string | undefined,
): Promise<boolean> => {
  if (expected === undefined || expected === "" || given === null) return false;
  const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
  return sameDigest(a, b);
};
