"use client"

/** React host for the shared scheduled-backup runtime (ADR-0059). */

import { useEffect } from "react"
import { useTranslations } from "next-intl"

import { createLogger } from "@cognia/logging"
import { isTauri } from "@/lib/tauri"
import { captureDatabaseScope } from "@/lib/db/schema"
import { createTauriBackupFilesystem } from "@/lib/data/backup-host-filesystem"
import { getDeviceId } from "@/lib/device/device-identity"
import {
  maybeUploadToWebDav as maybeUploadShared,
  runScheduledBackupOnce,
  runScheduledBackupDetailed,
  startBackupScheduler,
  type BackupFilesystem,
  type ScheduledBackupMessages,
  type ScheduledBackupOptions,
} from "@/lib/data/backup-scheduler"
import { loadMessageResolver } from "@/lib/headless/i18n"
import type { BackupPackageV3 } from "@/lib/data/types"

let activeMessages: ScheduledBackupMessages | null = null

function tauriBackupFilesystem(): BackupFilesystem | null {
  return isTauri() ? createTauriBackupFilesystem() : null
}

async function fallbackMessages(): Promise<ScheduledBackupMessages> {
  const resolve = await loadMessageResolver("en")
  return {
    missingDestination: resolve("settings.data.webdav.startup.scheduledMissingDestination"),
    autoKeyUnavailable: resolve("settings.data.webdav.startup.autoKeyUnavailable"),
    syncPassphraseLocked: resolve("settings.data.webdav.startup.syncPassphraseLocked"),
    newerTitle: resolve("settings.data.webdav.startup.newerFound"),
    newerBody: resolve("settings.data.webdav.startup.newerBody"),
  }
}

export function BackupSchedulerProvider({ children }: { children: React.ReactNode }) {
  const t = useTranslations("settings.data.webdav.startup")

  useEffect(() => {
    if (process.env.NODE_ENV === "test" || typeof window === "undefined") return

    const messages: ScheduledBackupMessages = {
      missingDestination: t("scheduledMissingDestination"),
      autoKeyUnavailable: t("autoKeyUnavailable"),
      syncPassphraseLocked: t("syncPassphraseLocked"),
      newerTitle: t("newerFound"),
      newerBody: t("newerBody"),
    }
    activeMessages = messages
    const backupLog = createLogger("data:backup-scheduler")
    const stop = startBackupScheduler({
      filesystem: tauriBackupFilesystem(),
      messages,
      deviceId: getDeviceId,
      log: (_level, message) => backupLog.warn(message),
    })
    return () => {
      stop()
      if (activeMessages === messages) activeMessages = null
    }
  }, [t])

  return <>{children}</>
}

async function withBackupOptions<T>(run: (options: ScheduledBackupOptions) => Promise<T>) {
  const { assertActive } = captureDatabaseScope()
  const messages = activeMessages ?? (await fallbackMessages())
  assertActive()
  return run({ filesystem: tauriBackupFilesystem(), messages, deviceId: getDeviceId })
}

export async function runOnce(): Promise<boolean> {
  return withBackupOptions(runScheduledBackupOnce)
}

export async function runOnceDetailed() {
  return withBackupOptions(runScheduledBackupDetailed)
}

/** Compatibility export used by existing focused tests and callers. */
export async function maybeUploadToWebDav(
  enabled: boolean,
  pkg: BackupPackageV3,
  plaintext: string
): Promise<void> {
  const { assertActive } = captureDatabaseScope()
  const messages = activeMessages ?? (await fallbackMessages())
  return maybeUploadShared(enabled, pkg, plaintext, messages, assertActive)
}
