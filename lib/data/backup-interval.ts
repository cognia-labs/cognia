import { DEFAULT_BACKUP_AUTO_SCHEDULE, type AppSettings } from "@cognia/agent-config-types"
import { getSettings } from "@/lib/db/settings"

export type IntervalBackupPermit = (settings: AppSettings) => boolean

export class BackupIntervalChanged extends Error {
  constructor() {
    super("backup_interval_changed")
  }
}

export function assertBackupInterval(settings: AppSettings, permit?: IntervalBackupPermit) {
  if (permit && !permit(settings)) throw new BackupIntervalChanged()
}

export async function readBackupInterval(permit: IntervalBackupPermit) {
  const settings = await getSettings()
  assertBackupInterval(settings, permit)
  return settings
}

export function backupRetentionCount(settings: AppSettings) {
  const count = settings.backupAutoSchedule?.retainCount ?? DEFAULT_BACKUP_AUTO_SCHEDULE.retainCount
  return Number.isInteger(count) && count > 0 ? count : undefined
}

export async function applyBackupRetention<T>(
  expired: (retain: number) => readonly T[],
  remove: (item: T, permit: IntervalBackupPermit) => Promise<void>,
  intervalPermit?: IntervalBackupPermit
): Promise<void> {
  const settings = await getSettings()
  if (intervalPermit && !intervalPermit(settings)) return
  const retain = backupRetentionCount(settings)
  if (retain === undefined) return
  const permit: IntervalBackupPermit = (current) =>
    backupRetentionCount(current) === retain && (!intervalPermit || intervalPermit(current))
  for (const item of expired(retain)) {
    if (!permit(await getSettings())) break
    await remove(item, permit)
  }
}
