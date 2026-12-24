/**
 * Attention Radar cron-bridge — keeps the single `radar-report::singleton`
 * scheduler row in step with `AppSettings.attentionRadar`; a radar that is off,
 * or has no schedule, has no row.
 */

import { captureDatabaseScope, getDb, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import { getSettings, saveSettings } from "@/lib/db/settings"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { getTaskScheduler } from "@/lib/scheduler/task-scheduler"
import { saveManagedTask } from "@/lib/scheduler/managed-tasks"
import { validateCronExpression } from "@/lib/scheduler/cron-parser"
import type { ScheduledTask, TaskExecutionConfig, TaskNotificationConfig } from "@/types/scheduler"
import {
  RADAR_REPORT_TASK_ID,
  type RadarScheduleSettings,
  type RadarSettings,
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
    // What the row was built from, so a start can tell a setting that never
    // reached it from a time the person changed in the scheduler.
    payload: { schedule },
    config: existing?.config ?? defaultConfig(),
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

/**
 * Save the radar's settings and bring its schedule in line, as one operation
 * that does not depend on the panel it was started from staying open. An
 * invalid cron expression saves nothing.
 */
export async function saveRadarSettings(
  settings: RadarSettings,
  scope: DatabaseScopeSnapshot = captureDatabaseScope()
): Promise<SyncRadarCronResult> {
  const { schedule } = settings
  if (settings.enabled && schedule?.mode === "custom" && resolveRadarCron(schedule) === null) {
    return { action: "invalid", invalidExpression: schedule.customCron?.trim() ?? "" }
  }
  await saveSettings(
    { attentionRadar: settings },
    { scope: { db: getDb(), assertActive: () => scope.assertActive() } }
  )
  return syncRadarCronToScheduler(schedule, settings.enabled, scope)
}

function sameSchedule(applied: unknown, wanted: RadarScheduleSettings | undefined): boolean {
  const row = (applied ?? {}) as Partial<RadarScheduleSettings>
  return (["mode", "customCron", "timezone"] as const).every((key) => row[key] === wanted?.[key])
}

/**
 * At scheduler start: apply settings whose schedule change did not get through
 * (the app closed, or the scheduler refused it). A row that was built from the
 * present settings is left alone, whatever the person changed on it since.
 */
export async function reconcileRadarSchedule(): Promise<SyncRadarCronResult> {
  const scope = captureDatabaseScope()
  const radar = (await getSettings())?.attentionRadar
  scope.assertActive()
  const wanted = radar?.enabled === true && (radar.schedule?.mode ?? "off") !== "off"
  const db =
    typeof schedulerDb.pinned === "function" ? schedulerDb.pinned(scope.databaseName) : schedulerDb
  const existing = await db.getTask(RADAR_REPORT_TASK_ID)
  if (wanted && existing && sameSchedule(existing.payload?.schedule, radar.schedule)) {
    return { action: "skipped" }
  }
  return syncRadarCronToScheduler(radar?.schedule, wanted, scope)
}
