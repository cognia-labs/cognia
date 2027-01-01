/**
 * What the person was looking at, in the form the Host checks it in.
 *
 * A confirmation is about one branch at one commit. Anything else may have
 * moved either of them in the meantime, and the Host refuses with
 * `targetChanged` rather than act on what is there now.
 */

import type { GitHeadExpectation, GitStatus } from "@cognia/plugin-contract/types/git/index"

export function expectedHead(status: GitStatus | null): GitHeadExpectation | undefined {
  if (!status || status.headOid === undefined) return undefined
  return { branch: status.branch, head: status.headOid }
}
