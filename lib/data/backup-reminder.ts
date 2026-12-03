"use client"

/**
 * The mobile backup reminder's native schedule (Wave 3.3, `MobileBackupSection`).
 *
 * The section shows the reminder as on when the Local Notifications plugin
 * lists it as pending. On Android that list is the plugin's saved metadata,
 * not the alarm itself: after a system restore or reinstall the metadata comes
 * back, the plugin tries to re-arm it when it loads, and with notifications
 * denied that attempt fails quietly. The toggle then reads "on" while no alarm
 * exists, and nothing re-arms it when the person grants notifications later in
 * the same process — only the next cold start would.
 *
 * `rearmBackupReminder` closes that window: called when notification
 * permission is granted, it schedules the saved reminder again from its own
 * pending record (same id, text, interval and tap route), which replaces any
 * live alarm and creates the missing one.
 */

import {
  listPending,
  schedule,
  type LocalNotificationsLoader,
} from "@/lib/capacitor/local-notifications"

/** Native id of the recurring "back up your data" reminder. */
export const BACKUP_REMINDER_NOTIFICATION_ID = 91_001

export type RearmBackupReminderOutcome = "rearmed" | "not-scheduled" | "unsupported" | "failed"

export interface RearmBackupReminderDeps {
  loader?: LocalNotificationsLoader
  /** Capacitor platform name; defaults to the running shell's. */
  platform?: () => string | undefined
}

function capacitorPlatform(): string | undefined {
  return (globalThis as { Capacitor?: { getPlatform?: () => string } }).Capacitor?.getPlatform?.()
}

export async function rearmBackupReminder(
  deps: RearmBackupReminderDeps = {}
): Promise<RearmBackupReminderOutcome> {
  // iOS's pending list is UNUserNotificationCenter's real requests: a pending
  // reminder there is already armed.
  if ((deps.platform ?? capacitorPlatform)() !== "android") return "unsupported"
  const pending = await listPending(deps.loader)
  if (pending.kind !== "ok") return pending.kind === "unsupported" ? "unsupported" : "failed"
  const saved = pending.value.find((entry) => entry.id === BACKUP_REMINDER_NOTIFICATION_ID)
  if (!saved?.schedule) return "not-scheduled"
  const outcome = await schedule(
    [
      {
        id: saved.id,
        title: saved.title,
        body: saved.body,
        schedule: saved.schedule,
        ...(saved.extra ? { extra: saved.extra } : {}),
      },
    ],
    deps.loader
  )
  return outcome.kind === "ok" ? "rearmed" : "failed"
}
