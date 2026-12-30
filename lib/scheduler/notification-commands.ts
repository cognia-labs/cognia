// Notification command handlers for scheduler-produced notifications
// (ADR-0042 action registry). `NotificationAction`s persist a command key plus
// serializable args; this module binds those keys to real work — navigation
// for `scheduler.open-task`, and writing `notification.dueReminder = false`
// for `scheduled-due.mute` (the flag `usePetScheduledReminder` checks before
// reminding again).
//
// Install once from a React root (`SchedulerInitializer`) so `navigate` can
// be the App Router's `router.push`; the module itself stays i18n-free and
// dependency-injected for tests, matching `installSiteNotificationCommands`.

import { nanoid } from "nanoid"
import {
  registerNotificationCommand,
  type NotificationCommandRefusal,
  type NotificationCommandRefusalReason,
} from "@/lib/notifications/action-registry"
import { captureDatabaseScope } from "@/lib/db/schema"
import type { ScheduledTask, UpdateScheduledTaskInput } from "@/types/scheduler"
import type { UpdateTaskOptions } from "./task-scheduler"
import { taskActionTarget, taskOccurrenceTarget } from "./task-revision"
import { manualRunException } from "./sources/app-task-mapper"
import { parseUnifiedId } from "@/types/scheduler/unified"

/** Open the task's detail pane — `/scheduler?item=` is the selection address. */
export const SCHEDULER_OPEN_TASK_COMMAND = "scheduler.open-task"

/** Mute the pet's due reminder for one task (the toast's "Mute" action). */
export const SCHEDULED_DUE_MUTE_COMMAND = "scheduled-due.mute"

/** Run one scheduled task immediately from a notification / IM card button. */
export const SCHEDULER_RUN_NOW_COMMAND = "scheduler.run-now"

/** Resume a paused / auto-paused task and clear consecutive failure counters. */
export const SCHEDULER_RESUME_TASK_COMMAND = "scheduler.resume-task"

/** Pause an active scheduled task from a notification / IM card button. */
export const SCHEDULER_PAUSE_TASK_COMMAND = "scheduler.pause-task"

type ActionTask = Pick<ScheduledTask, "id" | "createdAt" | "definitionRevision">

export function scheduledActionTarget(task: ActionTask) {
  return {
    taskId: task.id,
    createdAt: task.createdAt.toISOString(),
    definitionRevision: task.definitionRevision ?? null,
  }
}

export function matchesScheduledActionTarget(task: ActionTask, args?: Record<string, unknown>) {
  const target = scheduledActionTarget(task)
  return (
    args?.taskId === target.taskId &&
    args.createdAt === target.createdAt &&
    args.definitionRevision === target.definitionRevision
  )
}

export function scheduledActionArgs(task: ActionTask) {
  return {
    ...scheduledActionTarget(task),
    namespaceId: captureDatabaseScope().databaseName,
    actionRevision: nanoid(),
  }
}

export interface ScheduledNotificationCommandDeps {
  navigate: (path: string) => void
  /** Defaults to `schedulerDb.getTask`. */
  getTask?: (taskId: string) => Promise<ScheduledTask | null>
  /** Commands belong to the scheduler that produced the local card. */
  updateTask?: (
    taskId: string,
    input: UpdateScheduledTaskInput,
    options?: UpdateTaskOptions
  ) => Promise<ScheduledTask | null>
}

async function defaultGetTask(taskId: string): Promise<ScheduledTask | null> {
  const { schedulerDb } = await import("@/lib/scheduler/scheduler-db")
  return schedulerDb.getTask(taskId)
}

async function defaultUpdateTask(
  taskId: string,
  input: UpdateScheduledTaskInput,
  options?: UpdateTaskOptions
): Promise<ScheduledTask | null> {
  const scope = captureDatabaseScope()
  const { getTaskScheduler } = await import("./task-scheduler")
  scope.assertActive()
  return getTaskScheduler().updateTask(taskId, input, options)
}

/** Register the scheduler notification commands. Returns the unregister fn. */
export function installScheduledNotificationCommands(
  deps: ScheduledNotificationCommandDeps
): () => void {
  const getTask = deps.getTask ?? defaultGetTask
  const updateTask = deps.updateTask ?? defaultUpdateTask
  const refused = (reason: NotificationCommandRefusalReason): NotificationCommandRefusal => ({
    ok: false,
    reason,
  })

  const offOpen = registerNotificationCommand(SCHEDULER_OPEN_TASK_COMMAND, (ctx) => {
    const taskId = ctx.args?.taskId
    if (typeof taskId !== "string" || taskId.length === 0) return refused("gone")
    // `itemId` is the record's canonical unifiedId — kind prefix included, so
    // plugin tasks resolve under `plugin:`. Records persisted before the arg
    // existed fall back to `app:`, the dominant kind.
    const itemId =
      typeof ctx.args?.itemId === "string" && parseUnifiedId(ctx.args.itemId)
        ? ctx.args.itemId
        : `app:${taskId}`
    deps.navigate(`/scheduler?item=${encodeURIComponent(itemId)}`)
  })

  function taskAction(command: string, action: "mute" | "pause" | "resume" | "run") {
    return registerNotificationCommand(command, async (ctx) => {
      const taskId = ctx.args?.taskId
      if (typeof taskId !== "string" || !taskId) return refused("gone")
      const scope = captureDatabaseScope()
      const task = await getTask(taskId)
      if (!task) return refused("gone")
      scope.assertActive()
      const expected = taskActionTarget(task)
      if (
        task.status === "expired" ||
        task.status === "disabled" ||
        ctx.args?.namespaceId !== scope.databaseName ||
        !matchesScheduledActionTarget(task, ctx.args)
      )
        return refused("expired")
      if (action === "mute") {
        if (task.notification.dueReminder === false) return refused("already-handled")
        return (await updateTask(
          taskId,
          { notification: { dueReminder: false } },
          { source: "user", ...expected }
        ))
          ? true
          : refused("gone")
      }
      if (
        (action === "pause" && task.status === "paused") ||
        (action === "resume" && task.status !== "paused")
      )
        return refused("already-handled")
      const { getTaskScheduler } = await import("./task-scheduler")
      scope.assertActive()
      if (action === "run" && manualRunException(task, Date.now())) return refused("expired")
      const scheduler = getTaskScheduler()
      const result =
        action === "pause"
          ? await scheduler.pauseTask(taskId, expected)
          : action === "resume"
            ? await scheduler.resumeTask(taskId, expected)
            : await scheduler.runTaskNow(taskId, {
                ...taskOccurrenceTarget(task),
                expectedManualException: null,
              })
      if (result === true) return true
      if (result && result.status !== "skipped")
        return result.status !== "failed" && result.status !== "cancelled"
      scope.assertActive()
      return refused((await getTask(taskId)) ? "already-handled" : "gone")
    })
  }
  const offMute = taskAction(SCHEDULED_DUE_MUTE_COMMAND, "mute")
  const offRunNow = taskAction(SCHEDULER_RUN_NOW_COMMAND, "run")
  const offResume = taskAction(SCHEDULER_RESUME_TASK_COMMAND, "resume")
  const offPause = taskAction(SCHEDULER_PAUSE_TASK_COMMAND, "pause")
  return () => {
    offOpen()
    offMute()
    offRunNow()
    offResume()
    offPause()
  }
}
