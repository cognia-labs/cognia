/** Headless registration for the shared scheduled-backup runtime. */

import type { ScheduledBackupMessages } from "@/lib/data/backup-scheduler"

import { registerHeadlessRuntime } from "../registry"

registerHeadlessRuntime({
  name: "backup-scheduler",
  criticality: "optional",
  hosts: ["brain"],
  start: async (ctx) => {
    if (!ctx.backupFilesystem) {
      throw new Error("backup-scheduler requires a host filesystem adapter")
    }
    const [
      { startBackupScheduler },
      { getDeviceId },
      { createInjectedBackupHost, setBackupHostFilesystem },
    ] = await Promise.all([
      import("@/lib/data/backup-scheduler"),
      import("@/lib/device/device-identity"),
      import("@/lib/data/backup-host-filesystem"),
    ])
    const messages: ScheduledBackupMessages = {
      missingDestination: ctx.resolveMessage(
        "settings.data.webdav.startup.scheduledMissingDestination"
      ),
      autoKeyUnavailable: ctx.resolveMessage("settings.data.webdav.startup.autoKeyUnavailable"),
      syncPassphraseLocked: ctx.resolveMessage("settings.data.webdav.startup.syncPassphraseLocked"),
      newerTitle: ctx.resolveMessage("settings.data.webdav.startup.newerFound"),
      newerBody: ctx.resolveMessage("settings.data.webdav.startup.newerBody"),
    }
    // The cron `backup` executor's local leg writes through the same Node
    // filesystem (directory = backupAutoSchedule.dirPath), so a scheduled
    // `backup` task works on the brain exactly like the interval scheduler.
    const removeHost = setBackupHostFilesystem(createInjectedBackupHost(ctx.backupFilesystem))
    const stopScheduler = startBackupScheduler({
      filesystem: ctx.backupFilesystem,
      messages,
      // A brain host names its partition in `backupFilesystem.installationId`;
      // the device id is the fallback, as on the desktop.
      deviceId: getDeviceId,
      log: (_level, message) => ctx.log("warn", `backup scheduler tick failed: ${message}`),
    })
    return () => {
      removeHost()
      stopScheduler()
    }
  },
})
