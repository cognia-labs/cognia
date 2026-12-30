/**
 * Pure mapper from a native `ScheduledTask` row to a `UnifiedScheduledItem`.
 *
 * Extracted from `lib/scheduler/sources/app-source.ts` so lightweight badge
 * probes (mounted in `WindowTitleInitializer` under `AppRuntime`) can map
 * store rows without pulling `task-scheduler.ts` and the full execution graph
 * into the root layout chunk.
 */

import { maintenanceTaskName } from "../maintenance-task-names"
import { isOwnedElsewhere } from "@/lib/placement/ownership"
import type { ScheduledTask, ScheduledTaskStatus } from "@/types/scheduler"
import {
  makeUnifiedId,
  PLACEHOLDER_CAPABILITIES,
  type UnifiedItemStatus,
  type UnifiedScheduledItem,
} from "@/types/scheduler/unified"

export function toUnified(task: ScheduledTask): UnifiedScheduledItem {
  const kind = task.type === "plugin" ? "plugin" : "app"
  return {
    unifiedId: makeUnifiedId(kind, task.id),
    kind,
    sourceId: task.id,
    name: task.name,
    ...maintenanceTaskName(task),
    description: task.description,
    status: mapAppStatus(task.status),
    triggerSummary: {
      type: task.trigger.type,
      cron: task.trigger.cronExpression,
      intervalMs: task.trigger.intervalMs,
      runAtMs: task.trigger.runAt ? task.trigger.runAt.getTime() : undefined,
      eventType: task.trigger.eventType,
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
    },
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
      : { capabilities: { runNow: true, pause: true, edit: true, delete: true } }),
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
