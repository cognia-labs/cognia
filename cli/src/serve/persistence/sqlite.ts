/**
 * SQLite operational helpers for the headless account store (`sqlite/store.sqlite`).
 *
 * The store itself is now driven directly on disk by `SqliteIDBFactory`
 * (`lib/db/sqlite-indexeddb/`), eliminating the dual-database `fake-indexeddb`
 * + `durability_rows_codec1` mirror. This module exposes path helpers, a copy
 * of a live store, offline `VACUUM` compaction (`durability compact`), and a
 * read-only table inspection helper for diagnostics and tests.
 */
import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

import {
  compactSqliteIdbFile,
  decodeIdbKey,
  decodeStoredValue,
  WriterBusyError,
} from "@/lib/db/sqlite-indexeddb"
import { sqliteDir, sqliteFile } from "./backend"
import { DurabilityFault } from "./types"

export { sqliteDir, sqliteFile }

function listStoreDirectory(root: string, includes: (entry: string) => boolean): string[] {
  const dir = sqliteDir(root)
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter(includes)
    .sort()
    .map((entry) => path.join(dir, entry))
}

export function listAuxiliarySqliteFiles(root: string): string[] {
  return listStoreDirectory(root, (entry) => entry.startsWith("db-") && entry.endsWith(".sqlite"))
}

/**
 * Everything beside the primary store that may be a database, whatever its
 * name: `stores` are the files the engine treats as one, and `staged` those an
 * interrupted upgrade left unfinished.
 */
export function listSiblingDatabases(root: string): { stores: string[]; staged: string[] } {
  const primary = path.basename(sqliteFile(root))
  return {
    stores: listStoreDirectory(root, (name) => name.endsWith(".sqlite") && name !== primary),
    staged: listStoreDirectory(root, (name) => name.endsWith(".sqlite.migrating")),
  }
}

const SQLITE_FILE_SUFFIXES = ["", "-wal", "-journal"]

function fileVersion(file: string): string | undefined {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false })
  return stat && `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}

/**
 * Copy a SQLite main file and its WAL or journal while another process may be
 * writing them, without touching the originals (a read-only connection would
 * create `-shm`). A main file and a WAL read at different moments are not one
 * database, so the copy only counts when nothing changed meanwhile.
 *
 * @returns false when the source is missing or every attempt overlapped a
 * write; `destination` is then absent.
 */
export function copyStableSqliteFiles(source: string, destination: string, attempts = 2): boolean {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const before = SQLITE_FILE_SUFFIXES.map((suffix) => fileVersion(source + suffix))
    try {
      SQLITE_FILE_SUFFIXES.forEach((suffix, index) => {
        if (before[index]) fs.copyFileSync(source + suffix, destination + suffix)
      })
      if (
        before[0] &&
        SQLITE_FILE_SUFFIXES.every(
          (suffix, index) => before[index] === fileVersion(source + suffix)
        )
      ) {
        return true
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    for (const suffix of SQLITE_FILE_SUFFIXES) fs.rmSync(destination + suffix, { force: true })
  }
  return false
}

/**
 * Copy a store its owner may keep writing. When commits arrive faster than the
 * files can be copied, SQLite takes the snapshot, reading through the `-shm`
 * that such an owner has already created.
 */
export function copyLiveSqliteFile(source: string, destination: string): void {
  if (copyStableSqliteFiles(source, destination)) return
  const db = new DatabaseSync(source, { readOnly: true })
  try {
    db.prepare("VACUUM INTO ?").run(destination)
  } finally {
    db.close()
  }
}

/**
 * Explicit offline VACUUM over `store.sqlite` and every auxiliary `db-*.sqlite`
 * sibling database (per-plugin & Router+Fusion, Q5): requires the writer
 * stopped (fenced by `.sqlite-writer.sqlite`).
 */
export function compactSqlite(root: string): { bytesBefore: number; bytesAfter: number } {
  const file = sqliteFile(root)
  if (!fs.existsSync(file)) {
    throw new DurabilityFault("sqlite-integrity-failure", "no SQLite store exists to compact")
  }
  try {
    let bytesBefore = 0
    let bytesAfter = 0
    for (const target of [file, ...listAuxiliarySqliteFiles(root)]) {
      const result = compactSqliteIdbFile(target, root)
      bytesBefore += result.bytesBefore
      bytesAfter += result.bytesAfter
    }
    return { bytesBefore, bytesAfter }
  } catch (error) {
    if (error instanceof DurabilityFault) throw error
    if (error instanceof WriterBusyError) {
      throw new DurabilityFault("writer-busy", error.message)
    }
    throw new DurabilityFault(
      "sqlite-integrity-failure",
      error instanceof Error ? error.message : String(error)
    )
  }
}

export interface InspectedSqliteStore {
  sequence: number
  dbs: Record<
    string,
    {
      version: number
      tables: string[]
      rows: Record<string, Array<{ key: unknown; value: unknown }>>
    }
  >
}

function readDatabasesFromSqliteFile(
  file: string,
  root: string,
  targetDbs: InspectedSqliteStore["dbs"]
): number {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const seqRow = db.prepare("SELECT value FROM idb_meta WHERE key = 'sequence'").get() as
      { value?: string } | undefined
    const sequence = Number(seqRow?.value ?? 0) || 0

    const dbRows = db
      .prepare("SELECT id, name, version FROM idb_databases ORDER BY id")
      .all() as Array<{ id: number; name: string; version: number }>
    const storeStmt = db.prepare(
      "SELECT id, name FROM idb_object_stores WHERE database_id = ? ORDER BY name"
    )
    const recStmt = db.prepare(
      "SELECT key, value, value_codec FROM idb_records WHERE object_store_id = ? ORDER BY key"
    )

    for (const d of dbRows) {
      const stores = storeStmt.all(d.id) as Array<{ id: number; name: string }>
      const rows: Record<string, Array<{ key: unknown; value: unknown }>> = {}
      for (const s of stores) {
        const recs = recStmt.all(s.id) as Array<{
          key: Uint8Array
          value: Uint8Array
          value_codec: number
        }>
        if (recs.length > 0) {
          rows[s.name] = recs.map((r) => ({
            key: decodeIdbKey(r.key),
            value: decodeStoredValue(r.value, r.value_codec, root),
          }))
        }
      }
      targetDbs[String(d.name)] = {
        version: Math.round(Number(d.version) / 10),
        tables: stores.map((s) => String(s.name)),
        rows,
      }
    }
    return sequence
  } finally {
    db.close()
  }
}

/**
 * Read-only inspection snapshot of a `sqlite-idb-v1` store (`store.sqlite`
 * plus any auxiliary `db-*.sqlite` sibling databases per Q5).
 * Never mutates files or acquires a writer lock.
 */
export function inspectSqliteStore(root: string): InspectedSqliteStore {
  const file = sqliteFile(root)
  const dbs: InspectedSqliteStore["dbs"] = {}
  const sequence = readDatabasesFromSqliteFile(file, root, dbs)
  for (const aux of listAuxiliarySqliteFiles(root)) {
    readDatabasesFromSqliteFile(aux, root, dbs)
  }
  return { sequence, dbs }
}
