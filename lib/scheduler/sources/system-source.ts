/**
 * System-source adapter: surfaces every OS-level scheduled task (Windows
 * Task Scheduler / launchd / cron) from `@/lib/native/system-scheduler`.
 *
 * The Tauri sidecar already owns CRUD here; this adapter normalizes the
 * shape and forwards calls. Confirmation flows (admin elevation, dangerous
 * action prompts) intentionally do NOT flow through this adapter — the form
 * UI uses `useSystemScheduler` directly so it can render the confirmation
 * dialog inline.
 *
 * Subscribe semantics: the OS scheduler doesn't push change events, so the
 * adapter polls every 30s by default. Tests inject a pollInterval of 0 and
 * call the helpers synchronously.
 */

import * as native from "@/lib/native/system-scheduler"
import { describeLocalSchedulerHost, hostSatisfies } from "../host-support"
import { taskPrecondition, type TaskPrecondition } from "../lifecycle-plan"
import { parseSchedulerTaskLink } from "../page-query"
import { normalizedSystemTaskId, promotedAppTaskId, PROMOTED_TASK_TAG } from "../promote-to-system"
import { schedulerDb } from "../scheduler-db"
import { requireSourceOutcome } from "./outcome"
import { startSourcePoll } from "./source-poll"
import type {
  CreateSystemTaskInput,
  ScheduledTask,
  SystemTask,
  SystemTaskStatus,
  SystemTaskTrigger,
} from "@/types/scheduler"
import {
  makeUnifiedId,
  type UnifiedScheduledItem,
  type UnifiedItemStatus,
} from "@/types/scheduler/unified"
import type {
  ScheduledItemSource,
  ScheduledSourceRunResult,
  ScheduledItemSourceObserver,
  ScheduledItemSubscription,
} from "./types"

const POLL_INTERVAL_MS = 30_000

type SystemSourceNative = Pick<
  typeof native,
  | "listSystemTasks"
  | "getSystemTask"
  | "createSystemTask"
  | "updateSystemTask"
  | "deleteSystemTask"
  | "enableSystemTask"
  | "disableSystemTask"
  | "runSystemTaskNow"
>

type MirrorCondition = TaskPrecondition & { expectedRegistrationRevision?: string }

type AppTaskMirror = Pick<ScheduledTask, "updatedAt" | "definitionRevision"> & {
  promotion?: { systemTaskId: string }
}

export interface SystemSourceDeps {
  native?: SystemSourceNative
  owner?: {
    getTask(id: string): Promise<AppTaskMirror | null>
    pauseTask(id: string, condition: MirrorCondition): Promise<boolean>
    resumeTask(id: string, condition: MirrorCondition): Promise<boolean>
    unpromoteTask(id: string, condition: MirrorCondition): Promise<unknown>
  }
  pollIntervalMs?: number
  /**
   * Override the host detection so web tests can opt in. Defaults to the
   * `desktop-shell` requirement from `lib/scheduler/host-support.ts`: the OS
   * scheduler commands are Tauri-only (`scheduler_*` are `client.local` in the
   * companion manifest) and a headless host is always-on, so promotion has no
   * meaning there.
   */
  isAvailable?: () => boolean
}

type MirrorOwners = ReadonlyMap<string, string | null>

function systemTaskOwner(task: SystemTask, owners?: MirrorOwners) {
  const tagged = promotedAppTaskId(task)
  const saved = owners?.get(normalizedSystemTaskId(task.id))
  if (owners && tagged && tagged !== saved) return null
  const owner = tagged ?? saved
  if (!owner && task.tags.includes(PROMOTED_TASK_TAG)) return null
  const { action } = task
  const args =
    action.type === "open_url"
      ? [action.url]
      : action.type === "run_command"
        ? (action.args ?? [])
        : []
  for (const arg of args) {
    if (!/^\s*cognia:/i.test(arg)) continue
    const route = parseSchedulerTaskLink(arg)
    if (route?.runToken && route.taskId !== owner) return null
  }
  return owner
}

export function systemActionTarget(task: SystemTask, ownerId?: string | null): string {
  return JSON.stringify([
    normalizedSystemTaskId(task.id),
    ownerId === undefined ? false : ownerId,
    task.registration_revision ?? [
      task.created_at,
      task.updated_at,
      task.name,
      task.status === "disabled",
    ],
  ])
}

