/**
 * Host-neutral scheduled-backup runtime (ADR-0059).
 *
 * React/Tauri and the Node brain share this implementation. Host filesystem
 * access and translated user-facing messages are injected at the boundary;
 * package construction, encryption, retention, history, WebDAV sync, and the
 * periodic remote-newer notification remain single-source.
 */

import {
  backupRetentionCount,
  readBackupInterval,
  BackupIntervalChanged,
  type IntervalBackupPermit,
} from "./backup-interval"
import { scheduledDestinationPermit, listBackupDestinations } from "./destinations"
import type { BackupDestination } from "@/types/scheduler"
import { recordBackupReceipt, runRemoteBackupSyncNow } from "./destinations/sync-now"
import {
  buildBackupPackage,
  defaultExportFileName,
  serializePackage,
} from "@/lib/data/build-package"
import { getDefaultBackupPassphrase } from "@/lib/data/backup-key"
import {
  pruneScheduledBackups,
  scheduledBackupCompletedAt,
  shouldRunScheduledBackup,
} from "@/lib/data/scheduler"
import { encryptSnapshotBody } from "@/lib/data/destinations/webdav"
import { getSettings, saveSettings } from "@/lib/db/settings"
import { getDb } from "@/lib/db/schema"
import { sha256Hex } from "./crypto"
import { normalizedBackupPath, withBackupLock } from "./backup-write-lock"
import { loadPersistedSyncPassphrase } from "@/lib/webdav/passphrase-cache"
import { notifyIfRemoteNewer } from "@/lib/webdav/remote-newer-notify"
import type { BackupPackageV3, ExportOptions } from "@/lib/data/types"
import { attachPortableRetrievalKeys } from "@/lib/data/retrieval-key-backup"
import { buildBackupStream } from "./build-stream"

export const BACKUP_CHECK_INTERVAL_MS = 30 * 60 * 1000

export interface BackupFilesystem {
  /** Stable Host installation/partition identity when Web Storage is ephemeral. */
  installationId?: string
  /** Incremental, atomically committed file output on current desktop/headless hosts. */
  writeStream?(
    path: string,
    source: AsyncIterable<Uint8Array>,
    assertActive?: () => void,
    beforePublish?: () => Promise<void>
  ): Promise<number>
  writeTextFile(path: string, contents: string): Promise<void>
  readDirNames(path: string): Promise<string[]>
  remove(path: string): Promise<void>
  /** Optional file-size lookup used when `maxTotalMb` is configured. */
  statSize?(path: string): Promise<number | null>
}

/** Shared local file path for both interval and cron schedulers. */
export async function writeEncryptedLocalBackup(
  filesystem: BackupFilesystem,
  target: string,
  options: ExportOptions,
  passphrase: string,
  signal?: AbortSignal,
  intervalPermit?: IntervalBackupPermit
): Promise<{
  sizeBytes: number
  deviceId?: string
  deviceLabel?: string
  basePackage?: BackupPackageV3
}> {
  const db = getDb()
  return withBackupLock(`file:${normalizedBackupPath(target)}`, async () => {
    const assertCurrent = () => {
      signal?.throwIfAborted()
      if (getDb() !== db) throw new Error("backup_owner_changed")
    }
    const beforePublish = intervalPermit
      ? async () => {
          await readBackupInterval(intervalPermit)
          assertCurrent()
        }
      : undefined
    assertCurrent()
    if (filesystem.writeStream) {
      await beforePublish?.()
      let device: { id?: string; label?: string } | undefined
      async function* source() {
        let first = true
        for await (const chunk of buildBackupStream(options, { encryption: { passphrase } })) {
          assertCurrent()
          if (first) {
            first = false
            // The producer emits its small cleartext manifest as the first record.
            device = JSON.parse(new TextDecoder().decode(chunk)).manifest?.device
          }
          yield chunk
        }
        assertCurrent()
      }
      const sizeBytes = await filesystem.writeStream(target, source(), assertCurrent, beforePublish)
      assertCurrent()
      return { sizeBytes, deviceId: device?.id, deviceLabel: device?.label }
    }
    // Compatibility for injected hosts that have not adopted the streaming seam.
    // The v3 builder enforces its serialization ceiling before reading source bytes.
    const basePackage = await buildBackupPackage(options)
    const pkg = await attachPortableRetrievalKeys(basePackage, passphrase)
    const body = await encryptSnapshotBody(serializePackage(pkg), pkg, passphrase)
    await beforePublish?.()
    assertCurrent()
    await filesystem.writeTextFile(target, body)
    assertCurrent()
    return {
      sizeBytes: new TextEncoder().encode(body).byteLength,
      deviceId: pkg.manifest.device?.id,
      deviceLabel: pkg.manifest.device?.label,
      basePackage,
    }
  })
}

