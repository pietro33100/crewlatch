// SPDX-License-Identifier: Apache-2.0
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { agentName } from "../src/index.js";
import { numRuns } from "./helpers.js";

describe("agentName", () => {
  it("is a deterministic adjective-noun", () => {
    const n = agentName("agent-123", new Set());
    expect(n).toMatch(/^[a-z]+-[a-z]+(-\d+)?$/);
    expect(agentName("agent-123", new Set())).toBe(n);
  });

  it("never returns a taken name", async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.string({ minLength: 1, maxLength: 12 }), { maxLength: 60 }),
        (ids) => {
          const taken = new Set<string>();
          for (const id of ids) {
            const n = agentName(id, taken);
            expect(taken.has(n)).toBe(false);
            taken.add(n);
          }
        },
      ),
      { numRuns: numRuns() },
    );
  });

  it("falls back to a numbered suffix when every word pair is taken", () => {
    const taken = new Set<string>();
    for (let i = 0; i < 5000; i++) taken.add(agentName(`x${i}`, taken));
    expect(taken.size).toBe(5000);
    expect([...taken].some((n) => /-\d+$/.test(n))).toBe(true);
  });
});
