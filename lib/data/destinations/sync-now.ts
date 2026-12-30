/**
 * Manual "Sync now" for the remote backup destinations other than WebDAV
 * (GitHub / Google Drive) — the same pipeline `lib/webdav/sync-now.ts` runs:
 * build the full package, encrypt with the sync passphrase, upload through
 * the destination dispatcher, record a history row (with `destination`), and
 * cache the passphrase for the session. Shared by the settings cards and any
 * future caller (mobile trigger, agent tool).
 */

import { loggers } from "@cognia/logging"
import type { IntervalBackupPermit } from "@/lib/data/backup-interval"
import { buildBackupPackage, serializePackage } from "@/lib/data/build-package"
import { withBackupLock } from "@/lib/data/backup-write-lock"
import { attachPortableRetrievalKeys } from "@/lib/data/retrieval-key-backup"
import { appendBackupHistory, type BackupHistoryType } from "@/lib/db/backup-history"
import {
  getSyncPassphrase,
  persistSyncPassphrase,
  setSyncPassphrase,
} from "@/lib/webdav/passphrase-cache"
import { captureDatabaseScope, getDb } from "@/lib/db/schema"
import type { BackupPackageV3 } from "@/lib/data/types"
import type { BackupDestination } from "@/types/scheduler"
import {
  dispatchBackupDestination,
  readBackupDestinationReadiness,
  getBackupDestination,
} from "./index"
import { encryptSnapshotBody, webdavSnapshotName } from "./webdav"

export type RemoteBackupSyncPhase = "building" | "encrypting" | "uploading" | "done"

export type RemoteBackupSyncDestination = Extract<
  BackupDestination,
  "github" | "googledrive" | "webdav" | `plugin:${string}/${string}`
>

export interface RemoteBackupSyncNowOptions {
  credentialContext?: import("@/lib/execution/personal-credential").PersonalCredentialContext
  missingPassphraseMessage?: string
  basePackage?: BackupPackageV3
  /** Invoked when this call builds a fresh `BackupPackageV3`, letting multi-destination callers reuse it. */
  onBasePackageBuilt?: (pkg: BackupPackageV3) => void
  producer?: "interval" | "cron"
  intervalPermit?: IntervalBackupPermit
  assertActive?: () => void
  signal?: AbortSignal
  historyType?: BackupHistoryType
  onProgress?: (phase: RemoteBackupSyncPhase) => void
  /** Test seam. */
  dispatch?: typeof dispatchBackupDestination
}

type RemoteBackupSyncOutcome = ({ ok: true; target?: string } | { ok: false; error: string }) & {
  receiptUnknown?: true
}

export async function recordBackupReceipt(row: Parameters<typeof appendBackupHistory>[0]) {
  try {
    await appendBackupHistory(row)
    return true
  } catch {
    loggers.export.warn("Could not record backup receipt", {
      destination: row.destination,
      producer: row.producer,
      success: row.success,
    })
    return false
  }
}

export async function runRemoteBackupSyncNow(
  destination: RemoteBackupSyncDestination,
  passphrase: string,
  opts: RemoteBackupSyncNowOptions = {}
): Promise<RemoteBackupSyncOutcome> {
  const db = getDb()
  return withBackupLock(`db-op:${db.name}`, () =>
    runRemoteBackupSyncNowLocked(db, destination, passphrase, opts)
  )
}

