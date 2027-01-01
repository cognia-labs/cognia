/**
 * What removing a workspace is about to do, read for the confirm.
 *
 * It asks the same functions the removal runs: the contents by the cascade's
 * ownership rules, each schedule by the plan the removal applies. The plan goes
 * back with the confirmation, and a removal whose own plan differs is refused
 * (`WorkspaceSchedulesChangedError`), so nothing happens that was not shown.
 *
 * Every read is a Dexie read: inside a live query the preview follows a
 * conversation, a file or a schedule that changes while the confirm is open.
 */

import { countWorkspaceContents, type WorkspaceContentCounts } from "@/lib/db/project-scope"
import type { ProjectRemovalMode } from "@/lib/db/project-scope"
import { listWorkspaceSessions } from "@/lib/db/sessions"
import { listAutoReplies, listWorkspaceBots } from "./removed-workspace-automation"
import {
  previewWorkspaceSchedules,
  type RemovedWorkspace,
  type ScheduleRebindStep,
} from "./rebind-workspace-schedules"

export interface WorkspaceRemovalPreview {
  projectId: string
  sessionIds: string[]
  contents: WorkspaceContentCounts
  schedules: Record<ProjectRemovalMode, ScheduleRebindStep[]>
  /** Bots that go to Default, in either mode. */
  bots: number
  /** What only the archived workspace keeps from running; it is stopped as it leaves. */
  held: { bots: number; conversations: number }
}

export async function previewWorkspaceRemoval(
  workspace: RemovedWorkspace
): Promise<WorkspaceRemovalPreview> {
  const sessions = (await listWorkspaceSessions(workspace.id)).filter(
    (session) => session.projectId === workspace.id
  )
  const sessionIds = sessions.map((session) => session.id)
  const [contents, schedules, bots, replies] = await Promise.all([
    countWorkspaceContents(workspace.id, sessionIds),
    previewWorkspaceSchedules(workspace, sessionIds),
    listWorkspaceBots(workspace.id),
    workspace.isArchived ? listAutoReplies(sessions) : [],
  ])
  return {
    projectId: workspace.id,
    sessionIds,
    contents,
    schedules,
    bots: bots.length,
    held: {
      bots: workspace.isArchived
        ? bots.filter((bot) => bot.status === "enabled" && !bot.paused).length
        : 0,
      conversations: replies.length,
    },
  }
}
