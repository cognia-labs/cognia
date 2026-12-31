/**
 * Attention Radar cron-bridge — keeps the single `radar-report::singleton`
 * scheduler row in step with `AppSettings.attentionRadar`; a radar that is off,
 * or has no schedule, has no row.
 */

import { captureDatabaseScope, getDb, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import { getSettings, saveSettings } from "@/lib/db/settings"
import type { LocalPersonRun } from "@/lib/execution/acting-authority"
import { applyRadarEdit, type RadarSettingsEdit } from "./settings-edit"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { getTaskScheduler } from "@/lib/scheduler/task-scheduler"
import { deleteManagedTask, saveManagedTask } from "@/lib/scheduler/managed-tasks"
import { SchedulerError } from "@/lib/scheduler/errors"
import { taskActionTarget } from "@/lib/scheduler/task-revision"
import { validateCronExpression } from "@/lib/scheduler/cron-parser"
import type {
  ScheduledTask,
  TaskExecutionConfig,
  TaskNotificationConfig,
  TaskStopCondition,
} from "@/types/scheduler"
import {
  DEFAULT_RADAR_SETTINGS,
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
    payload: { schedule, stopWhenClear: stopWhenClear === true },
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

type RadarCronSettings = Pick<RadarSettings, "schedule" | "stopWhenClear">

interface PersonSaves {
  /** The local person is saving these settings, so the task may read their own accounts. */
  localAuthorization?: LocalPersonRun
}

export function syncRadarCronToScheduler(
  settings: RadarCronSettings,
  enabled = true,
  scope: DatabaseScopeSnapshot = captureDatabaseScope(),
  isCurrent: () => boolean = () => true,
  options: PersonSaves = {}
): Promise<SyncRadarCronResult> {
  return applyRadarSchedule(settings, enabled, scope, isCurrent, "save", options)
}

async function applyRadarSchedule(
  { schedule, stopWhenClear }: RadarCronSettings,
  enabled: boolean,
  scope: DatabaseScopeSnapshot,
  isCurrent: () => boolean,
  source: "save" | "startup",
  options: PersonSaves = {}
): Promise<SyncRadarCronResult> {
  scope.assertActive()
  const db = schedulerDb.pinned(scope.databaseName, scope.databaseEpoch)
  const existing = await db.getTask(RADAR_REPORT_TASK_ID)
  scope.assertActive()
  if (!isCurrent()) return { action: "skipped" }

  if (!enabled || !schedule || schedule.mode === "off") {
    if (!existing) return { action: "skipped" }
    await deleteManagedTask(getTaskScheduler(), existing, "radar-report")
    return { action: "deleted" }
  }
  if (source === "startup" && existing && builtFrom(existing, { schedule, stopWhenClear })) {
    return { action: "skipped" }
  }

  const cronExpression = resolveRadarCron(schedule)
  if (cronExpression === null) {
    return { action: "invalid", invalidExpression: schedule.customCron?.trim() ?? "" }
  }
  const next = buildTask(cronExpression, { schedule, stopWhenClear }, existing)
  const scheduler = getTaskScheduler()
  const saved = await saveManagedTask(scheduler, next, existing, options)
  if (existing && stoppedWhenClear(existing) && isCurrent()) {
    scope.assertActive()
    const resumed = await scheduler.resumeTask(saved.id, taskActionTarget(saved), options)
    if (!resumed) {
      throw new SchedulerError(
        "SCHEDULE_FAILED",
        "The updated Radar schedule could not be resumed",
        {
          taskId: saved.id,
        }
      )
    }
  }
  return { action: existing ? "updated" : "created" }
}

export interface SaveRadarSettingsResult extends SyncRadarCronResult {
  /** The settings as they are stored now, with what was changed elsewhere. */
  settings: RadarSettings
}

/**
 * Save what the person changed in the radar's settings and bring its schedule
 * in line, as one operation that does not depend on the page it was started
 * from staying open. Only what they changed is written: another window may have
 * switched a source off since this one was opened. An invalid cron expression
 * saves nothing.
 */
export function saveRadarSettings(
  edit: RadarSettingsEdit,
  scope: DatabaseScopeSnapshot = captureDatabaseScope(),
  options: PersonSaves = {}
): Promise<SaveRadarSettingsResult> {
  const save = lastSave.then(() => saveOne(edit, scope, options))
  lastSave = save.catch(() => undefined)
  return save
}

/** The task is updated against the revision it was read at, so saves take turns. */
let lastSave: Promise<unknown> = Promise.resolve()

async function saveOne(
  edit: RadarSettingsEdit,
  scope: DatabaseScopeSnapshot,
  options: PersonSaves
): Promise<SaveRadarSettingsResult> {
  let settings = DEFAULT_RADAR_SETTINGS
  let invalidExpression: string | undefined
  await saveSettings(
    ({ attentionRadar: current = DEFAULT_RADAR_SETTINGS }) => {
      const next = applyRadarEdit(current, edit)
      const { enabled, schedule } = next
      const invalid = enabled && schedule?.mode === "custom" && resolveRadarCron(schedule) === null
      invalidExpression = invalid ? (schedule.customCron?.trim() ?? "") : undefined
      settings = invalid ? current : next
      return invalid || Object.keys(edit).length === 0 ? null : { attentionRadar: next }
    },
    { scope: { db: getDb(), assertActive: () => scope.assertActive() } }
  )
  if (invalidExpression !== undefined) return { action: "invalid", invalidExpression, settings }
  const synced = await syncRadarCronToScheduler(
    settings,
    settings.enabled,
    scope,
    () => true,
    options
  )
  return { ...synced, settings }
}

function builtFrom(row: ScheduledTask, { schedule, stopWhenClear }: RadarCronSettings): boolean {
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
export async function reconcileRadarSchedule(
  isCurrent: () => boolean = () => true
): Promise<SyncRadarCronResult> {
  const scope = captureDatabaseScope()
  const radar = (await getSettings())?.attentionRadar
  return applyRadarSchedule(radar ?? {}, radar?.enabled === true, scope, isCurrent, "startup")
}
