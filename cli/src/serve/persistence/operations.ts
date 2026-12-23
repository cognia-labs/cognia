/**
 * The read-only streaming inspection behind `cognia-agent durability verify`.
 *
 * Verify never changes a byte of the account root: SQLite can create WAL/SHM
 * files even for a read-only connection, so it copies across a stable interval
 * into a disposable temp directory and verifies via O(1)-RAM streaming
 * (`StatementSync.iterate()`), supporting both `sqlite-idb-v1` stores and
 * legacy `sqlite-v5` stores (so pre-migration Host backup archives remain
 * verifiable).
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

import {
  readBinarySync,
  SqliteIdbVerifyError,
  verifySqliteIdbFile,
  type SqliteIdbCheck,
} from "@/lib/db/sqlite-indexeddb"
import { decodeSnapshotRows } from "../../db/snapshot"
import { sqliteFile } from "./backend"
import {
  assertSqliteIntegrity,
  detectStoreFormat,
  LEGACY_V5_ROWS_TABLE,
} from "./legacy-sqlite-v5-migration"
import { copyStableSqliteFiles, listSiblingDatabases } from "./sqlite"
import { DURABILITY_BACKEND, DurabilityFault, type DurabilityBackendId } from "./types"

export interface DurabilityFaultRecord {
  code: string
  message: string
  sequence: number | null
}

export interface DurabilityStoreStatus {
  /** File name inside `<root>/sqlite`. */
  file: string
  sequence: number | null
  /** Null for a legacy store, which has no such counters. */
  recordCount: number | null
  binaryRefCount: number | null
  /** Null when the store is sound. `check` is null when no check could run. */
  fault: { code: string; message: string; check: SqliteIdbCheck | null } | null
}

export interface DurabilityStatus {
  root: string
  backend: DurabilityBackendId
  sqlitePresent: boolean
  /** Commit sequence of the primary store. */
  sqliteSequence: number | null
  /** The primary store and every per-plugin or Router + Fusion store beside it. */
  stores: DurabilityStoreStatus[]
  /** Failures of the root and of every store in `stores`. */
  faults: DurabilityFaultRecord[]
  /** Files in `<root>/sqlite` this inspection did not read, and why. */
  unscanned: Array<{ file: string; reason: string }>
}

function describeFault(error: unknown): DurabilityFaultRecord {
  if (error instanceof DurabilityFault) {
    return { code: error.code, message: error.message, sequence: error.sequence }
  }
  return {
    code:
      error instanceof SqliteIdbVerifyError && error.check === "indexes"
        ? "index-inconsistent"
        : "sqlite-integrity-failure",
    message: error instanceof Error ? error.message : String(error),
    sequence: null,
  }
}

/** Copy one store file into a disposable directory and inspect the copy. */
function withStableCopy<T>(source: string, inspect: (copyFile: string) => T): T {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-verify-"))
  try {
    const copyFile = path.join(temporary, path.basename(source))
    if (!copyStableSqliteFiles(source, copyFile)) {
      throw new DurabilityFault("writer-busy", "sqlite files changed during verification")
    }
    return inspect(copyFile)
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true })
  }
}

/** Streaming read-only verification for legacy `sqlite-v5` archives (O(1) RAM). */
function verifyLegacySqliteV5Stream(copyFile: string, binaryRoot: string): number {
  const db = new DatabaseSync(copyFile, { readOnly: true })
  try {
    assertSqliteIntegrity(db)
    const seqRow = db.prepare("SELECT value FROM durability_meta WHERE key = 'sequence'").get() as
      { value?: string } | undefined
    if (!seqRow && !db.prepare("SELECT 1 FROM durability_schema LIMIT 1").get()) return 0
    const sequence = Number(seqRow?.value)
    if (!Number.isSafeInteger(sequence) || sequence < 0 || String(sequence) !== seqRow?.value) {
      throw new DurabilityFault(
        "sqlite-integrity-failure",
        "sqlite store has an invalid commit sequence"
      )
    }

    const schemaTables = new Map<string, Set<string>>()
    for (const raw of db
      .prepare("SELECT database, version, tables FROM durability_schema")
      .all() as Array<{ database: string; version: number; tables: string }>) {
      const version = Number(raw.version)
      if (!Number.isSafeInteger(version) || version <= 0) {
        throw new DurabilityFault(
          "sqlite-integrity-failure",
          `sqlite schema row for ${raw.database} has an invalid version`
        )
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(String(raw.tables))
      } catch {
        throw new DurabilityFault(
          "sqlite-integrity-failure",
          `sqlite schema row for ${raw.database} has an unreadable table list`
        )
      }
      if (!Array.isArray(parsed) || !parsed.every((t) => typeof t === "string")) {
        throw new DurabilityFault(
          "sqlite-integrity-failure",
          `sqlite schema row for ${raw.database} has an unreadable table list`
        )
      }
      schemaTables.set(String(raw.database), new Set(parsed))
    }
    if (sequence > 0 && schemaTables.size === 0) {
      throw new DurabilityFault(
        "sqlite-integrity-failure",
        "sqlite committed store has missing schemas"
      )
    }

    const binaryStore = {
      read: (reference: string, byteLength: number) =>
        readBinarySync(binaryRoot, reference, byteLength),
    }

    for (const raw of db
      .prepare(
        `SELECT database, table_name, row_key, value, value_codec FROM ${LEGACY_V5_ROWS_TABLE}`
      )
      .iterate() as Iterable<{
      database: string
      table_name: string
      row_key: string
      value: string
      value_codec: number
    }>) {
      const dbName = String(raw.database)
      const tableName = String(raw.table_name)
      const tables = schemaTables.get(dbName)
      if (!tables) {
        throw new DurabilityFault(
          "sqlite-integrity-failure",
          `sqlite row references missing schema for ${dbName}`
        )
      }
      if (!tables.has(tableName)) {
        throw new DurabilityFault(
          "sqlite-integrity-failure",
          `sqlite holds rows for ${dbName}.${tableName}, which its schema row does not list`
        )
      }
      const codec = Number(raw.value_codec)
      if (codec !== 1) {
        throw new DurabilityFault(
          "sqlite-integrity-failure",
          `sqlite row ${dbName}.${tableName} uses unsupported value codec ${codec}`
        )
      }
      let value: unknown
      try {
        value = JSON.parse(String(raw.value))
      } catch {
        throw new DurabilityFault(
          "sqlite-integrity-failure",
          `sqlite row ${dbName}.${tableName} holds unreadable JSON`
        )
      }
      decodeSnapshotRows([value], binaryStore)
    }

    return sequence
  } finally {
    db.close()
  }
}

