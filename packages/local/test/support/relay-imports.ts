// SPDX-License-Identifier: Apache-2.0
// The one place local's tests reach into the relay package's test support.
export type { FakeConn as EngineRelayConn } from "../../../relay-cloudflare/test/support/node-host.js";
export { T0, TestRelay, task } from "../../../relay-cloudflare/test/support/relay.js";
