// Cron-driven backup executor. Reads the task payload (`BackupTaskPayload`),
// streams the local package with auto-key encryption to disk under
// `appDataDir()/backups/`, and records a `scheduled` row in `backupHistory`.
//
// Different from the interval-based `BackupSchedulerProvider`:
//
//   - That provider runs every 30 min and reads `appSettings.backupAutoSchedule`
//     for a single global schedule (interval days + retain count + dirPath).
//   - This executor handles arbitrary cron expressions created via the
//     `BackupScheduleDialog` and runs through the standard scheduler tab-lock
//     so only the leader tab fires it.
//
// Host gate: needs the host filesystem (`lib/scheduler/host-support.ts`), so it
// runs on the desktop and the headless Node backend and is refused with a structured
// reason elsewhere. The local leg writes through `lib/data/backup-host-filesystem`
// (Tauri plugin-fs on the desktop, the injected Node adapter on the brain).
// Destinations: `local` writes the auto-key-encrypted package to disk;
// `webdav` / `github` / `googledrive` upload a sync-passphrase-encrypted
// snapshot through `lib/data/destinations`; `all` does local + every remote.
// `convex` is deprecated.

import type { ScheduledTask, TaskExecution, TaskExecutorResult } from "@/types/scheduler"
import type {
  BackupDestination,
  BackupSelectionOptions,
  BackupTaskPayload,
  BackupTaskType,
} from "@/types/scheduler"
import {
  buildBackupPackage,
  defaultExportFileName,
  serializePackage,
} from "@/lib/data/build-package"
import type { ExportOptions } from "@/lib/data/types"
import { sha256Hex } from "@/lib/data/crypto"
import { getDefaultBackupPassphrase } from "@/lib/data/backup-key"
import {
  appendBackupHistory,
  type BackupHistoryEncryption,
  type BackupHistoryRow,
} from "@/lib/db/backup-history"
import { getDb } from "@/lib/db/schema"
import { getSettings } from "@/lib/db/settings"
import { BackupIntervalChanged } from "@/lib/data/backup-interval"
import { runAsScheduledRun } from "../execution-run"
import { assertTaskTypeSupportedOnHost } from "../host-support"
import { schedulerDb } from "../scheduler-db"
import { createTaskStepRetry } from "../retry-policy"
import { readRetryAttempts, retryChainRevision } from "../task-revision"
import { loggers } from "@cognia/logging"
import {
  BackupUploadRejected,
  dispatchBackupDestination,
  remoteLegsFor,
  readBackupDestinationReadiness,
  getBackupDestination,
  scheduledDestinationPermit,
} from "@/lib/data/destinations"
import { isDeprecatedBackupDestination } from "@/lib/data/destinations/config"
import { encryptSnapshotBody, webdavSnapshotName } from "@/lib/data/destinations/webdav"
import {
  backupDirectoryPermit,
  resolveBackupHostFilesystem,
} from "@/lib/data/backup-host-filesystem"
import { getSyncPassphrase } from "@/lib/webdav/passphrase-cache"
import { attachPortableRetrievalKeys } from "@/lib/data/retrieval-key-backup"
import { writeEncryptedLocalBackup } from "@/lib/data/backup-scheduler"

const log = loggers.scheduler

type ExecutorResult = TaskExecutorResult

/**
 * Map the schedule's user-facing selection to an exact payload contract.
 */
function payloadToBuildOptions(
  type: BackupTaskType | undefined,
  options: BackupSelectionOptions | undefined
): ExportOptions {
  // The cron path always omits the API key — it's a long-lived encrypted-file
  // sitting on disk; baking the API key in would be a leak.
  const base = { includeApiKey: false } as const
  if (type === "sessions") {
    return {
      ...base,
      includeSessions: true,
      includeSettings: false,
      includeCoreData: false,
      includePlugins: false,
      includeLocalStorage: false,
    }
  }
  if (type === "settings") {
    return {
      ...base,
      includeSessions: false,
      includeSettings: true,
      includeCoreData: false,
      includePlugins: false,
      includeLocalStorage: true,
      includeArtifacts: false,
    }
  }
  if (type === "plugins") {
    return {
      ...base,
      includeSessions: false,
      includeSettings: false,
      includeCoreData: false,
      includePlugins: true,
      includeLocalStorage: false,
    }
  }
  if (type === "all") {
    return {
      ...base,
      includeSessions: true,
      includeSettings: true,
      includeCoreData: true,
      includePlugins: true,
      includeLocalStorage: true,
      includeArtifacts: true,
    }
  }
  return {
    ...base,
    includeSessions: options?.includeSessions ?? true,
    includeSettings: options?.includeSettings ?? true,
    includeCoreData: options?.includeIndexedDB ?? true,
    includePlugins: false,
    includeLocalStorage: true,
    includeArtifacts: options?.includeArtifacts ?? true,
  }
}

