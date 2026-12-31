import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import type { AgentTask } from "@/types/agent/agent-task"

/**
 * Whether a start of the task waits for a slot or has begun. One that waited
 * while the app was closed for long is dropped, and leaves neither.
 */
export async function hasOutstandingStart(task: Pick<AgentTask, "scheduledTaskId">) {
  const id = task.scheduledTaskId
  if (!id) return false
  // In this order: a start leaves the queue in the write that makes it live.
  if ((await schedulerDb.getWaitingStarts([id])).size) return true
  return (await schedulerDb.listLiveTaskExecutionIds(id)).length > 0
}
