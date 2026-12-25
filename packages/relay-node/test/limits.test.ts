// SPDX-License-Identifier: Apache-2.0
// The suite shared with the Cloudflare relay, against the Node one.
import { limits } from "../../relay-cloudflare/test/harness/suite/limits.js";
import { nodeTarget } from "./target.js";

limits(await nodeTarget());