export interface ScheduledBackupMessages {
  missingDestination: string
  autoKeyUnavailable: string
  syncPassphraseLocked: string
  newerTitle: string
  newerBody: string
}

export interface ScheduledBackupOptions {
  filesystem: BackupFilesystem | null
  messages: ScheduledBackupMessages
  now?: () => Date
  signal?: AbortSignal
  /**
   * This device's per-install id (`getDeviceId`, `lib/device/device-identity.ts`),
   * which names the backup's owner when `filesystem` names no installation.
   * Injected like the filesystem: the device module sits above this runtime.
   */
  deviceId?: () => Promise<string | null>
}

export type BackupTickOutcome =
  | { status: "completed"; unrecorded?: BackupDestination[] }
  | { status: "skipped"; reason: "disabled" | "not-due" | "changed" }
  | { status: "failed"; reason: string }

export async function runScheduledBackupOnce(opts: ScheduledBackupOptions): Promise<boolean> {
  return (await runScheduledBackupDetailed(opts)).status === "completed"
}

export async function runScheduledBackupDetailed(
  opts: ScheduledBackupOptions
): Promise<BackupTickOutcome> {
  const db = getDb()
  return withBackupLock(`interval:${db.name}`, () => runIntervalBackup(opts, db))
}

async function runIntervalBackup(
  opts: ScheduledBackupOptions,
  db: ReturnType<typeof getDb>
): Promise<BackupTickOutcome> {
  const assertActive = () => {
    opts.signal?.throwIfAborted()
    if (getDb() !== db) throw new Error("backup_owner_changed")
  }
  assertActive()
  const destinations = listBackupDestinations()
  const settings = await getSettings({ db, assertActive })
  assertActive()
  const config = settings.backupAutoSchedule
  if (!config?.enabled) return { status: "skipped", reason: "disabled" }
  const passphrase = await getDefaultBackupPassphrase()
  assertActive()
  // The random host auto-key makes imported progress from another host ineligible.
  // No key or fingerprint is emitted into notifications or telemetry.
  const scope = passphrase ? await sha256Hex(`${db.name}:${passphrase}`) : undefined
  assertActive()
  const directoryIdentity = normalizedBackupPath(config.dirPath ?? "")
  const stillScheduled = (current: typeof settings) => {
    const policy = current.backupAutoSchedule
    return (
      policy?.enabled === true && normalizedBackupPath(policy.dirPath ?? "") === directoryIdentity
    )
  }
  const prior = config.lastLocalRun
  const now = opts.now?.().getTime() ?? Date.now()
  const lastSuccessAt =
    prior?.scope === scope &&
    prior?.directory === directoryIdentity &&
    prior?.content === "interval-full-v1" &&
    Number.isFinite(prior.completedAt) &&
    prior.completedAt <= now
      ? prior.completedAt
      : undefined
  if (
    !shouldRunScheduledBackup({
      config,
      lastSuccessAt,
      now,
    })
  ) {
    return { status: "skipped", reason: "not-due" }
  }
  if (!opts.filesystem || !config.dirPath) {
    await recordBackupReceipt({
      completedAt: Date.now(),
      type: "scheduled",
      success: false,
      encryption: "auto-key",
      errorMessage: opts.messages.missingDestination,
    })
    return { status: "failed", reason: opts.messages.missingDestination }
  }

  try {
    if (!passphrase) throw new Error(opts.messages.autoKeyUnavailable)
    const installationId =
      opts.filesystem.installationId ?? ((await opts.deviceId?.()) || undefined)
    assertActive()
    const fileTime = opts.now?.() ?? new Date()
    const fileName = defaultExportFileName(fileTime, "encrypted", installationId).replace(
      "-owner-",
      `-interval-${fileTime.toISOString().replace(/[-:.]/g, "")}-owner-`
    )
    const ownerSuffix = fileName.match(/-owner-[a-f0-9]{64}\.enc\.cbk$/)?.[0]
    if (!ownerSuffix) throw new Error("backup_owner_missing")
    const sep = config.dirPath.includes("\\") ? "\\" : "/"
    const directory = config.dirPath.replace(/[/\\]+$/, "")
    const target = `${directory}${sep}${fileName}`

    const written = await writeEncryptedLocalBackup(
      opts.filesystem,
      target,
      { includeSessions: true, includeApiKey: false },
      passphrase,
      opts.signal,
      stillScheduled
    )
    assertActive()
    const completedAt = opts.now?.().getTime() ?? Date.now()
    // Re-read preferences after the write: a user's destination/interval edit must
    // not be overwritten by the settings snapshot taken before a long export.
    try {
      await saveSettings(
        (current) =>
          current.backupAutoSchedule && stillScheduled(current)
            ? {
                backupAutoSchedule: {
                  ...current.backupAutoSchedule,
                  lastRunAt: new Date(completedAt).toISOString(),
                  lastLocalRun: {
                    scope: scope!,
                    directory: directoryIdentity,
                    content: "interval-full-v1",
                    completedAt,
                  },
                },
              }
            : {},
        { mirrorToHost: false, scope: { db, assertActive } }
      )
    } catch {
      assertActive()
      // A metadata failure cannot undo a committed file; the next tick retries.
    }

    const readPolicy = async () => {
      const current = await getSettings({ db, assertActive }).catch(() => undefined)
      assertActive()
      return current && stillScheduled(current) ? current : undefined
    }
    const latestSettings = await readPolicy()
    const latestConfig = latestSettings?.backupAutoSchedule
    const retainCount = latestSettings && backupRetentionCount(latestSettings)
    if (latestConfig && retainCount !== undefined) {
      try {
        const names = await opts.filesystem.readDirNames(config.dirPath)
        assertActive()
        const maxTotalBytes =
          typeof latestConfig.maxTotalMb === "number" &&
          Number.isFinite(latestConfig.maxTotalMb) &&
          latestConfig.maxTotalMb > 0
            ? Math.round(latestConfig.maxTotalMb * 1024 * 1024)
            : undefined
        const rawCandidates = names.flatMap((name) => {
          if (!name.endsWith(ownerSuffix)) return []
          const timestamp = scheduledBackupCompletedAt(name)
          if (timestamp === null) return []
          return [
            {
              name: `${directory}${sep}${name}`,
              completedAt: name === fileName ? completedAt : timestamp,
            },
          ]
        })
        const statSize = opts.filesystem.statSize
        const toRemove = maxTotalBytes
          ? pruneScheduledBackups(
              await Promise.all(
                rawCandidates.map(async (entry) => {
                  if (entry.name === target) return { ...entry, sizeBytes: written.sizeBytes }
                  if (!statSize) return entry
                  try {
                    const size = await statSize(entry.name)
                    return size != null ? { ...entry, sizeBytes: size } : entry
                  } catch {
                    return entry
                  }
                })
              ),
              retainCount,
              target,
              maxTotalBytes
            )
          : pruneScheduledBackups(rawCandidates, retainCount, target)
        for (const candidate of toRemove) {
          const current = (await readPolicy())?.backupAutoSchedule
          if (
            !current ||
            current.retainCount !== retainCount ||
            current.maxTotalMb !== latestConfig.maxTotalMb
          )
            break
          try {
            assertActive()
            await opts.filesystem.remove(candidate.name)
          } catch {
            // Retention is best-effort; the completed backup remains valid.
          }
        }
      } catch {
        // Directory enumeration/permissions failure is non-fatal.
      }
    }

    assertActive()
    const unrecorded: BackupDestination[] = []
    const recorded = await recordBackupReceipt({
      completedAt,
      type: "scheduled",
      success: true,
      encryption: "auto-key",
      sizeBytes: written.sizeBytes,
      filename: fileName,
      deviceId: written.deviceId,
      deviceLabel: written.deviceLabel,
      destination: "local",
      producer: "interval",
    })

    if (!recorded) unrecorded.push("local")
    assertActive()
    let sharedBasePackage = written.basePackage
    for (const entry of destinations) {
      if (!latestSettings) break
      if (!entry.pluginId && !entry.intervalEnabled?.(latestSettings, settings)) continue
      const current = await readPolicy()
      if (!current) break
      const intervalPermit = scheduledDestinationPermit(entry, settings, stillScheduled)
      if (!intervalPermit(current)) continue
      const outcome = await runRemoteBackupSyncNow(
        entry.id as Parameters<typeof runRemoteBackupSyncNow>[0],
        "",
        {
          intervalPermit,
          signal: opts.signal,
          historyType: "scheduled",
          producer: "interval",
          basePackage: sharedBasePackage,
          onBasePackageBuilt: (pkg) => {
            sharedBasePackage ??= pkg
          },
          assertActive,
          missingPassphraseMessage: opts.messages.syncPassphraseLocked,
        }
      )
      assertActive()
      if (outcome.receiptUnknown) unrecorded.push(entry.id)
    }

    return { status: "completed", ...(unrecorded.length && { unrecorded }) }
  } catch (error) {
    assertActive()
    if (error instanceof BackupIntervalChanged) return { status: "skipped", reason: "changed" }
    const reason = error instanceof Error ? error.message : String(error)
    await recordBackupReceipt({
      completedAt: Date.now(),
      type: "scheduled",
      success: false,
      encryption: "auto-key",
      errorMessage: reason,
    })
    return { status: "failed", reason }
  }
}

