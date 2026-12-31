/**
 * Pure mapper from a native `ScheduledTask` row to a `UnifiedScheduledItem`.
 *
 * Extracted from `lib/scheduler/sources/app-source.ts` so lightweight badge
 * probes (mounted in `WindowTitleInitializer` under `AppRuntime`) can map
 * store rows without pulling `task-scheduler.ts` and the full execution graph
 * into the root layout chunk.
 */

import type { ManualRunActionTarget } from "../task-wire"
import { maintenanceTaskName } from "../maintenance-task-names"
import { taskActionTarget } from "../task-revision"
import { isExcludedDate } from "../runtime-policy"
import { isOwnedElsewhere } from "@/lib/placement/ownership"
import { sameValue } from "@/lib/utils/stable-json"
import type { ScheduledTask, ScheduledTaskStatus } from "@/types/scheduler"
import {
  makeUnifiedId,
  unifiedKindForTaskType,
  PLACEHOLDER_CAPABILITIES,
  type UnifiedItemStatus,
  type UnifiedScheduledItem,
} from "@/types/scheduler/unified"

export type TaskProjection = Pick<ScheduledTask, "trigger"> &
  Partial<
    Pick<ScheduledTask, "createdAt" | "intervalAnchorMs" | "nextRunAt" | "runCount" | "endAt">
  > & {
    config?: Pick<ScheduledTask["config"], "maxRuns">
  }

export function projectionLimits(task: TaskProjection) {
  const maxRuns = task.config?.maxRuns
  const anchor = task.intervalAnchorMs ?? task.createdAt?.getTime()
  return {
    ...(task.trigger.type === "interval" &&
    (!task.nextRunAt || task.trigger.nextRunOverride) &&
    anchor !== undefined
      ? { intervalAnchorMs: anchor }
      : {}),
    ...(task.endAt ? { endAtMs: task.endAt.getTime() } : {}),
    ...(maxRuns && maxRuns > 0
      ? { remainingRuns: Math.max(0, maxRuns - (task.runCount ?? 0)) }
      : {}),
  }
}

function triggerSummaryFor(task: TaskProjection): UnifiedScheduledItem["triggerSummary"] {
  return {
    ...projectionLimits(task),
    type: task.trigger.type,
    cron: task.trigger.cronExpression,
    intervalMs: task.trigger.intervalMs,
    runAtMs: task.trigger.runAt ? task.trigger.runAt.getTime() : undefined,
    eventType: task.trigger.eventType,
    ...(task.trigger.outcomes ? { outcomes: task.trigger.outcomes } : {}),
    timezone: task.trigger.timezone,
    ...(task.trigger.excludedDates?.length ? { excludedDates: task.trigger.excludedDates } : {}),
    ...(task.trigger.nextRunOverride
      ? {
          nextRunOverrideMs: task.trigger.nextRunOverride.runAt.getTime(),
          ...(task.trigger.nextRunOverride.replacesSlot
            ? { replacesSlotMs: task.trigger.nextRunOverride.replacesSlot.getTime() }
            : {}),
        }
      : {}),
  }
}

export function visibleNextRunAt(
  item: ScheduledTask | UnifiedScheduledItem,
  now = Date.now()
): number | undefined {
  if (item.status !== "active") return
  const summary = "triggerSummary" in item ? item.triggerSummary : triggerSummaryFor(item)
  const stored = typeof item.nextRunAt === "number" ? item.nextRunAt : item.nextRunAt?.getTime()
  const cursor =
    summary.nextRunOverrideMs ?? stored ?? (summary.type === "once" ? summary.runAtMs : undefined)
  if (cursor === undefined || cursor < now || summary.remainingRuns === 0) return
  if (summary.endAtMs !== undefined && cursor >= summary.endAtMs) return
  if (
    summary.nextRunOverrideMs === undefined &&
    summary.excludedDates?.length &&
    isExcludedDate(new Date(cursor), summary.excludedDates, summary.timezone)
  )
    return
  return cursor
}

