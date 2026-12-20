// SPDX-License-Identifier: Apache-2.0
import { Room } from "../../src/index.js";
import { clock } from "./clock.js";

export class TestRoom extends Room {
  protected override now(): number {
    return clock.now();
  }
}
export { default } from "../../src/index.js";
export { Room };
