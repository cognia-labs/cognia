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

import { registerNotificationCommand } from "@/lib/notifications/action-registry"
import type { ScheduledTask, UpdateScheduledTaskInput } from "@/types/scheduler"
import type { UpdateTaskOptions } from "./task-scheduler"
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

export interface ScheduledNotificationCommandDeps {
  navigate: (path: string) => void
  /** Defaults to `schedulerDb.getTask`. */
  getTask?: (taskId: string) => Promise<ScheduledTask | null>
  /**
   * Defaults to `useSchedulerStore.getState().updateTask` — the store path so
   * the write goes through the same data-source routing (local vs remote
   * daemon) and list refresh the scheduler page uses.
   */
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
  // Lazy: `stores/scheduler` imports `lib/scheduler`, so a static edge here
  // would cycle the module graph.
  const { useSchedulerStore } = await import("@/stores/scheduler/scheduler-store")
  return useSchedulerStore.getState().updateTask(taskId, input, options)
}

/** Register the scheduler notification commands. Returns the unregister fn. */
export function installScheduledNotificationCommands(
  deps: ScheduledNotificationCommandDeps
): () => void {
  const getTask = deps.getTask ?? defaultGetTask
  const updateTask = deps.updateTask ?? defaultUpdateTask

  const offOpen = registerNotificationCommand(SCHEDULER_OPEN_TASK_COMMAND, (ctx) => {
    const taskId = ctx.args?.taskId
    if (typeof taskId !== "string" || taskId.length === 0) return
    // `itemId` is the record's canonical unifiedId — kind prefix included, so
    // plugin tasks resolve under `plugin:`. Records persisted before the arg
    // existed fall back to `app:`, the dominant kind.
    const itemId =
      typeof ctx.args?.itemId === "string" && parseUnifiedId(ctx.args.itemId)
        ? ctx.args.itemId
        : `app:${taskId}`
    deps.navigate(`/scheduler?item=${encodeURIComponent(itemId)}`)
  })

  const offMute = registerNotificationCommand(SCHEDULED_DUE_MUTE_COMMAND, async (ctx) => {
    const taskId = ctx.args?.taskId
    if (typeof taskId !== "string" || taskId.length === 0) return
    const task = await getTask(taskId)
    if (!task) return
    // `notification` replaces wholesale on update, so merge the existing
    // config rather than writing `{ dueReminder: false }` alone — that would
    // wipe onStart/onComplete/channels.
    // A person tapped the notification's action, so this is their edit.
    await updateTask(
      taskId,
      { notification: { ...task.notification, dueReminder: false } },
      { source: "user" }
    )
  })

  const offRunNow = registerNotificationCommand(SCHEDULER_RUN_NOW_COMMAND, async (ctx) => {
    const taskId = ctx.args?.taskId
    if (typeof taskId !== "string" || taskId.length === 0) return
    const { getTaskScheduler } = await import("./task-scheduler")
    await getTaskScheduler().runTaskNow(taskId)
  })

  const offResume = registerNotificationCommand(SCHEDULER_RESUME_TASK_COMMAND, async (ctx) => {
    const taskId = ctx.args?.taskId
    if (typeof taskId !== "string" || taskId.length === 0) return
    const { getTaskScheduler } = await import("./task-scheduler")
    await getTaskScheduler().resumeTask(taskId)
  })

  const offPause = registerNotificationCommand(SCHEDULER_PAUSE_TASK_COMMAND, async (ctx) => {
    const taskId = ctx.args?.taskId
    if (typeof taskId !== "string" || taskId.length === 0) return
    const { getTaskScheduler } = await import("./task-scheduler")
    await getTaskScheduler().pauseTask(taskId)
  })

  return () => {
    offOpen()
    offMute()
    offRunNow()
    offResume()
    offPause()
  }
}
