/** Pins one restore to the account database and runtime target it was started for. */
import {
  captureDatabaseScope,
  DatabaseScopeChangedError,
  type DatabaseScopeSnapshot,
} from "@/lib/db/schema"
import { getRuntimeTargetScopeKey } from "@/lib/runtime/runtime-target-context"
import type { ImportSummary } from "./types"

/**
 * Capture this when the person picks what to restore, and pass it on as
 * `expectedScope`. A switch of account or runtime target afterwards, or a
 * lock, makes every later check fail, so nothing read for one database is
 * written to another.
 */
export function captureRestoreTarget(): DatabaseScopeSnapshot {
  const database = captureDatabaseScope()
  const runtimeTarget = getRuntimeTargetScopeKey()
  return {
    databaseName: database.databaseName,
    databaseEpoch: database.databaseEpoch,
    isActive: () => database.isActive() && getRuntimeTargetScopeKey() === runtimeTarget,
    assertActive() {
      database.assertActive()
      if (getRuntimeTargetScopeKey() !== runtimeTarget) {
        throw new DatabaseScopeChangedError(database.databaseName, "another runtime target")
      }
    },
  }
}

/** The restore stopped because its target is no longer the active one. */
export function isRestoreTargetChanged(error: unknown): boolean {
  if (error instanceof PartialBackupRestoreError) return isRestoreTargetChanged(error.cause)
  return error instanceof DatabaseScopeChangedError
}

/**
 * A restore that failed after part of it was committed, so the UI can report
 * what the target already holds.
 */
export class PartialBackupRestoreError extends Error {
  readonly code = "partial_backup_restore"
  constructor(
    message: string,
    readonly partialSummary: ImportSummary,
    readonly failedSection?: string,
    options?: { cause?: unknown }
  ) {
    super(message, options)
    this.name = "PartialBackupRestoreError"
  }
}

/** `error` as it is to be thrown once the writes counted in `summary` are committed. */
export function asPartialRestore(
  error: unknown,
  summary: ImportSummary,
  failedSection: string | undefined
): unknown {
  const wrote = [summary.added, summary.overwritten].some((counts) =>
    Object.values(counts).some((count) => count > 0)
  )
  if (!wrote || error instanceof PartialBackupRestoreError) return error
  return new PartialBackupRestoreError(
    error instanceof Error ? error.message : String(error),
    summary,
    failedSection,
    { cause: error }
  )
}

/** The restore finished, but some of what the backup held is not in place. */
export function isRestoreIncomplete(summary: ImportSummary): boolean {
  return Boolean(summary.localStorage?.errors.length || summary.missingPetAssets?.length)
}
