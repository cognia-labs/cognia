/**
 * Backup-source adapter: surfaces the single `appSettings.backupAutoSchedule`
 * row as one unified scheduled item.
 *
 * Backup scheduling is config-driven (every N days), not cron, so the
 * trigger summary uses the `interval` type. Capability scope:
 *
 *   - read: full
 *   - pause / resume: toggles `enabled` on the config
 *   - update: lets the user change `intervalDays` / `dirPath` / `retainCount`
 *   - runNow: invokes `runOnce()` (the same path the scheduler provider uses)
 *   - create / delete: not applicable — the row is a singleton config
 */

import { DEFAULT_BACKUP_AUTO_SCHEDULE, type BackupAutoSchedule } from "@cognia/agent-config-types"
import { getSettings, saveSettings } from "@/lib/db/settings"
import { listBackupHistory } from "@/lib/db/backup-history"
import { runOnceDetailed as runBackupOnce } from "@/components/providers/backup-scheduler-provider"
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
import { toUnifiedFromBackupHistory } from "./run-mappers"
import { startSourcePoll } from "./source-poll"

export const BACKUP_SOURCE_ID = "default"
const POLL_INTERVAL_MS = 60_000

export interface BackupSourceDeps {
  read?: () => Promise<BackupAutoSchedule | undefined>
  write?: (change: (current: BackupAutoSchedule) => BackupAutoSchedule) => Promise<void>
  runNow?: () => Promise<boolean | ScheduledSourceRunResult>
  /**
   * Optional poller — defaults to a setInterval(1min) re-read. Tests inject
   * a synchronous tick.
   */
  pollIntervalMs?: number
  listRuns?: typeof listBackupHistory
}

export function createBackupSource(
  deps: BackupSourceDeps = {}
): ScheduledItemSource<BackupAutoSchedule, Partial<BackupAutoSchedule>> {
  const read =
    deps.read ??
    (async () => {
      const settings = await getSettings()
      return settings.backupAutoSchedule
    })
  const write: NonNullable<BackupSourceDeps["write"]> =
    deps.write ??
    (async (change) => {
      await saveSettings(({ backupAutoSchedule }) => ({
        backupAutoSchedule: change(backupAutoSchedule ?? DEFAULT_BACKUP_AUTO_SCHEDULE),
      }))
    })
  const runNow = deps.runNow ?? runBackupOnce
  const pollMs = deps.pollIntervalMs ?? POLL_INTERVAL_MS
  const readRuns = deps.listRuns ?? listBackupHistory

  return {
    kind: "backup",
    liveRuns: !deps.listRuns,

    subscribe(observer: ScheduledItemSourceObserver): ScheduledItemSubscription {
      return startSourcePoll({
        intervalMs: pollMs,
        read,
        next: (cfg) => observer.next([toUnifiedBackup(cfg)]),
        error: (err) => observer.error?.(err),
      })
    },

    async list(): Promise<UnifiedScheduledItem[]> {
      const cfg = await read()
      return [toUnifiedBackup(cfg)]
    },

    async listRuns(limit, options) {
      if (options?.since !== undefined) {
        const rows = await readRuns()
        return rows
          .filter((row) => row.completedAt >= options.since!)
          .map(toUnifiedFromBackupHistory)
      }
      return (await readRuns({ limit })).map(toUnifiedFromBackupHistory)
    },

    async get(sourceId: string): Promise<UnifiedScheduledItem | undefined> {
      if (sourceId !== BACKUP_SOURCE_ID) return undefined
      const cfg = await read()
      return toUnifiedBackup(cfg)
    },

    async create(input: BackupAutoSchedule): Promise<UnifiedScheduledItem> {
      const schedule = { ...DEFAULT_BACKUP_AUTO_SCHEDULE, ...input }
      await write(() => schedule)
      return toUnifiedBackup(schedule)
    },

    update(_sourceId, input) {
      return write((current) => ({ ...current, ...input }))
    },

    delete() {
      return write(() => ({ ...DEFAULT_BACKUP_AUTO_SCHEDULE, enabled: false }))
    },

    pause() {
      return write((current) => ({ ...current, enabled: false }))
    },

    resume() {
      return write((current) => ({ ...current, enabled: true }))
    },

    async runNow(): Promise<ScheduledSourceRunResult> {
      const outcome = await runNow()
      return typeof outcome === "boolean" ? { status: outcome ? "completed" : "skipped" } : outcome
    },
  }
}

export function toUnifiedBackup(cfg: BackupAutoSchedule | undefined): UnifiedScheduledItem {
  const resolved = cfg ?? DEFAULT_BACKUP_AUTO_SCHEDULE
  const intervalMs = resolved.intervalDays * 24 * 60 * 60 * 1000
  const lastRunAt = resolved.lastRunAt ? Date.parse(resolved.lastRunAt) : undefined
  const nextRunAt =
    resolved.enabled && lastRunAt && Number.isFinite(lastRunAt) ? lastRunAt + intervalMs : undefined
  return {
    unifiedId: makeUnifiedId("backup", BACKUP_SOURCE_ID),
    kind: "backup",
    sourceId: BACKUP_SOURCE_ID,
    name: "Automatic backup",
    nameKey: "unifiedNames.backup",
    description: resolved.dirPath ? `Encrypted backup to ${resolved.dirPath}` : undefined,
    descriptionKey: resolved.dirPath ? "unifiedNames.backupDescription" : undefined,
    nameValues: resolved.dirPath ? { path: resolved.dirPath } : undefined,
    status: mapBackupStatus(resolved),
    triggerSummary: {
      type: "interval",
      intervalMs,
    },
    nextRunAt,
    lastRunAt,
    origin: {
      deepLinkHref: "/settings?section=data&dataTab=backup",
    },
    capabilities: { runNow: true, pause: true, edit: true, delete: false },
  }
}

function mapBackupStatus(cfg: BackupAutoSchedule): UnifiedItemStatus {
  if (!cfg.enabled) return "paused"
  if (!cfg.dirPath) return "disabled"
  return "active"
}
