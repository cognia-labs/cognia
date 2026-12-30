/**
 * Scheduled messages (`im-push`) whose connection was removed. They name a chat,
 * not a connection, so the `connection:*` sweep does not see them, and each run
 * would fail for want of a target. The text is a person's own, so the task is
 * paused with the reason instead of deleted.
 */

import type { ScheduledTask } from "@/types/scheduler"
import { captureDatabaseScope } from "@/lib/db/schema"
import { taskActionTarget, type TaskActionTarget } from "./task-revision"
import { CONNECTION_REMOVED_ERROR } from "./attention"
import { schedulerDb } from "./scheduler-db"

function chatOf(task: ScheduledTask): string {
  const key = task.payload?.conversationKey
  return typeof key === "string" ? key.trim() : ""
}

export function removedChatPause(task: ScheduledTask, key: string): Partial<ScheduledTask> | null {
  if (task.type !== "im-push" || task.status !== "active" || chatOf(task) !== key) return null
  return {
    lastTerminalReason: "auto-paused",
    lastTerminalAt: new Date(),
    lastError: CONNECTION_REMOVED_ERROR,
  }
}

/**
 * Pause every scheduled message to a chat whose key starts with
 * `conversationKeyPrefix`. Returns the ids of the paused tasks.
 */
export async function pauseImPushTasksOf(
  conversationKeyPrefix: string,
  port: {
    pauseTask(
      taskId: string,
      condition: TaskActionTarget & { removedConversationKey: string }
    ): Promise<boolean>
  },
  scope = captureDatabaseScope()
): Promise<string[]> {
  scope.assertActive()
  const home = schedulerDb.pinned(scope.databaseName, scope.databaseEpoch)
  const paused: string[] = []
  for (const task of await home.getTasksByType("im-push")) {
    scope.assertActive()
    const key = chatOf(task)
    if (!key.startsWith(conversationKeyPrefix)) continue
    if (await port.pauseTask(task.id, { ...taskActionTarget(task), removedConversationKey: key }))
      paused.push(task.id)
  }
  scope.assertActive()
  return paused
}
