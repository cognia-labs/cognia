/**
 * Subsystem-owned schedule lifecycle. Storage-only bridges cannot arm a clock.
 * Shared here by cron bridges and maintenance installers; notification policy
 * stays in the pure maintenance classifier used by notification producers.
 */
import type {
  CreateScheduledTaskInput,
  ScheduledTask,
  UpdateScheduledTaskInput,
} from "@/types/scheduler"
import type { LocalPersonRun } from "@/lib/execution/acting-authority"
import type { TaskSchedulerImpl } from "./task-scheduler"
import { SchedulerError } from "./errors"
import { taskActionTarget } from "./task-revision"
import {
  isSilentMaintenanceType,
  maintenanceNotificationPatch,
  SILENT_MAINTENANCE_NOTIFICATION,
  isRetiredMaintenanceTask,
  RETIRED_MAINTENANCE_TAG,
} from "./maintenance-tasks"

type Scheduler = Pick<TaskSchedulerImpl, "getAllTasks" | "createTask" | "updateTask">
/** Whether the local person is saving the settings the task comes from (`local-authorization.ts`). */
type ManagedTaskOptions = { localAuthorization?: LocalPersonRun }
type Install = { isCurrent: () => boolean; done: Promise<void> }
type MaintenanceReview = {
  tasks: readonly ScheduledTask[]
  configPatch: (config: ScheduledTask["config"]) => CreateScheduledTaskInput["config"]
}
const installs = new WeakMap<Scheduler, Map<string, Install>>()

function eligible(task: ScheduledTask, type: string): boolean {
  return (
    task.type === type &&
    task.owner?.kind !== "remote-host" &&
    (!task.createdBy || task.createdBy.kind === "user") &&
    !isRetiredMaintenanceTask(task)
  )
}

function identityCollision(taskId: string): SchedulerError {
  return new SchedulerError(
    "MAINTENANCE_IDENTITY_COLLISION",
    "Managed task changed or its identity is occupied",
    {
      taskId,
    }
  )
}

function managedTarget(task: ScheduledTask, type: ScheduledTask["type"]) {
  if (!eligible(task, type)) throw identityCollision(task.id)
  return taskActionTarget(task)
}

export async function deleteManagedTask(
  scheduler: Pick<TaskSchedulerImpl, "deleteTask">,
  task: ScheduledTask,
  type: ScheduledTask["type"]
): Promise<void> {
  const deleted = await scheduler.deleteTask(task.id, managedTarget(task, type))
  if (!deleted) throw identityCollision(task.id)
}

export async function updateManagedTask(
  scheduler: Pick<TaskSchedulerImpl, "updateTask">,
  task: ScheduledTask,
  type: ScheduledTask["type"],
  patch: UpdateScheduledTaskInput,
  options: ManagedTaskOptions = {}
): Promise<ScheduledTask> {
  const updated = await scheduler.updateTask(task.id, patch, {
    ...managedTarget(task, type),
    ...options,
  })
  if (!updated) throw identityCollision(task.id)
  return updated
}

/** Save settings immediately into the live clock, retaining history and manual pauses. */
export async function saveManagedTask(
  scheduler: Scheduler,
  next: ScheduledTask,
  existing: ScheduledTask | null,
  options: ManagedTaskOptions = {}
): Promise<ScheduledTask> {
  if (!existing) return scheduler.createTask(next, options)
  return updateManagedTask(
    scheduler,
    existing,
    next.type,
    {
      name: next.name,
      description: next.description,
      trigger: next.trigger,
      payload: next.payload,
      config: next.config,
      clearFields:
        existing.config?.stopCondition && !next.config.stopCondition
          ? ["config.stopCondition"]
          : undefined,
      notification: next.notification,
      tags: next.tags,
    },
    options
  )
}

/** One local singleton per type. Retired duplicates retain their executions. */
export function ensureMaintenanceSchedule(
  scheduler: Scheduler,
  draft: CreateScheduledTaskInput,
  isCurrent: () => boolean = () => true,
  review?: MaintenanceReview
): Promise<void> {
  if (!isCurrent()) return Promise.resolve()
  let pending = installs.get(scheduler)
  if (!pending) installs.set(scheduler, (pending = new Map()))
  const current = pending.get(draft.type)
  if (current?.isCurrent()) return current.done
  const done = reconcileMaintenanceSchedule(scheduler, draft, isCurrent, review).finally(() => {
    if (pending.get(draft.type)?.done === done) pending.delete(draft.type)
  })
  pending.set(draft.type, { isCurrent, done })
  return done
}

async function reconcileMaintenanceSchedule(
  scheduler: Scheduler,
  draft: CreateScheduledTaskInput,
  isCurrent: () => boolean,
  review?: MaintenanceReview
): Promise<void> {
  const all = review?.tasks ?? (await scheduler.getAllTasks())
  if (!isCurrent()) return
  const id = `system:${draft.type}`
  const reserved = all.find((task) => task.id === id)
  if (reserved && !eligible(reserved, draft.type)) {
    throw identityCollision(id)
  }
  const rows = all
    .filter((task) => eligible(task, draft.type))
    .sort((a, b) => {
      // A manual pause wins over an accidentally duplicated active row.
      const inactive = Number(a.status === "active") - Number(b.status === "active")
      return inactive || a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id)
    })
  const [canonical, ...duplicates] = rows
  if (!canonical) {
    try {
      await scheduler.createTask({ ...draft, id, notification: SILENT_MAINTENANCE_NOTIFICATION })
    } catch (error) {
      // A second window may have won the unique primary-key insert. Other
      // failures (including a failed arm after insert) must remain visible.
      if (!(error instanceof Error) || error.name !== "ConstraintError") throw error
      if (!isCurrent()) return
      const winner = (await scheduler.getAllTasks()).find((task) => task.id === id)
      if (!isCurrent()) return
      if (!winner) throw error
      await scheduler.updateTask(id, {}, managedTarget(winner, draft.type))
    }
    return
  }
  const notification = maintenanceNotificationPatch(canonical.notification)
  const config = review?.configPatch(canonical.config)
  if (notification || config) {
    const repaired = await scheduler.updateTask(
      canonical.id,
      { ...(notification && { notification }), ...(config && { config }) },
      taskActionTarget(canonical)
    )
    if (!repaired) return
  }
  for (const duplicate of duplicates) {
    if (!isCurrent()) return
    await scheduler.updateTask(
      duplicate.id,
      {
        status: "disabled",
        notification: SILENT_MAINTENANCE_NOTIFICATION,
        tags: [...(duplicate.tags ?? []), RETIRED_MAINTENANCE_TAG, `duplicate-of:${canonical.id}`],
      },
      taskActionTarget(duplicate)
    )
  }
}

/** Adopt old default-toast rows too, including adapter schedules not reinstalled on this boot. */
export async function reconcileMaintenanceNotifications(
  scheduler: Scheduler,
  isCurrent: () => boolean = () => true
): Promise<void> {
  for (const task of await scheduler.getAllTasks()) {
    if (!isCurrent()) return
    if (task.owner?.kind === "remote-host") continue
    if (!isSilentMaintenanceType(task.type)) continue
    const patch = maintenanceNotificationPatch(task.notification)
    if (patch) await scheduler.updateTask(task.id, { notification: patch }, taskActionTarget(task))
  }
}
