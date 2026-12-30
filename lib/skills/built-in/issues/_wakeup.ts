/**
 * Shared lookup for the `issue.wakeup_*` verbs that act on an existing rule:
 * the id names a wakeup, and that wakeup's issue is in this session's
 * workspace. Identifiers are unique across workspaces and wakeup ids are
 * opaque, so without the scope check an id from another workspace would let a
 * conversation pause or delete rules it cannot see.
 */

import { taskActionTarget } from "@/lib/scheduler/task-revision"
import type { BuiltInSkillContext } from "../types"
import { captureScheduleScope, resolveTaskWrite } from "../scheduler/_core"
import { resolveWorkspaceId } from "./_core"

export async function resolveWakeupInWorkspace(wakeupId: string, ctx: BuiltInSkillContext) {
  const scope = captureScheduleScope(ctx)
  const [{ getIssueWakeup }, { readWakeupPayload }, { getIssue }] = await Promise.all([
    import("@/lib/issues/wakeups/service"),
    import("@/lib/issues/wakeups/model"),
    import("@/lib/db/issues"),
  ])
  scope.assertActive()
  const task = await getIssueWakeup(wakeupId)
  if (!task) throw new Error(`No issue wakeup ${wakeupId}. Use issue_wakeup_list first.`)
  scope.assertActive()
  const payload = readWakeupPayload(task.payload)!
  const issue = await getIssue(payload.issueId)
  const workspaceId = await resolveWorkspaceId(ctx)
  scope.assertActive()
  if (!issue || issue.projectId !== workspaceId) {
    throw new Error(`Issue wakeup ${wakeupId} belongs to another workspace`)
  }
  const expected = taskActionTarget(task)
  const confirmation = scope.confirmation(task.id, expected, issue.id, issue.createdAt, workspaceId)
  return { task, issue, expected, confirmation, scope }
}

export async function preflightWakeupWrite(
  { wakeupId }: { wakeupId: string },
  ctx: BuiltInSkillContext
) {
  const { scope, confirmation } = await resolveWakeupInWorkspace(wakeupId, ctx)
  await resolveTaskWrite(ctx, "issue-wakeup", "mutate")
  scope.assertActive()
  return confirmation
}