export function toUnified(task: ScheduledTask): UnifiedScheduledItem {
  const kind = unifiedKindForTaskType(task.type)
  return {
    unifiedId: makeUnifiedId(kind, task.id),
    kind,
    sourceId: task.id,
    actionTarget: taskActionTarget(task),
    name: task.name,
    ...maintenanceTaskName(task),
    description: task.description,
    status: mapAppStatus(task.status),
    ...(task.missedSummary ? { missedSummary: task.missedSummary } : {}),
    triggerSummary: triggerSummaryFor(task),
    nextRunAt: task.nextRunAt ? task.nextRunAt.getTime() : undefined,
    lastRunAt: task.lastRunAt ? task.lastRunAt.getTime() : undefined,
    successCount: task.successCount,
    failureCount: task.failureCount,
    tags: task.tags,
    projectId: task.projectId,
    createdBySource: task.createdBy?.kind,
    origin: {
      tableName: "scheduledTasks",
      deepLinkHref: `/scheduler?taskId=${encodeURIComponent(task.id)}`,
    },
    // A placeholder for an item a paired host runs (ADR-0224) does nothing here.
    ...(isOwnedElsewhere(task.owner)
      ? { owner: task.owner, capabilities: PLACEHOLDER_CAPABILITIES }
      : {
          capabilities: {
            runNow: true,
            pause: task.status !== "expired",
            edit: true,
            delete: true,
          },
        }),
  }
}

function mapAppStatus(status: ScheduledTaskStatus): UnifiedItemStatus {
  switch (status) {
    case "active":
    case "paused":
    case "disabled":
    case "expired":
      return status
    default:
      return "unknown"
  }
}

export type ManualRunCondition = Pick<ManualRunActionTarget, "expectedManualException">
export type ManualRunException = NonNullable<ManualRunCondition["expectedManualException"]>

type ManualRunTarget =
  | Pick<UnifiedScheduledItem, "status" | "triggerSummary">
  | (TaskProjection & Pick<ScheduledTask, "status">)

export function manualRunException(
  item: ManualRunTarget,
  at: number
): ManualRunException | undefined {
  const summary = "triggerSummary" in item ? item.triggerSummary : triggerSummaryFor(item)
  const limit = summary.remainingRuns === 0
  const deadline =
    summary.endAtMs !== undefined && summary.endAtMs <= at ? summary.endAtMs : undefined
  const slot = summary.nextRunOverrideMs ?? summary.runAtMs
  const once =
    summary.type === "once" && (slot === undefined ? item.status === "expired" : slot <= at)
  if (!limit && deadline === undefined && !once && item.status !== "expired") return
  return { limit, deadline, once }
}

export function matchesManualRunException(
  item: ManualRunTarget,
  expected: unknown,
  at: number
): expected is ManualRunException | undefined {
  return sameValue(manualRunException(item, at), expected)
}

export function matchesManualRunCondition(
  task: ScheduledTask,
  expected: ManualRunCondition["expectedManualException"],
  progress: Pick<ScheduledTask, "status" | "runCount"> = task
): boolean {
  return (
    expected === undefined ||
    matchesManualRunException(
      { ...task, status: progress.status, runCount: progress.runCount },
      expected ?? undefined,
      Date.now()
    )
  )
}

export function manualRunConfirmation(
  exception: ManualRunException,
  target: { id: string; name: string; kind?: UnifiedScheduledItem["kind"] },
  t: (key: string, values?: Record<string, string>) => string
) {
  return {
    title: t("manualException.title", { name: target.name }),
    text: [
      t("manualException.target", { id: target.id }),
      exception.limit && t("manualException.limit"),
      exception.deadline !== undefined &&
        t("manualException.deadline", {
          date: new Date(exception.deadline).toISOString().replace("T", " ").replace("Z", " UTC"),
        }),
      exception.once && t("manualException.once"),
      t(target.kind === "system" ? "manualException.systemEffect" : "manualException.effect"),
    ]
      .filter(Boolean)
      .join(" "),
  }
}