export async function maybeUploadToWebDav(
  enabled: boolean,
  pkg: BackupPackageV3,
  _plaintext: string,
  messages: Pick<ScheduledBackupMessages, "syncPassphraseLocked">,
  assertActive: () => void = () => undefined
): Promise<void> {
  assertActive()
  if (!enabled) return
  await runRemoteBackupSyncNow("webdav", "", {
    basePackage: pkg,
    producer: "interval",
    historyType: "scheduled",
    missingPassphraseMessage: messages.syncPassphraseLocked,
    assertActive,
  })
}

export interface BackupSchedulerLoopOptions extends ScheduledBackupOptions {
  intervalMs?: number
  log?: (level: "warn", message: string) => void
}

/** Start the initial + periodic backup/WebDAV check and return its teardown. */
export function startBackupScheduler(opts: BackupSchedulerLoopOptions): () => void {
  const controller = new AbortController()
  const { signal } = controller
  let running = false
  const tick = async (): Promise<void> => {
    if (running || signal.aborted) return
    running = true
    const db = getDb()
    try {
      await loadPersistedSyncPassphrase()
      if (signal.aborted || getDb() !== db) return
      const outcome = await runScheduledBackupDetailed({ ...opts, signal })
      if (signal.aborted || getDb() !== db) return
      if (outcome.status === "completed" && outcome.unrecorded?.length)
        opts.log?.("warn", "backup_receipt_unrecorded")
      await notifyIfRemoteNewer({ title: opts.messages.newerTitle, body: opts.messages.newerBody })
    } catch (error) {
      if (!signal.aborted)
        opts.log?.("warn", error instanceof Error ? error.message : String(error))
    } finally {
      running = false
    }
  }

  void tick()
  const handle = globalThis.setInterval(
    () => void tick(),
    opts.intervalMs ?? BACKUP_CHECK_INTERVAL_MS
  )
  return () => {
    controller.abort()
    globalThis.clearInterval(handle)
  }
}