// Destinations the executor fires. `local`/`undefined` → host filesystem;
// `webdav` / `github` / `googledrive` → the matching remote uploader; `all` →
// local + every remote. A destination is supported iff it targets at least one
// wired backend — `convex` is deprecated (see `lib/data/destinations/config.ts`).
function wantsLocal(destination: BackupDestination | undefined): boolean {
  return destination === undefined || destination === "local" || destination === "all"
}

function isSupportedDestination(destination: BackupDestination | undefined): boolean {
  if (isDeprecatedBackupDestination(destination)) return false
  return wantsLocal(destination) || remoteLegsFor(destination).length > 0
}

type ReceiptResult = NonNullable<BackupHistoryRow["result"]>
type LegOutcome = {
  status: ReceiptResult["status"] | "unattempted" | "receipt-unknown"
  target?: string
  sizeBytes?: number
  filename?: string
  failed?: boolean
  skipped?: boolean
  cancelled?: boolean
  error?: string
  receiptError?: string
}

export async function executeBackupTask(
  task: ScheduledTask,
  execution: TaskExecution,
  signal: AbortSignal
): Promise<ExecutorResult> {
  const payload = (task.payload ?? {}) as Partial<BackupTaskPayload>
  // Only a remote destination uses somebody's login, so only it needs a run.
  return remoteLegsFor(payload.destination).length > 0
    ? runAsScheduledRun(task, execution, signal, (runId) =>
        runBackupTask(task, execution, signal, runId)
      )
    : runBackupTask(task, execution, signal)
}

