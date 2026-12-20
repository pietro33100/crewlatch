// SPDX-License-Identifier: Apache-2.0
// The Worker under test: the production Worker and Room, plus TestRoom, which
// is Room with the test's manual clock (same isolate, so the test sets it)
// and smaller snapshot settings so tests reach snapshots and pruning.
import type { EngineOptions } from "../../src/engine/engine.js";
import { Room } from "../../src/index.js";
import { clock } from "./clock.js";

export class TestRoom extends Room {
  protected override now(): number {
    return clock.now();
  }
  protected override options(): EngineOptions {
    return { snapshotEvery: 20, retainEvents: 30, maxWelcomeEvents: 100 };
  }
}
export { default } from "../../src/index.js";
export { Room };
