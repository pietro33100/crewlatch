#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// The command as npm starts it (`npx crewlatch`). The shell script next to it
// is for the Bash tool: npm links to its commands, and the script can't find
// dist/ through a link. In syntax that an old Node can read, to say it's too old.
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 24 || (major === 24 && minor < 15)) {
  console.error(`crewlatch needs Node 24.15.0 or newer, and this is ${process.versions.node}.`);
  process.exitCode = 1;
} else {
  await import("../dist/cli.js");
}