async function runBackupTask(
  task: ScheduledTask,
  execution: TaskExecution,
  _signal: AbortSignal,
  executionRunId?: string
): Promise<ExecutorResult> {
  const db = getDb()
  const assertActive = () => {
    _signal.throwIfAborted()
    if (getDb() !== db) throw new Error("backup_owner_changed")
  }
  const home = schedulerDb.pinned()
  const payload = (task.payload ?? {}) as Partial<BackupTaskPayload>
  const destination = payload.destination
  const plannedRemoteLegs = remoteLegsFor(destination)

  if (!isSupportedDestination(destination)) {
    const error = isDeprecatedBackupDestination(destination)
      ? `Backup destination "${destination}" is deprecated and no longer supported; edit the task to pick local / webdav / github / googledrive.`
      : `Backup destination "${destination}" is not supported in cognia-next; only "local"/"webdav"/"github"/"googledrive"/"all" are wired up.`
    await safelyAppendFailure(error, "auto-key", destination)
    return { success: false, error }
  }

  const refused = assertTaskTypeSupportedOnHost(task.type)
  if (refused) {
    await safelyAppendFailure(refused.error, "auto-key", destination)
    return refused
  }

  const planned: BackupDestination[] = [
    ...(wantsLocal(destination) ? ["local" as const] : []),
    ...plannedRemoteLegs,
  ]
  const entries = new Map(plannedRemoteLegs.map((leg) => [leg, getBackupDestination(leg)]))
  const output: Record<string, LegOutcome> = {}
  for (const leg of planned) output[leg] = { status: "unattempted" }
  const origin = execution.originExecutionId ?? execution.id
  const revision = retryChainRevision(execution)
  const snapshotId = await sha256Hex(JSON.stringify([task.id, origin, revision]))
  const receiptPrefix = revision
    ? `bh_cron_v2:${snapshotId}`
    : `bh_cron:${encodeURIComponent(task.id)}:${encodeURIComponent(origin)}`
  const receiptId = (leg: BackupDestination) => `${receiptPrefix}:${encodeURIComponent(leg)}`
  const retryStep = createTaskStepRetry(task.config, execution.retryAttempt, _signal)
  const checkpoint = async () => {
    await home.checkpointExecution(execution, output).catch((error: unknown) => {
      log.error("Could not record backup progress", { executionId: execution.id, error })
    })
  }
  const record = async (
    leg: BackupDestination,
    result: ReceiptResult,
    details: Omit<LegOutcome, "status">
  ) => {
    const success = result.status === "success"
    output[leg] = { ...details, status: success ? "receipt-unknown" : result.status }
    if (success || result.status === "upload-uncertain") await checkpoint()
    const completedAt = Date.now()
    const write = async () => {
      if (getDb() !== db) throw new Error("backup_owner_changed")
      await appendBackupHistory({
        id: receiptId(leg),
        completedAt,
        type: "scheduled",
        success,
        encryption: leg === "local" ? "auto-key" : "passphrase",
        sizeBytes: details.sizeBytes,
        filename: details.filename,
        destination: leg,
        producer: "cron",
        errorMessage: details.error,
        result,
      })
    }
    try {
      if (success && !_signal.aborted) await retryStep(write)
      else await write()
      output[leg].status = result.status
    } catch (error) {
      output[leg].receiptError = error instanceof Error ? error.message : String(error)
    }
  }
  const failure = (leg: BackupDestination, error: string) =>
    record(leg, { status: "failed" }, { failed: true, error })
  const cancel = (leg: BackupDestination) =>
    record(leg, { status: "cancelled" }, { cancelled: true, error: "cancelled" })
  const pending = (leg: BackupDestination) => output[leg].status === "unattempted"

  try {
    assertActive()
    const settings = await getSettings({ db, assertActive })
    assertActive()
    if (execution.retryAttempt > 0) {
      const [{ attempts: chain }, receipts] = await Promise.all([
        readRetryAttempts(home, execution, _signal),
        db.backupHistory.bulkGet(planned.map(receiptId)),
      ])
      assertActive()
      if (!chain.length && !receipts.some(Boolean)) {
        return {
          success: false,
          retryable: false,
          output,
          error: "Previous backup progress is unavailable.",
        }
      }
      for (const [i, leg] of planned.entries()) {
        const receipt = receipts[i]
        if (receipt?.result?.status === "upload-uncertain") {
          output[leg] = {
            status: "upload-uncertain",
            error: receipt.errorMessage,
            filename: receipt.filename,
          }
          continue
        }
        if (receipt?.success) {
          output[leg] = {
            status: "success",
            filename: receipt.filename,
            sizeBytes: receipt.sizeBytes,
          }
          continue
        }
        for (const run of chain) {
          const previous = run.output?.[leg] as LegOutcome | undefined
          if (!previous) continue
          if (previous.status === "receipt-unknown") {
            await record(
              leg,
              { status: "success" },
              {
                target: previous.target,
                filename: previous.filename,
                sizeBytes: previous.sizeBytes,
              }
            )
            break
          }
          if (previous.status === "success" || previous.status === "upload-uncertain") {
            output[leg] = previous
            break
          }
        }
      }
    }

    const buildOpts = payloadToBuildOptions(payload.backupType, payload.options)
    let basePackage: Awaited<ReturnType<typeof buildBackupPackage>> | undefined
    if (wantsLocal(destination) && pending("local")) {
      try {
        const host = await resolveBackupHostFilesystem()
        const dir = host ? await host.resolveBackupDir(settings) : null
        assertActive()
        if (!host || !dir) {
          const error = host
            ? "Local backup skipped — no backup directory is configured on this host (Settings → Data → Auto backup directory)."
            : "Local backup skipped — this host has no filesystem for backups."
          await record("local", { status: "skipped" }, { skipped: true, error })
        } else {
          const passphrase = await getDefaultBackupPassphrase()
          assertActive()
          if (!passphrase) throw new Error("Auto-key not available on this runtime.")
          const filename = defaultExportFileName(
            new Date(),
            "encrypted",
            host.filesystem.installationId
          ).replace(".enc.cbk", `-cron-${snapshotId}.enc.cbk`)
          const target = host.join(dir, filename)
          const written = await writeEncryptedLocalBackup(
            host.filesystem,
            target,
            buildOpts,
            passphrase,
            _signal,
            backupDirectoryPermit(host, dir)
          )
          basePackage = written.basePackage
          await record(
            "local",
            { status: "success" },
            { target, sizeBytes: written.sizeBytes, filename }
          )
        }
      } catch (error) {
        assertActive()
        if (error instanceof BackupIntervalChanged) await cancel("local")
        else await failure("local", error instanceof Error ? error.message : String(error))
      }
    }

    assertActive()
    const syncPass = getSyncPassphrase()
    const ready: BackupDestination[] = []
    for (const leg of plannedRemoteLegs.filter(pending)) {
      const readiness = await readBackupDestinationReadiness(leg, _signal, undefined, {
        executionRunId,
      })
      assertActive()
      if (readiness.state === "ready" && syncPass) {
        ready.push(leg)
      } else {
        const unavailable = !getBackupDestination(leg)
        const error = unavailable
          ? "destination unavailable on this runtime"
          : `skipped: not ready (${readiness.reasonKey ?? readiness.state})${readiness.reasonKey === "syncPassphraseLocked" ? "; unlock the sync passphrase" : ""}`
        await record(
          leg,
          { status: unavailable ? "failed" : "skipped", reasonKey: readiness.reasonKey },
          { skipped: !unavailable, failed: unavailable, error }
        )
      }
    }

    if (syncPass && ready.length) {
      // The scheduler retries a wholly failed run. With any confirmed or
      // uncertain write, finish safe retries here against the same snapshot.
      const hasPriorWrite = () =>
        Object.values(output).some(
          ({ status }) =>
            status === "success" || status === "receipt-unknown" || status === "upload-uncertain"
        )
      const prepare = async () => {
        assertActive()
        const pkg = await attachPortableRetrievalKeys(
          basePackage ?? (await buildBackupPackage(buildOpts)),
          syncPass
        )
        const body = await encryptSnapshotBody(serializePackage(pkg), pkg, syncPass)
        const filename = webdavSnapshotName(pkg.manifest.exportedAt, pkg.manifest.device?.id)
        return {
          body,
          meta: { filename, exportedAt: pkg.manifest.exportedAt, sizeBytes: body.length },
        }
      }
      const preparation = hasPriorWrite() ? retryStep(prepare) : prepare()
      const snapshot = await preparation.catch((error: unknown) => {
        assertActive()
        for (const leg of ready) {
          output[leg] = {
            status: "unattempted",
            failed: true,
            error: error instanceof Error ? error.message : String(error),
          }
        }
      })
      if (snapshot) {
        const { body, meta } = snapshot
        const upload = async (leg: BackupDestination) => {
          assertActive()
          let result
          try {
            result = await dispatchBackupDestination(
              leg,
              body,
              meta,
              assertActive,
              _signal,
              {
                executionRunId,
              },
              scheduledDestinationPermit(entries.get(leg), settings)
            )
          } catch (error) {
            assertActive()
            output[leg] = {
              status: "upload-uncertain",
              error: error instanceof Error ? error.message : String(error),
            }
            await checkpoint()
            return
          }
          if (result.cancelled) await cancel(leg)
          else if (result.uploadUncertain) {
            await record(
              leg,
              { status: "upload-uncertain" },
              { error: result.error, filename: meta.filename }
            )
          } else if (result.ok) {
            await record(
              leg,
              { status: "success", ...result.result },
              { target: result.target, sizeBytes: body.length, filename: meta.filename }
            )
          } else {
            output[leg] = { status: "failed", failed: true, error: result.error }
          }
        }
        const rejected = () => ready.filter((leg) => output[leg].status === "failed")
        try {
          await retryStep(async () => {
            for (const leg of ready) {
              if (pending(leg) || output[leg].status === "failed") await upload(leg)
            }
            const [first] = rejected()
            if (!first || !hasPriorWrite()) return
            await checkpoint()
            throw new BackupUploadRejected(output[first].error)
          })
        } catch (error) {
          if (!(error instanceof BackupUploadRejected)) throw error
        }
        for (const leg of rejected()) {
          await failure(leg, output[leg].error ?? `${leg} upload failed.`)
        }
      }
    }
    assertActive()
    await checkpoint()
    const outcomes = Object.values(output)
    const success = outcomes.some((leg) => leg.status === "success")
    if (success) return { success: true, output }
    const uncertain = outcomes.find(
      (leg) => leg.status === "upload-uncertain" || leg.status === "receipt-unknown"
    )
    return {
      success: false,
      output,
      ...(uncertain || outcomes.some((leg) => leg.cancelled) ? { retryable: false } : {}),
      error:
        uncertain?.receiptError ??
        uncertain?.error ??
        outcomes[0]?.error ??
        "No backup destination is ready.",
    }
  } catch (error) {
    if (getDb() !== db)
      return {
        success: false,
        retryable: false,
        output,
        error: "backup_owner_changed_or_cancelled",
      }
    if (_signal.aborted || (error instanceof Error && error.name === "AbortError")) {
      for (const leg of planned.filter(pending)) await cancel(leg)
      return { success: false, retryable: false, output, error: "cancelled" }
    }
    return { success: false, output, error: error instanceof Error ? error.message : String(error) }
  }
}

async function safelyAppendFailure(
  errorMessage: string,
  encryption: BackupHistoryEncryption = "auto-key",
  destination?: BackupDestination
): Promise<void> {
  try {
    await appendBackupHistory({
      completedAt: Date.now(),
      type: "scheduled",
      success: false,
      encryption,
      errorMessage,
      destination,
      producer: "cron",
      result: { status: "failed" },
    })
  } catch {
    // Don't let history failures mask the real error in the result.
  }
}

export const __TESTING__ = {
  payloadToBuildOptions,
  isSupportedDestination,
  wantsLocal,
}
