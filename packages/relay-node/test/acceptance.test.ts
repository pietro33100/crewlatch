// SPDX-License-Identifier: Apache-2.0
// The suite shared with the Cloudflare relay, against the Node one.
import { acceptance } from "../../relay-cloudflare/test/harness/suite/acceptance.js";
import { nodeTarget } from "./target.js";

acceptance(await nodeTarget());
