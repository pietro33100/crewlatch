// SPDX-License-Identifier: Apache-2.0
// The suite shared with the Cloudflare relay, against the Node one.
import { http } from "../../relay-cloudflare/test/harness/suite/http.js";
import { nodeTarget } from "./target.js";

http(await nodeTarget());
