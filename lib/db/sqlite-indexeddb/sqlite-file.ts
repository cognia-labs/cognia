/** Read access to a `sqlite-idb-v1` store file outside the engine that writes it. */
import fs from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { pathToFileURL } from "node:url"

export const SQLITE_IDB_SCHEMA_FORMAT = "sqlite-idb-v1" as const

/** Read the main file alone: no locks and no `-wal`/`-shm`, so only for a store nobody writes. */
function openImmutableSqlite(filePath: string): DatabaseSync {
  const url = pathToFileURL(filePath)
  url.searchParams.set("immutable", "1")
  return new DatabaseSync(url, { readOnly: true })
}

export function openReadOnlySqlite(filePath: string): DatabaseSync {
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(filePath, { readOnly: true })
    // Probe one lightweight pragma so Bun's lazy WAL-shm error (errcode 14) surfaces here.
    db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get()
    return db
  } catch (error) {
    db?.close()
    const code = (error as { errcode?: number }).errcode
    if (code === 14 && !fs.existsSync(`${filePath}-wal`)) return openImmutableSqlite(filePath)
    throw error
  }
}

/** The IndexedDB databases in a store file; none when it holds no IndexedDB store. */
export function readDatabaseInfo(filePath: string): Array<{ name: string; version: number }> {
  // An ordinary connection creates `-wal` and `-shm` and, being read-only,
  // leaves them behind. An empty log means the main file is complete.
  const pending = fs.statSync(`${filePath}-wal`, { throwIfNoEntry: false })?.size ?? 0
  const db = pending > 0 ? openReadOnlySqlite(filePath) : openImmutableSqlite(filePath)
  try {
    const exists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'idb_databases'")
      .get()
    if (!exists) return []
    const rows = db.prepare("SELECT name, version FROM idb_databases WHERE version > 0").all()
    return rows.map((row) => ({ name: String(row.name), version: Number(row.version) }))
  } finally {
    db.close()
  }
}