export function registrationArgs(task: SystemTask): [expectedRevision?: string] {
  return task.registration_revision ? [task.registration_revision] : []
}

export async function readSystemTaskTarget(
  sourceId: string,
  adapter: Pick<SystemSourceNative, "getSystemTask"> = native,
  expectedTarget?: string
) {
  const home = schedulerDb.pinned()
  const task = await adapter.getSystemTask(sourceId)
  if (!task || normalizedSystemTaskId(task.id) !== normalizedSystemTaskId(sourceId)) {
    return { task: null, appId: undefined, home }
  }
  const owners = await home.getSystemTaskOwners()
  const appId = systemTaskOwner(task, owners)
  if (expectedTarget && expectedTarget !== systemActionTarget(task, appId))
    throw new Error("system_task_changed")
  return { task, appId, home }
}

export function createSystemSource(
  deps: SystemSourceDeps = {}
): ScheduledItemSource<CreateSystemTaskInput, CreateSystemTaskInput> {
  const nativeAdapter = deps.native ?? native
  const pollMs = deps.pollIntervalMs ?? POLL_INTERVAL_MS
  const available =
    deps.isAvailable ?? (() => hostSatisfies("desktop-shell", describeLocalSchedulerHost()))

  async function list() {
    if (!available()) return []
    const home = schedulerDb.pinned()
    const tasks = await nativeAdapter.listSystemTasks()
    const owners = tasks.length ? await home.getSystemTaskOwners({ cached: true }) : undefined
    if (!home.isActive()) throw new Error("The scheduler account changed.")
    return tasks.map((task) => toUnifiedSystemTask(task, systemTaskOwner(task, owners)))
  }

  async function operate<T>(
    sourceId: string,
    expectedTarget: string | undefined,
    onNative: (task: SystemTask) => Promise<T>,
    onMirror?: (
      owner: NonNullable<SystemSourceDeps["owner"]>,
      appId: string,
      condition: MirrorCondition
    ) => Promise<T>
  ): Promise<T> {
    const { task, appId, home } = await readSystemTaskTarget(
      sourceId,
      nativeAdapter,
      expectedTarget
    )
    if (!home.isActive()) throw new Error("The scheduler account changed.")
    if (!task) throw new Error(`System task ${sourceId} was not found.`)
    if (appId === undefined) return onNative(task)
    if (!onMirror) throw new Error("Edit the app task that owns this mirror.")
    if (appId === null) throw new Error(`System task ${sourceId} has no unique app owner.`)
    const owner = deps.owner ?? (await import("../task-scheduler")).getTaskScheduler()
    const saved = await (deps.owner ?? home).getTask(appId)
    if (!home.isActive()) throw new Error("The scheduler account changed.")
    if (
      !saved?.promotion ||
      normalizedSystemTaskId(saved.promotion.systemTaskId) !== normalizedSystemTaskId(sourceId)
    ) {
      throw new Error(`System task ${sourceId} no longer matches its app owner.`)
    }
    return onMirror(owner, appId, {
      ...taskPrecondition(saved),
      ...(task.registration_revision && {
        expectedRegistrationRevision: task.registration_revision,
      }),
    })
  }

  function operationTask(result: Awaited<ReturnType<typeof native.createSystemTask>>) {
    if (result.status === "error") throw new Error(result.message)
    if (result.status === "confirmation_required") {
      throw new Error("Confirm the operation in the system task editor.")
    }
    return result.task
  }

  return {
    kind: "system",

    subscribe(observer: ScheduledItemSourceObserver): ScheduledItemSubscription {
      let snapshot: string | undefined
      return startSourcePoll({
        intervalMs: pollMs,
        maxInFlight: 2,
        read: list,
        next(items) {
          const next = JSON.stringify(items)
          if (next === snapshot) return
          snapshot = next
          observer.next(items)
        },
        error(err) {
          snapshot = undefined
          observer.error?.(err)
        },
      })
    },

    list,

    async get(sourceId: string): Promise<UnifiedScheduledItem | undefined> {
      if (!available()) return undefined
      const { task, home, appId } = await readSystemTaskTarget(sourceId, nativeAdapter)
      if (!home.isActive()) throw new Error("The scheduler account changed.")
      return task ? toUnifiedSystemTask(task, appId) : undefined
    },

    async create(input: CreateSystemTaskInput): Promise<UnifiedScheduledItem> {
      return toUnifiedSystemTask(operationTask(await nativeAdapter.createSystemTask(input)))
    },

    async update(sourceId: string, input: CreateSystemTaskInput): Promise<void> {
      operationTask(
        await operate(sourceId, undefined, (task) =>
          nativeAdapter.updateSystemTask(sourceId, input, false, ...registrationArgs(task))
        )
      )
    },

    async delete(sourceId: string, expectedTarget?: string): Promise<void> {
      requireSourceOutcome(
        await operate<unknown>(
          sourceId,
          expectedTarget,
          (task) => nativeAdapter.deleteSystemTask(sourceId, ...registrationArgs(task)),
          (owner, appId, condition) => owner.unpromoteTask(appId, condition)
        ),
        `System task ${sourceId} was not found.`
      )
    },

    async pause(sourceId: string, expectedTarget?: string): Promise<void> {
      requireSourceOutcome(
        await operate(
          sourceId,
          expectedTarget,
          (task) => nativeAdapter.disableSystemTask(sourceId, ...registrationArgs(task)),
          (owner, appId, condition) => owner.pauseTask(appId, condition)
        ),
        `System task ${sourceId} could not be disabled.`
      )
    },

    async resume(sourceId: string, expectedTarget?: string): Promise<void> {
      requireSourceOutcome(
        await operate(
          sourceId,
          expectedTarget,
          (task) => nativeAdapter.enableSystemTask(sourceId, ...registrationArgs(task)),
          (owner, appId, condition) => owner.resumeTask(appId, condition)
        ),
        `System task ${sourceId} could not be enabled.`
      )
    },

    async runNow(sourceId: string, expectedTarget?: string): Promise<ScheduledSourceRunResult> {
      return operate<ScheduledSourceRunResult>(
        sourceId,
        expectedTarget,
        async (task) => {
          if (task.status === "running") return { status: "skipped", reason: "already-running" }
          const result = await nativeAdapter.runSystemTaskNow(sourceId, ...registrationArgs(task))
          return result.success
            ? { status: "accepted" }
            : { status: "failed", reason: result.error ?? result.stderr }
        },
        async () => ({ status: "skipped" })
      )
    },
  }
}

