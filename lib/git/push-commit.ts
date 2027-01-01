/** Push one branch, and only the commit that is meant. */

import { gitPush, gitPushTarget } from "@/lib/git/commands"
import type {
  GitErrorPayload,
  GitPushResult,
  GitPushTarget,
} from "@cognia/plugin-contract/types/git/index"

export interface PushCommitOptions {
  branch?: string
  setUpstream?: boolean
  forceWithLease?: boolean
  /** Push only while the branch is still at this commit. */
  source?: string
  /** What a person was shown and confirmed. */
  target?: GitPushTarget
  operationId?: string
}

/** Throws `targetChanged` when the branch is at another commit than `source`. */
export async function pushCommit(
  root: string,
  { branch, setUpstream, forceWithLease, source, target: confirmed, operationId }: PushCommitOptions
): Promise<GitPushResult> {
  let target = confirmed
  if (source && !target) {
    target = await gitPushTarget(root, { branch, setUpstream })
    if (target.sourceOid !== source) throw { kind: "targetChanged" } satisfies GitErrorPayload
  }
  return gitPush(root, { branch, setUpstream, forceWithLease, target, operationId })
}
