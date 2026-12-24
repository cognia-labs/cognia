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
import type {
  ScheduledTask,
  TaskExecutionConfig,
  TaskNotificationConfig,
  TaskStopCondition,
} from "@/types/scheduler"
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

/** Met by a run that found nothing left to do (`all-clear` in `radar-runner.ts`). */
const STOP_WHEN_CLEAR: TaskStopCondition = {
  mode: "output-matches",
  pattern: '"reason":"all-clear"',
  matchCount: 1,
}

/** Paused by that condition, which saving the settings takes back; a pause by the person stays. */
function stoppedWhenClear(task: ScheduledTask): boolean {
  return (
    task.status === "paused" &&
    task.lastTerminalReason === "condition-met" &&
    task.config?.stopCondition?.pattern === STOP_WHEN_CLEAR.pattern
  )
}

/** The row's settings with the radar's own stop condition on or off; one the person set stays. */
function configFor(
  existing: ScheduledTask | null,
  stopWhenClear: boolean | undefined
): TaskExecutionConfig {
  const { stopCondition, ...config } = existing?.config ?? defaultConfig()
  const theirs = stopCondition?.pattern === STOP_WHEN_CLEAR.pattern ? undefined : stopCondition
  const next = stopWhenClear ? STOP_WHEN_CLEAR : theirs
  return next ? { ...config, stopCondition: next } : config
}

function defaultNotification(): TaskNotificationConfig {
  return { onStart: false, onComplete: false, onError: true }
}

function buildTask(
  cronExpression: string,
  { schedule, stopWhenClear }: { schedule: RadarScheduleSettings; stopWhenClear?: boolean },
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
    payload: { schedule, ...(stopWhenClear ? { stopWhenClear } : {}) },
    config: configFor(existing, stopWhenClear),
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
  { schedule, stopWhenClear }: Pick<RadarSettings, "schedule" | "stopWhenClear">,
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

  const next = buildTask(cronExpression, { schedule, stopWhenClear }, existing)
  scope.assertActive()
  if (existing) {
    await saveManagedTask(getTaskScheduler(), next, existing)
    if (stoppedWhenClear(existing)) await getTaskScheduler().resumeTask(RADAR_REPORT_TASK_ID)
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
  return syncRadarCronToScheduler(settings, settings.enabled, scope)
}

function builtFrom(row: ScheduledTask, { schedule, stopWhenClear }: RadarSettings): boolean {
  const applied = (row.payload?.schedule ?? {}) as Partial<RadarScheduleSettings>
  return (
    (["mode", "customCron", "timezone"] as const).every((k) => applied[k] === schedule?.[k]) &&
    (row.payload?.stopWhenClear === true) === (stopWhenClear === true)
  )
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
  if (wanted && existing && builtFrom(existing, radar)) {
    return { action: "skipped" }
  }
  return syncRadarCronToScheduler(radar ?? {}, wanted, scope)
}