export function toUnifiedSystemTask(
  task: SystemTask,
  ownerId: string | null | undefined = systemTaskOwner(task)
): UnifiedScheduledItem {
  return {
    unifiedId: makeUnifiedId("system", task.id),
    kind: "system",
    sourceId: task.id,
    systemTarget: systemActionTarget(task, ownerId),
    name: task.name,
    description: task.description,
    status: mapSystemStatus(task.status),
    triggerSummary: summarizeSystemTrigger(task.trigger),
    nextRunAt: task.next_run_at ? Date.parse(task.next_run_at) : undefined,
    lastRunAt: task.last_run_at ? Date.parse(task.last_run_at) : undefined,
    origin: {
      deepLinkHref: ownerId
        ? `/scheduler?taskId=${encodeURIComponent(ownerId)}`
        : `/scheduler?systemTaskId=${encodeURIComponent(task.id)}`,
    },
    capabilities: {
      runNow: ownerId === undefined && task.status !== "running",
      ...(task.status === "running" && { runNowDisabledReason: "already-running" as const }),
      pause: ownerId !== null,
      edit: ownerId === undefined,
      delete: ownerId !== null,
    },
  }
}

function mapSystemStatus(status: SystemTaskStatus): UnifiedItemStatus {
  switch (status) {
    case "enabled":
    case "running":
    case "completed":
      return "active"
    case "disabled":
      return "paused"
    case "failed":
      return "disabled"
    default:
      return "unknown"
  }
}

function summarizeSystemTrigger(
  trigger: SystemTaskTrigger
): UnifiedScheduledItem["triggerSummary"] {
  switch (trigger.type) {
    case "cron":
      return { type: "cron", cron: trigger.expression, timezone: trigger.timezone }
    case "interval":
      return { type: "interval", intervalMs: trigger.seconds * 1000 }
    case "once":
      return { type: "once", runAtMs: Date.parse(trigger.run_at) }
    default:
      return { type: "event", eventType: trigger.type }
  }
}
