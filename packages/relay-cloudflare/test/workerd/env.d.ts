// SPDX-License-Identifier: Apache-2.0
declare namespace Cloudflare {
  interface Env {
    ROOM_PROD: DurableObjectNamespace<import("../../src/index").Room>;
  }
}
