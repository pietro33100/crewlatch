// SPDX-License-Identifier: Apache-2.0
// The manual clock TestRoom reads. Tests and the Durable Object share this
// module: the plugin runs `main` in the tests' isolate.
import { T0 } from "../harness/target.js";

export const clock = {
  t: T0,
  now(): number {
    return this.t;
  },
  set(ms: number): void {
    this.t = ms;
  },
  advance(ms: number): void {
    this.t += ms;
  },
};
