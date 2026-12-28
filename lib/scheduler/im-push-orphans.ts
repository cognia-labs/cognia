/**
 * Scheduled messages (`im-push`) whose connection was removed. They name a chat,
 * not a connection, so the `connection:*` sweep does not see them, and each run
 * would fail for want of a target. The text is a person's own, so the task is
 * paused with the reason instead of deleted.
 */

import type { ScheduledTask } from "@/types/scheduler"
import { CONNECTION_REMOVED_ERROR } from "./attention"
import { schedulerDb } from "./scheduler-db"

const chatOf = (task: ScheduledTask): string => {
  const key = (task.payload as { conversationKey?: unknown } | undefined)?.conversationKey
  return typeof key === "string" ? key.trim() : ""
}

/**
 * Pause every scheduled message to a chat whose key starts with
 * `conversationKeyPrefix`. Returns the ids of the paused tasks.
 */
export async function pauseImPushTasksOf(
  conversationKeyPrefix: string,
  port: { pauseTask(taskId: string): Promise<boolean> }
): Promise<string[]> {
  const paused: string[] = []
  for (const task of await schedulerDb.getTasksByType("im-push")) {
    if (!chatOf(task).startsWith(conversationKeyPrefix)) continue
    if (!(await port.pauseTask(task.id))) continue
    await schedulerDb.mutateTask(task.id, ({ status }) =>
      status === "paused"
        ? {
            lastTerminalReason: "auto-paused",
            lastTerminalAt: new Date(),
            lastError: CONNECTION_REMOVED_ERROR,
          }
        : null
    )
    paused.push(task.id)
  }
  return paused
}
