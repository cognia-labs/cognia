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

import { readBinarySync, verifySqliteIdbFile } from "@/lib/db/sqlite-indexeddb"
import { decodeSnapshotRows } from "../../db/snapshot"
import { sqliteFile } from "./backend"
import {
  assertSqliteIntegrity,
  detectStoreFormat,
  LEGACY_V5_ROWS_TABLE,
} from "./legacy-sqlite-v5-migration"
import { DURABILITY_BACKEND, DurabilityFault, type DurabilityBackendId } from "./types"

export interface DurabilityStatus {
  root: string
  backend: DurabilityBackendId
  sqlitePresent: boolean
  sqliteSequence: number | null
  faults: Array<{ code: string; message: string; sequence: number | null }>
}

function recordFault(status: DurabilityStatus, error: unknown): void {
  if (error instanceof DurabilityFault) {
    status.faults.push({ code: error.code, message: error.message, sequence: error.sequence })
    return
  }
  status.faults.push({
    code: "sqlite-integrity-failure",
    message: error instanceof Error ? error.message : String(error),
    sequence: null,
  })
}

const SQLITE_FILES = ["", "-wal", "-journal"]

function fileVersion(file: string): string | undefined {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false })
  return stat && `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}

/**
 * Copy the SQLite main file + active WAL/journal across a stable interval into
 * a disposable temp directory so live files and `-shm` read marks are untouched.
 */
function withStableCopy<T>(root: string, inspect: (copyFile: string) => T): T {
  const source = sqliteFile(root)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-verify-"))
    try {
      const copyFile = sqliteFile(temporary)
      fs.mkdirSync(path.dirname(copyFile), { recursive: true })
      const before = SQLITE_FILES.map((suffix) => fileVersion(source + suffix))
      try {
        SQLITE_FILES.forEach((suffix, index) => {
          if (before[index]) fs.copyFileSync(source + suffix, copyFile + suffix)
        })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
        throw error
      }
      if (SQLITE_FILES.every((suffix, index) => before[index] === fileVersion(source + suffix))) {
        return inspect(copyFile)
      }
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  }
  throw new DurabilityFault("writer-busy", "sqlite files changed during verification")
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

/**
 * Inspect an account's store: SQLite `integrity_check`, schema verification,
 * and O(1)-RAM streaming decode of every row (including its binary side files).
 */
export async function verifyDurability(root: string): Promise<DurabilityStatus> {
  const status: DurabilityStatus = {
    root,
    backend: DURABILITY_BACKEND,
    sqlitePresent: fs.existsSync(sqliteFile(root)),
    sqliteSequence: null,
    faults: [],
  }
  try {
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      throw new DurabilityFault("store-corrupt", `durability root is not a directory: ${root}`)
    }
    if (!status.sqlitePresent) {
      throw new DurabilityFault("store-corrupt", `no SQLite store at ${sqliteFile(root)}`)
    }
    status.sqliteSequence = withStableCopy(root, (copyFile) => {
      const format = detectStoreFormat(copyFile)
      if (format === "sqlite-idb-v1") {
        const res = verifySqliteIdbFile(copyFile, root)
        return res.sequence
      }
      if (format === "legacy-sqlite-v5") {
        return verifyLegacySqliteV5Stream(copyFile, root)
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
  } catch (error) {
    recordFault(status, error)
  }
  return status
}