/** Inspect one store, or throw what is wrong with it. */
function inspectStore(root: string, file: string): Omit<DurabilityStoreStatus, "fault"> {
  try {
    return inspectStoreCopy(root, file)
  } catch (error) {
    // A Host that is running may have deleted the row, and later its side file,
    // after the copy was made. A file that is really lost fails again.
    if (!(error instanceof SqliteIdbVerifyError) || error.check !== "binaries") throw error
    return inspectStoreCopy(root, file)
  }
}

function inspectStoreCopy(root: string, file: string): Omit<DurabilityStoreStatus, "fault"> {
  return withStableCopy(file, (copyFile) => {
    const format = detectStoreFormat(copyFile)
    if (format === "sqlite-idb-v1") {
      const { sequence, recordCount, binaryRefCount } = verifySqliteIdbFile(copyFile, root)
      return { file: path.basename(file), sequence, recordCount, binaryRefCount }
    }
    if (format === "legacy-sqlite-v5") {
      return {
        file: path.basename(file),
        sequence: verifyLegacySqliteV5Stream(copyFile, root),
        recordCount: null,
        binaryRefCount: null,
      }
    }
    if (format === "legacy-pre-codec-1") {
      throw new DurabilityFault(
        "sqlite-integrity-failure",
        "sqlite store has no readable rows table: incompatible pre-codec-1 durability_rows table present"
      )
    }
    throw new DurabilityFault(
      "sqlite-integrity-failure",
      "sqlite store has no readable IndexedDB or durability tables"
    )
  })
}

/**
 * Inspect every store of an account, the auxiliary ones included: a backup
 * archives them all, so it may only be sealed when each of them is sound.
 */
export async function verifyDurability(root: string): Promise<DurabilityStatus> {
  const primary = sqliteFile(root)
  const status: DurabilityStatus = {
    root,
    backend: DURABILITY_BACKEND,
    sqlitePresent: fs.existsSync(primary),
    sqliteSequence: null,
    stores: [],
    faults: [],
    unscanned: [],
  }
  let files: string[]
  try {
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      throw new DurabilityFault("store-corrupt", `durability root is not a directory: ${root}`)
    }
    if (!status.sqlitePresent) {
      throw new DurabilityFault("store-corrupt", `no SQLite store at ${primary}`)
    }
    const { stores, staged } = listSiblingDatabases(root)
    files = [primary, ...stores]
    status.unscanned = staged.map((file) => ({
      file: path.basename(file),
      reason: "unfinished copy of an interrupted store upgrade",
    }))
  } catch (error) {
    status.faults.push(describeFault(error))
    return status
  }
  for (const file of files) {
    try {
      const store = inspectStore(root, file)
      status.stores.push({ ...store, fault: null })
      if (file === primary) status.sqliteSequence = store.sequence
    } catch (error) {
      const name = path.basename(file)
      const { code, message, sequence } = describeFault(error)
      status.stores.push({
        file: name,
        sequence: null,
        recordCount: null,
        binaryRefCount: null,
        fault: { code, message, check: error instanceof SqliteIdbVerifyError ? error.check : null },
      })
      status.faults.push({ code, message: `${name}: ${message}`, sequence })
    }
  }
  return status
}
