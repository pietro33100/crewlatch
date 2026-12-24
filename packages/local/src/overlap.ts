// SPDX-License-Identifier: Apache-2.0
// Which merged files a task's branch changes as well (spec §9, A20). The relay
// tells whoever leases them; what is on a branch only its own machine knows.
import { isBranchName } from "./git.js";
import { runGit } from "./git-run.js";

const MS = 5_000;

export const branchOverlap = async (
  root: string,
  integration: string,
  branch: string,
  merged: ReadonlySet<string>,
): Promise<string[]> => {
  if (!isBranchName(integration) || !isBranchName(branch)) return [];
  // From where the branch left, so what it took over from there doesn't count.
  const since = `refs/remotes/origin/${integration}...refs/heads/${branch}`;
  const args = ["diff", "--name-only", "--no-renames", "-z", since, "--"];
  const r = await runGit(root, args, { ms: MS });
  return r.ok ? r.out.split("\0").filter((f) => merged.has(f)) : [];
};
