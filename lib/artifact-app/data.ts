/**
 * An Artifact App's data in the account database (ADR-0261 §1, §3, §4).
 *
 * Rows are keyed `[artifactId, key]` and live in `artifactAppData`; limits are
 * the frame protocol's own (`storage-protocol.ts`), checked here again because
 * the frame is untrusted. Before a publication writes for the first time, the
 * whole data set is copied into `artifactAppDataSnapshots` under that
 * publication, so a rollback can take the data back to how it was before the
 * switch. That copy is taken in the same transaction as the write it precedes.
 *
 * `createAppDataBackend` answers one app window's requests: it re-checks, on
 * every request, that the account database the launch was authorised against
 * is still the active one and that the Install still allows running, and it
 * remembers recent request IDs so a retried write is answered, not repeated.
 */
import { activeDatabaseEpoch, activeDatabaseName, getDb } from "@/lib/db/schema"
import {
  STORAGE_LIMITS,
  checkStorageWrite,
  createStorageRequestLedger,
  isStorageJson,
  storageError,
  storageTotalBytes,
  validateStorageKey,
  type StorageEntry,
  type StorageJson,
  type StorageRequest,
  type StorageResponse,
} from "@/lib/artifacts/runtime/storage-protocol"
import type { ArtifactStorageBackend } from "@/lib/artifacts/runtime/storage-host"
import type { ArtifactAppDataRow, ArtifactAppDataSnapshot } from "@/types/artifact-app/install"

/**
 * An app's data as the frame starts from it. Rows a restore or another writer
 * left that are not a valid key and JSON value are left out: the frame only
 * ever sees what it could have written itself.
 */
export async function readAppDataEntries(artifactId: string): Promise<StorageEntry[]> {
  const rows = await getDb().artifactAppData.where("artifactId").equals(artifactId).toArray()
  return rows
    .filter((row) => validateStorageKey(row.key) === null && isStorageJson(row.value))
    .map((row) => [row.key, row.value] as const)
}

/** What the account database the request was authorised against looks like. */
export interface AppDataScope {
  artifactId: string
  /** The publication the window runs; its first write takes the snapshot. */
  publicationId: string
  databaseName: string
  databaseEpoch: number
}

/** Capture the active database for a scope. */
export function captureDatabaseScope(): Pick<AppDataScope, "databaseName" | "databaseEpoch"> {
  return { databaseName: activeDatabaseName(), databaseEpoch: activeDatabaseEpoch() }
}

function scopeIsCurrent(scope: AppDataScope): boolean {
  return (
    activeDatabaseName() === scope.databaseName && activeDatabaseEpoch() === scope.databaseEpoch
  )
}

export interface AppDataBackendOptions {
  now?: () => number
}

/**
 * Answer one window's storage requests against the account database. The
 * backend never trusts the window: it checks the scope, the Install and every
 * limit itself.
 */
export function createAppDataBackend(
  scope: AppDataScope,
  options: AppDataBackendOptions = {}
): ArtifactStorageBackend & { dispose(): void } {
  const now = options.now ?? Date.now
  const ledger = createStorageRequestLedger()
  let disposed = false

  const run = async (request: StorageRequest): Promise<StorageResponse> => {
    if (disposed || !scopeIsCurrent(scope)) return storageError(request.requestId, "scope_revoked")
    const db = getDb()
    const key = request.params.key
    if (request.method === "storage.get") {
      const install = await db.artifactAppInstalls
        .where("artifactId")
        .equals(scope.artifactId)
        .first()
      if (!install || install.state !== "installed") {
        return storageError(request.requestId, "scope_revoked")
      }
      const row = await db.artifactAppData.get([scope.artifactId, key])
      return {
        requestId: request.requestId,
        ok: true,
        result: { exists: row !== undefined, value: row?.value ?? null },
      }
    }
    let refusal: StorageResponse | null = null
    await db.transaction(
      "rw",
      [db.artifactAppInstalls, db.artifactAppData, db.artifactAppDataSnapshots],
      async () => {
        const install = await db.artifactAppInstalls
          .where("artifactId")
          .equals(scope.artifactId)
          .first()
        if (!install || install.state !== "installed" || !scopeIsCurrent(scope)) {
          refusal = storageError(request.requestId, "scope_revoked")
          return
        }
        const rows = await db.artifactAppData.where("artifactId").equals(scope.artifactId).toArray()
        if (request.method === "storage.set") {
          const previous = rows.find((row) => row.key === key)?.value
          const total = storageTotalBytes(rows.map((row) => [row.key, row.value] as const))
          const error = checkStorageWrite(key, request.params.value, total, previous)
          if (error) {
            refusal = storageError(request.requestId, error)
            return
          }
        }
        await snapshotBeforeFirstWrite(scope.artifactId, scope.publicationId, rows, now)
        if (request.method === "storage.set") {
          await db.artifactAppData.put({
            artifactId: scope.artifactId,
            key,
            value: request.params.value,
            updatedAt: now(),
          })
        } else {
          await db.artifactAppData.delete([scope.artifactId, key])
        }
      }
    )
    return refusal ?? { requestId: request.requestId, ok: true, result: null }
  }

  return {
    handle(request) {
      const known = ledger.lookup(request.requestId)
      if (known) return known
      const answer = run(request).catch(() => storageError(request.requestId, "timeout"))
      // Only writes are remembered: a repeated read must see the latest value.
      if (request.method !== "storage.get") ledger.record(request.requestId, answer)
      return answer
    },
    dispose() {
      disposed = true
      ledger.clear()
    },
  }
}

