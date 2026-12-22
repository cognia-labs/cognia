import type { IssueActor } from "@cognia/plugin-contract/types/issues/index"

/** The actor a platform-owned rule acts as. An id-less agent, never a person. */
export const SYSTEM_WAKEUP_ACTOR: IssueActor = { kind: "agent", label: "issue-wakeup" }

/**
 * Who the trail names for what a wakeup's dispatch did by itself: the rule,
 * never the person who once wrote it. The run row keeps its author as `by`,
 * whose authority it runs under; the trail says who acted, and nobody did.
 */
export function wakeupTrailActor(taskId: string): IssueActor {
  return { ...SYSTEM_WAKEUP_ACTOR, id: taskId }
}
