/**
 * Attention Radar cron-bridge — reconciles `AppSettings.attentionRadar.schedule`
 * with the single `radar-report::singleton` scheduler row; `mode === "off"`
 * deletes the row.
 */

import { captureDatabaseScope, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { getTaskScheduler } from "@/lib/scheduler/task-scheduler"
import { saveManagedTask } from "@/lib/scheduler/managed-tasks"
import { validateCronExpression } from "@/lib/scheduler/cron-parser"
import type { ScheduledTask, TaskExecutionConfig, TaskNotificationConfig } from "@/types/scheduler"
import {
  RADAR_REPORT_TASK_ID,
  type RadarScheduleSettings,
} from "@cognia/plugin-contract/types/radar/index"

export { RADAR_REPORT_TASK_ID }

const DAILY_CRON = "0 9 * * *" // 09:00 daily — a "morning briefing" feel
const WEEKLY_CRON = "0 9 * * 1" // 09:00 every Monday

export function resolveRadarCron(schedule: RadarScheduleSettings): string | null {
  switch (schedule.mode) {
    case "off":
      return null
    case "daily":
      return DAILY_CRON
    case "weekly":
      return WEEKLY_CRON
    case "custom": {
      const expr = schedule.customCron?.trim() ?? ""
      if (!expr || !validateCronExpression(expr).valid) return null
      return expr
    }
  }
}

function defaultConfig(): TaskExecutionConfig {
  return {
    timeout: 10 * 60_000,
    maxRetries: 1,
    retryDelay: 5 * 60_000,
    maxRetryDelay: 30 * 60_000,
    runMissedOnStartup: true,
    missedRunPolicy: "latest",
    maxMissedRuns: 1,
    allowConcurrent: false,
  }
}

function defaultNotification(): TaskNotificationConfig {
  return { onStart: false, onComplete: false, onError: true }
}

function buildTask(
  cronExpression: string,
  schedule: RadarScheduleSettings,
  existing: ScheduledTask | null
): ScheduledTask {
  const now = new Date()
  return {
    id: RADAR_REPORT_TASK_ID,
    name: "Attention Radar — periodic report",
    description: "Cron-driven info-diet analysis over recent memories + captures.",
    type: "radar-report",
    trigger: { type: "cron", cronExpression, timezone: schedule.timezone },
    payload: {},
    // Upgrade legacy default Radar tasks (where missedRunPolicy was unset and
    // runMissedOnStartup defaulted to false) to enable catch-up without
    // overriding an explicit user-configured missedRunPolicy (#9a).
    config: existing?.config
      ? existing.config.runMissedOnStartup === false &&
        existing.config.missedRunPolicy === undefined
        ? {
            ...existing.config,
            runMissedOnStartup: true,
            missedRunPolicy: "latest",
            maxMissedRuns: 1,
          }
        : existing.config
      : defaultConfig(),
    notification: existing?.notification ?? defaultNotification(),
    status: "active",
    tags: existing?.tags ?? ["radar", "insights"],
    runCount: existing?.runCount ?? 0,
    successCount: existing?.successCount ?? 0,
    failureCount: existing?.failureCount ?? 0,
    lastError: existing?.lastError,
    lastRunAt: existing?.lastRunAt,
    nextRunAt: existing?.nextRunAt,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }
}

export interface SyncRadarCronResult {
  action: "created" | "updated" | "deleted" | "skipped" | "invalid"
  invalidExpression?: string
}

export async function syncRadarCronToScheduler(
  schedule: RadarScheduleSettings | undefined,
  enabled = true,
  scope: DatabaseScopeSnapshot = captureDatabaseScope()
): Promise<SyncRadarCronResult> {
  scope.assertActive()
  const db =
    typeof schedulerDb.pinned === "function" ? schedulerDb.pinned(scope.databaseName) : schedulerDb
  const existing = await db.getTask(RADAR_REPORT_TASK_ID)
  scope.assertActive()

  if (!enabled || !schedule || schedule.mode === "off") {
    if (existing) {
      scope.assertActive()
      await getTaskScheduler().deleteTask(RADAR_REPORT_TASK_ID)
      return { action: "deleted" }
    }
    return { action: "skipped" }
  }

  if (schedule.mode === "custom") {
    const raw = schedule.customCron?.trim() ?? ""
    if (!raw) return { action: "invalid", invalidExpression: raw }
    if (!validateCronExpression(raw).valid) {
      return { action: "invalid", invalidExpression: raw }
    }
  }

  const cronExpression = resolveRadarCron(schedule)
  if (cronExpression === null) return { action: "skipped" }

  const next = buildTask(cronExpression, schedule, existing)
  scope.assertActive()
  if (existing) {
    await saveManagedTask(getTaskScheduler(), next, existing)
    return { action: "updated" }
  }
  await saveManagedTask(getTaskScheduler(), next, null)
  return { action: "created" }
}
