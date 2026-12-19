// SPDX-License-Identifier: Apache-2.0
// Error codes (ADR 0005, plus idempotency_conflict from ADR 0009). Messages are
// fixed templates: they may name validated ids, never echo free text.

export const ERROR_CODES = [
  "bad_request",
  "unauthorized",
  "forbidden",
  "conflict",
  "not_found",
  "rate_limited",
  "too_large",
  "paused",
  "idempotency_conflict",
  "internal",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface CoreErrorInfo {
  code: ErrorCode;
  message: string;
}

export class CoreError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Throws a CoreError. Handlers use this; apply() turns it into a rejection. */
export function fail(code: ErrorCode, message: string): never {
  throw new CoreError(code, message);
}
