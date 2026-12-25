// SPDX-License-Identifier: Apache-2.0
// The suite shared with the Cloudflare relay, against the Node one.
import { time } from "../../relay-cloudflare/test/harness/suite/time.js";
import { nodeTarget } from "./target.js";

time(await nodeTarget());