async function runRemoteBackupSyncNowLocked(
  db: ReturnType<typeof getDb>,
  destination: RemoteBackupSyncDestination,
  passphrase: string,
  opts: RemoteBackupSyncNowOptions
): Promise<RemoteBackupSyncOutcome> {
  const historyType = opts.historyType ?? "manual"
  const onProgress = opts.onProgress ?? (() => undefined)
  const dispatch = opts.dispatch ?? dispatchBackupDestination

  const assertActive = () => {
    opts.signal?.throwIfAborted()
    opts.assertActive?.()
    if (getDb() !== db) throw new Error("backup_owner_changed")
  }
  // Waiting for the lock may have outlived the account this backup is for.
  if (getDb() !== db) return { ok: false, error: "backup_owner_changed" }
  const scope = captureDatabaseScope()
  const pass = passphrase || getSyncPassphrase() || ""
  if (!pass) {
    const error = opts.missingPassphraseMessage ?? "A sync passphrase is required."
    const recorded = await recordBackupReceipt({
      completedAt: Date.now(),
      type: historyType,
      success: false,
      encryption: "passphrase",
      destination,
      producer: opts.producer,
      errorMessage: error,
      result: { status: "skipped", reasonKey: "syncPassphraseLocked" },
    })
    return { ok: false, error, ...(!recorded && { receiptUnknown: true }) }
  }

  try {
    assertActive()
    if (!opts.dispatch) {
      const readiness = await readBackupDestinationReadiness(
        destination,
        opts.signal,
        Boolean(pass),
        opts.credentialContext
      )
      assertActive()
      if (readiness.state !== "ready") {
        const unavailable = !getBackupDestination(destination)
        const error = unavailable
          ? "destination unavailable on this runtime"
          : `skipped: not ready (${readiness.reasonKey ?? readiness.state})`
        const recorded = await recordBackupReceipt({
          completedAt: Date.now(),
          type: historyType,
          success: false,
          encryption: "passphrase",
          destination,
          producer: opts.producer,
          errorMessage: error,
          result: {
            status: unavailable ? "failed" : "skipped",
            reasonKey: readiness.reasonKey,
          },
        })
        return { ok: false, error, ...(!recorded && { receiptUnknown: true }) }
      }
    }
    opts.signal?.throwIfAborted()
    onProgress("building")
    let basePackage = opts.basePackage
    if (!basePackage) {
      basePackage = await buildBackupPackage({ includeSessions: true, includeApiKey: false })
      opts.onBasePackageBuilt?.(basePackage)
    }
    const pkg = await attachPortableRetrievalKeys(basePackage, pass)
    const plaintext = serializePackage(pkg)
    onProgress("encrypting")
    const body = await encryptSnapshotBody(plaintext, pkg, pass)
    assertActive()
    const filename = webdavSnapshotName(pkg.manifest.exportedAt, pkg.manifest.device?.id)

    onProgress("uploading")
    const result = await dispatch(
      destination,
      body,
      {
        filename,
        exportedAt: pkg.manifest.exportedAt,
        sizeBytes: body.length,
      },
      assertActive,
      opts.signal,
      opts.credentialContext,
      ...(opts.intervalPermit ? ([opts.intervalPermit] as const) : [])
    )

    if (!result.cancelled) assertActive()
    if (getDb() !== db) throw new Error("backup_owner_changed")
    const recorded = await recordBackupReceipt({
      completedAt: Date.now(),
      type: historyType,
      success: result.ok,
      encryption: "passphrase",
      sizeBytes: result.ok ? body.length : undefined,
      filename: result.ok ? filename : undefined,
      errorMessage: result.ok ? undefined : result.error,
      deviceId: pkg.manifest.device?.id,
      deviceLabel: pkg.manifest.device?.label,
      destination,
      producer: opts.producer,
      result: {
        status: result.cancelled
          ? "cancelled"
          : result.ok
            ? "success"
            : result.uploadUncertain
              ? "upload-uncertain"
              : "failed",
        ...result.result,
      },
    })

    const receipt = recorded ? {} : { receiptUnknown: true as const }
    if (!result.ok) return { ok: false, error: result.error ?? "Upload failed.", ...receipt }

    if (passphrase) {
      setSyncPassphrase(passphrase, scope)
      await persistSyncPassphrase(passphrase, scope)
    }
    try {
      onProgress("done")
    } catch {
      loggers.export.warn("Backup completion observer failed", { destination })
    }
    return { ok: true, target: result.target, ...receipt }
  } catch (error) {
    if (getDb() !== db) return { ok: false, error: "backup_owner_changed" }
    const cancelled =
      opts.signal?.aborted || (error instanceof Error && error.name === "AbortError")
    const message = cancelled ? "cancelled" : error instanceof Error ? error.message : String(error)
    const recorded = await recordBackupReceipt({
      completedAt: Date.now(),
      type: historyType,
      success: false,
      encryption: "passphrase",
      destination,
      producer: opts.producer,
      errorMessage: message,
      result: { status: cancelled ? "cancelled" : "failed" },
    })
    return { ok: false, error: message, ...(!recorded && { receiptUnknown: true }) }
  }
}
