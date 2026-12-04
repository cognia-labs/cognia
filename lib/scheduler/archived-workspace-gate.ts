/**
 * A scheduled task whose workspace is archived starts no new run (F02).
 *
 * The workspace a run belongs to is any of the three a task can name: the
 * task's own binding (`projectId`), the execution context its payload pins,
 * and the workspace of the conversation it posts into. Any of them archived
 * refuses the start, recorded as a skipped run (`workspace-archived`), never a
 * failure: a failure would count toward auto-pause, and a task auto-paused
 * while its workspace was archived would stay paused after the workspace is
 * restored. Restoring is all it takes to run again.
 *
 * A read that fails lets the run go on: the executor resolves the same
 * workspace again and gates it (missing, Workspace Trust) on its own.
 */

import type { ScheduledTask } from "@/types/scheduler"
import { getDb } from "@/lib/db/schema"
import { loggers } from "@cognia/logging"
import {
  archivedWorkspaceRunMessage,
  findArchivedWorkspace,
  type ArchivedWorkspace,
} from "@/lib/workspace/archived-workspace"

const log = loggers.scheduler

/** The terminal reason a refused start records. */
export const WORKSPACE_ARCHIVED_TERMINAL_REASON = "workspace-archived"

function fieldOf(value: unknown, key: string): unknown {
  return value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined
}

function stringField(value: unknown, key: string): string | undefined {
  const field = fieldOf(value, key)
  return typeof field === "string" && field ? field : undefined
}

/**
 * Whether the task names any workspace at all, answered without a read: most
 * tasks name none, and their starts should not wait on Dexie for nothing.
 */
export function taskNamesWorkspace(task: Pick<ScheduledTask, "projectId" | "payload">): boolean {
  return Boolean(
    task.projectId ||
    stringField(fieldOf(task.payload, "executionContext"), "projectId") ||
    stringField(task.payload, "sessionId")
  )
}

/** The workspace ids a task's run would work in. */
export async function taskWorkspaceIds(
  task: Pick<ScheduledTask, "projectId" | "payload">
): Promise<string[]> {
  const ids = [task.projectId, stringField(fieldOf(task.payload, "executionContext"), "projectId")]
  const sessionId = stringField(task.payload, "sessionId")
  if (sessionId) ids.push((await getDb().sessions.get(sessionId))?.projectId)
  return ids.filter((id): id is string => Boolean(id))
}

/** The archived workspace that refuses this task's start, or `null`. */
export async function archivedWorkspaceOfTask(
  task: Pick<ScheduledTask, "id" | "projectId" | "payload">
): Promise<ArchivedWorkspace | null> {
  try {
    return await findArchivedWorkspace(await taskWorkspaceIds(task))
  } catch (error) {
    log.warn("Scheduler: reading the task's workspace for the archive gate failed", {
      taskId: task.id,
      error: String(error),
    })
    return null
  }
}

/** The skipped run's message. */
export function archivedWorkspaceSkipMessage(workspace: ArchivedWorkspace): string {
  return `Skipped: ${archivedWorkspaceRunMessage(workspace)}`
}