/**
 * Copy the data set into `[artifactId, publicationId]` unless that
 * publication already has its snapshot. Call inside a transaction over the
 * data and snapshot tables; `rows` are the data rows read in it.
 */
async function snapshotBeforeFirstWrite(
  artifactId: string,
  publicationId: string,
  rows: readonly ArtifactAppDataRow[],
  now: () => number
): Promise<void> {
  const db = getDb()
  const existing = await db.artifactAppDataSnapshots.get([artifactId, publicationId])
  if (existing) return
  await db.artifactAppDataSnapshots.put({
    artifactId,
    publicationId,
    entries: rows.map((row) => [row.key, row.value]),
    takenAt: now(),
  })
}

/**
 * Replace an app's data with `entries`, inside the caller's transaction over
 * the data table.
 */
export async function replaceAppData(
  artifactId: string,
  entries: readonly StorageEntry[],
  now: () => number = Date.now
): Promise<void> {
  const db = getDb()
  await db.artifactAppData.where("artifactId").equals(artifactId).delete()
  if (entries.length) {
    await db.artifactAppData.bulkPut(
      entries.map(([key, value]) => ({ artifactId, key, value, updatedAt: now() }))
    )
  }
}

/** The snapshot a publication took before its first write, if it wrote. */
export function readSnapshot(
  artifactId: string,
  publicationId: string
): Promise<ArtifactAppDataSnapshot | undefined> {
  return getDb().artifactAppDataSnapshots.get([artifactId, publicationId])
}

/** Delete an app's data and every snapshot, inside the caller's transaction. */
export async function deleteAllAppData(artifactId: string): Promise<void> {
  const db = getDb()
  await db.artifactAppData.where("artifactId").equals(artifactId).delete()
  await db.artifactAppDataSnapshots.where("artifactId").equals(artifactId).delete()
}

/** Delete the snapshots of publications not in `keep`, inside the caller's transaction. */
export async function retainSnapshots(
  artifactId: string,
  keep: ReadonlySet<string>
): Promise<void> {
  const db = getDb()
  const doomed = (
    await db.artifactAppDataSnapshots.where("artifactId").equals(artifactId).toArray()
  )
    .filter((snapshot) => !keep.has(snapshot.publicationId))
    .map((snapshot) => [snapshot.artifactId, snapshot.publicationId] as [string, string])
  if (doomed.length) await db.artifactAppDataSnapshots.bulkDelete(doomed)
}

/** What an exported data file holds. `kind` names the file; it is not a version. */
export interface AppDataExport {
  kind: "cognia-artifact-app-data"
  artifactId: string
  title: string
  exportedAt: number
  entries: Array<[string, StorageJson]>
}

export async function exportAppData(
  artifactId: string,
  title: string,
  now: () => number = Date.now
): Promise<AppDataExport> {
  return {
    kind: "cognia-artifact-app-data",
    artifactId,
    title,
    exportedAt: now(),
    entries: (await readAppDataEntries(artifactId)).map(([key, value]) => [key, value]),
  }
}

export type AppDataImportError = "invalid_file" | "other_app" | "quota_exceeded"

/**
 * Validate an import file for `artifactId`: the right kind, the same app, well
 * formed entries, within the limits. Returns the entries or why not.
 */
export function parseAppDataImport(
  raw: unknown,
  artifactId: string
): { entries: StorageEntry[] } | { error: AppDataImportError } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "invalid_file" }
  const file = raw as Partial<AppDataExport>
  if (file.kind !== "cognia-artifact-app-data" || !Array.isArray(file.entries)) {
    return { error: "invalid_file" }
  }
  if (file.artifactId !== artifactId) return { error: "other_app" }
  const entries: StorageEntry[] = []
  const seen = new Set<string>()
  for (const item of file.entries) {
    if (!Array.isArray(item) || item.length !== 2) return { error: "invalid_file" }
    const [key, value] = item as [unknown, unknown]
    if (validateStorageKey(key) || !isStorageJson(value) || seen.has(key as string)) {
      return { error: "invalid_file" }
    }
    seen.add(key as string)
    entries.push([key as string, value as StorageJson])
  }
  let total = 0
  for (const [key, value] of entries) {
    const error = checkStorageWrite(key, value, total, undefined)
    if (error) return { error: error === "quota_exceeded" ? "quota_exceeded" : "invalid_file" }
    total = storageTotalBytes([[key, value]]) + total
  }
  if (total > STORAGE_LIMITS.totalBytes) return { error: "quota_exceeded" }
  return { entries }
}
