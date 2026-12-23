/**
 * Automatic lossless streaming migration from legacy `sqlite-v5`
 * (`durability_rows_codec1` + `durability_schema` + `durability_meta`) to the
 * on-disk `sqlite-idb-v1` IndexedDB engine (`idb_databases`, `idb_records`,
 * `idb_index_entries`, etc.).
 *
 * Guarantees:
 * - Fail-closed on incompatible pre-codec-1 `durability_rows` stores.
 * - Streams rows in 512-row batches via `StatementSync.iterate()` (O(batch) RAM).
 * - Preserves built-in plugin tables via `prepareDynamicSchema` before writing.
 * - Marks every migration transaction with `markRemoteTransaction(tx.idbtrans)`
 *   so `AccountSyncCaptureMiddleware` never mints bogus HLC clocks or outbox rows.
 * - Reuses existing `<root>/binary/<sha256>` side files in-place.
 * - Rebuilds `sessionList` via `prepareRestoredSessionLists`.
 * - Stages into `store.sqlite.migrating` and verifies via `verifySqliteIdbFile`.
 * - Retains `store.sqlite.v5.bak`, a checked snapshot that includes rows still
 *   in the WAL, before it changes the legacy store.
 * - Folds the legacy WAL into its main file, so the final rename replaces one
 *   self-contained file. An interruption anywhere leaves a complete store.
 */
import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import Dexie from "dexie"

import { markRemoteTransaction } from "@/lib/account-sync/data/capture-middleware"
import {
  installSqliteIndexedDb,
  readBinarySync,
  syncDirectorySync,
  verifySqliteIdbFile,
} from "@/lib/db/sqlite-indexeddb"
import {
  decodeSnapshotRows,
  prepareRestoredSessionLists,
  SNAPSHOT_DERIVED_TABLES,
} from "../../db/snapshot"
import { sqliteDir, sqliteFile } from "./backend"
import { DurabilityFault } from "./types"

export const LEGACY_V5_ROWS_TABLE = "durability_rows_codec1"
const LEGACY_PRE_CODEC1_TABLE = "durability_rows"
const MIGRATION_BATCH_SIZE = 512
const SQLITE_BUSY = 5

export type StoreFormatKind =
  "absent" | "sqlite-idb-v1" | "legacy-sqlite-v5" | "legacy-pre-codec-1" | "corrupt"

export interface PersistedIdbMetadata {
  versions: Record<string, number>
  tables: Record<string, string[]>
  sequence: number
}

function tableExists(db: DatabaseSync, name: string): boolean {
  const row = db
    .prepare("SELECT type FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { type?: string } | undefined
  return row?.type === "table"
}

export function assertSqliteIntegrity(db: DatabaseSync): void {
  const rows = db.prepare("PRAGMA integrity_check;").all() as Array<Record<string, unknown>>
  const verdicts = rows.map((row) => String(Object.values(row)[0] ?? "")).filter(Boolean)
  if (verdicts.length !== 1 || verdicts[0] !== "ok") {
    throw new DurabilityFault(
      "sqlite-integrity-failure",
      `sqlite integrity_check reported: ${verdicts.join("; ") || "no result"}`
    )
  }
}

/** Decode a legacy `canonical.ts` encoded primary key string back to an IDB key. */
export function decodeLegacyCanonicalKey(encoded: string): unknown {
  const tag = encoded.slice(0, 2)
  const body = encoded.slice(2)
  switch (tag) {
    case "n:":
      return Number(body)
    case "s:":
      return body
    case "d:":
      return new Date(Number(body))
    case "b:":
      return Uint8Array.from(Buffer.from(body, "base64")).buffer
    case "a:": {
      const separator = body.indexOf(":")
      const length = Number(body.slice(0, separator))
      const rest = body.slice(separator + 1)
      if (length === 0) return []
      return rest.split(",").map((part) => decodeLegacyCanonicalKey(decodeURIComponent(part)))
    }
    case "j:":
      try {
        return JSON.parse(body) as unknown
      } catch {
        throw new DurabilityFault("store-corrupt", "Invalid legacy fallback key JSON")
      }
    default:
      return encoded
  }
}

/** Inspect an on-disk SQLite file (read-only) to determine its format in O(1) time. */
export function detectStoreFormat(filePath: string): StoreFormatKind {
  if (!fs.existsSync(filePath)) return "absent"
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(filePath, { readOnly: true })
    // Validate SQLite header + schema catalog in O(1) without scanning all data pages
    // on every warm boot; full B-tree `PRAGMA integrity_check` runs in `durability verify`
    // and during one-time legacy sqlite-v5 migration.
    const schemaCount = db.prepare("SELECT COUNT(*) AS c FROM sqlite_master").get() as {
      c?: number
    }
    if (typeof schemaCount?.c !== "number") {
      throw new DurabilityFault("sqlite-integrity-failure", "unreadable sqlite_master")
    }

    if (tableExists(db, "idb_databases") && tableExists(db, "idb_records")) {
      return "sqlite-idb-v1"
    }

    if (tableExists(db, LEGACY_PRE_CODEC1_TABLE)) {
      const countRow = db
        .prepare(`SELECT COUNT(*) AS count FROM ${LEGACY_PRE_CODEC1_TABLE}`)
        .get() as { count?: number } | undefined
      const legacyCount = Number(countRow?.count ?? 0)
      if (legacyCount > 0 || !tableExists(db, LEGACY_V5_ROWS_TABLE)) {
        return "legacy-pre-codec-1"
      }
    }

    if (
      tableExists(db, LEGACY_V5_ROWS_TABLE) &&
      tableExists(db, "durability_meta") &&
      tableExists(db, "durability_schema")
    ) {
      return "legacy-sqlite-v5"
    }

    // An initialized empty file with zero tables is treated as absent/re-initializable;
    // any other unexpected table layout is corrupt.
    const anyTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").get()
    return anyTable ? "corrupt" : "absent"
  } catch (error) {
    if (error instanceof DurabilityFault) throw error
    throw new DurabilityFault(
      "sqlite-integrity-failure",
      error instanceof Error ? error.message : String(error)
    )
  } finally {
    try {
      db?.close()
    } catch {
      // ignore
    }
  }
}

/**
 * Read lightweight database versions and object-store names from an existing
 * `sqlite-idb-v1` file (<1 ms, zero row reads) so dynamic plugin schemas can
 * be prepared before opening `CogniaDB`.
 */
export function readSqliteIdbMetadata(filePath: string): PersistedIdbMetadata | null {
  if (!fs.existsSync(filePath)) return null
  const db = new DatabaseSync(filePath, { readOnly: true })
  try {
    if (!tableExists(db, "idb_databases")) return null
    const seqRow = db.prepare("SELECT value FROM idb_meta WHERE key = 'sequence'").get() as
      { value?: string } | undefined
    const sequence = Number(seqRow?.value ?? 0) || 0
    const versions: Record<string, number> = {}
    const tables: Record<string, string[]> = {}
    const dbs = db.prepare("SELECT id, name, version FROM idb_databases").all() as Array<{
      id: number
      name: string
      version: number
    }>
    const storesStmt = db.prepare(
      "SELECT name FROM idb_object_stores WHERE database_id = ? ORDER BY name"
    )
    for (const entry of dbs) {
      // Dexie stores native IDB version as verno * 10
      const verno = Math.round(Number(entry.version) / 10)
      versions[String(entry.name)] = verno
      const storeRows = storesStmt.all(entry.id) as Array<{ name: string }>
      tables[String(entry.name)] = storeRows.map((r) => String(r.name))
    }
    return { versions, tables, sequence }
  } finally {
    db.close()
  }
}

export interface LegacyMigrationTableLike {
  name: string
  schema?: { primKey?: { keyPath?: string | string[] | null; auto?: boolean } }
  clear(): Promise<unknown>
  bulkPut(rows: unknown[], keys?: unknown[]): Promise<unknown>
}

export interface LegacyMigrationDbLike {
  name?: string
  verno: number
  tables: LegacyMigrationTableLike[]
  open?(): Promise<unknown>
  close?(): void
  transaction?<T>(
    mode: string,
    tables: unknown,
    callback: (tx: { idbtrans: object }) => Promise<T>
  ): Promise<T>
}

export interface LegacyMigrationSource {
  name: string
  db: LegacyMigrationDbLike
  excludeTables?: readonly string[]
}

export interface LegacyMigrationOptions {
  root: string
  getSources: () => Promise<readonly LegacyMigrationSource[]>
  whenReady?: () => Promise<void>
  prepareDynamicSchema?: (
    sources: readonly LegacyMigrationSource[],
    persistedVersions: Readonly<Record<string, number>>,
    persistedTables?: Readonly<Record<string, readonly string[]>>
  ) => Promise<void>
}

interface LegacySchemaInfo {
  sequence: number
  versions: Record<string, number>
  tables: Record<string, string[]>
}

function readLegacyV5Schema(legacyDb: DatabaseSync): LegacySchemaInfo {
  const seqRow = legacyDb
    .prepare("SELECT value FROM durability_meta WHERE key = 'sequence'")
    .get() as { value?: string } | undefined
  const sequence = Number(seqRow?.value ?? 0)
  if (!Number.isSafeInteger(sequence) || sequence < 0) {
    throw new DurabilityFault("sqlite-integrity-failure", "legacy sqlite-v5 has invalid sequence")
  }
  const versions: Record<string, number> = {}
  const tables: Record<string, string[]> = {}
  for (const row of legacyDb
    .prepare("SELECT database, version, tables FROM durability_schema")
    .all() as Array<{ database: string; version: number; tables: string }>) {
    const dbName = String(row.database)
    const ver = Number(row.version)
    if (!Number.isSafeInteger(ver) || ver <= 0) {
      throw new DurabilityFault(
        "sqlite-integrity-failure",
        `legacy sqlite-v5 schema row for ${dbName} has invalid version`
      )
    }
    const parsedTables = JSON.parse(String(row.tables)) as unknown
    if (!Array.isArray(parsedTables) || !parsedTables.every((t) => typeof t === "string")) {
      throw new DurabilityFault(
        "sqlite-integrity-failure",
        `legacy sqlite-v5 schema row for ${dbName} has unreadable table list`
      )
    }
    versions[dbName] = ver
    tables[dbName] = parsedTables
  }
  return { sequence, versions, tables }
}

function removeSqliteSidecars(filePath: string): void {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    try {
      fs.rmSync(`${filePath}${suffix}`, { force: true })
    } catch {
      // ignore
    }
  }
}

/** Snapshot the legacy store, including committed rows that only its WAL holds. */
function backupLegacyStore(legacyDb: DatabaseSync, backupFile: string): void {
  const staging = `${backupFile}.tmp`
  fs.rmSync(staging, { force: true })
  try {
    legacyDb.prepare("VACUUM INTO ?").run(staging)
    const fingerprint = (db: DatabaseSync) =>
      JSON.stringify(
        db
          .prepare(
            `SELECT (SELECT COUNT(*) FROM ${LEGACY_V5_ROWS_TABLE}) AS total, ` +
              "(SELECT value FROM durability_meta WHERE key = 'sequence') AS sequence"
          )
          .get()
      )
    const copy = new DatabaseSync(staging, { readOnly: true })
    try {
      assertSqliteIntegrity(copy)
      if (fingerprint(copy) !== fingerprint(legacyDb)) {
        throw new DurabilityFault(
          "sqlite-integrity-failure",
          "the backup of the legacy sqlite-v5 store is incomplete"
        )
      }
    } finally {
      copy.close()
    }
    fs.chmodSync(staging, 0o600)
    fs.renameSync(staging, backupFile)
    syncDirectorySync(path.dirname(backupFile))
  } finally {
    fs.rmSync(staging, { force: true })
  }
}

/**
 * Move every WAL frame of the legacy store into its main file and drop the WAL.
 * Deleting a WAL by hand loses its commits, and leaving one behind would apply
 * it to the file that takes over the name.
 */
function foldLegacyWal(file: string): void {
  const db = new DatabaseSync(file, { timeout: 5000 })
  try {
    const { journal_mode: mode } = db.prepare("PRAGMA journal_mode = DELETE").get() as {
      journal_mode: string
    }
    if (mode !== "delete") {
      throw new DurabilityFault("writer-busy", "another process still has the legacy store open")
    }
  } catch (error) {
    if (((error as { errcode?: number }).errcode ?? 0) % 256 === SQLITE_BUSY) {
      throw new DurabilityFault("writer-busy", "another process still has the legacy store open")
    }
    throw error
  } finally {
    db.close()
  }
}

/**
 * Migrate a legacy `sqlite-v5` `store.sqlite` into a verified `sqlite-idb-v1`
 * `store.sqlite` in place (with `store.sqlite.v5.bak` safety copy).
 */
export async function migrateLegacySqliteV5Store(opts: LegacyMigrationOptions): Promise<{
  migratedRows: number
  sequence: number
}> {
  const dir = sqliteDir(opts.root)
  const targetFile = sqliteFile(opts.root)
  const migratingFileName = "store.sqlite.migrating"
  const migratingFile = path.join(dir, migratingFileName)
  const backupFile = path.join(dir, "store.sqlite.v5.bak")

  // Clean any interrupted previous migration staging file.
  fs.rmSync(migratingFile, { force: true })
  removeSqliteSidecars(migratingFile)

  const legacyDb = new DatabaseSync(targetFile, { readOnly: true })
  let stagingFactory: ReturnType<typeof installSqliteIndexedDb> | undefined
  let sources: readonly LegacyMigrationSource[] = []

  try {
    assertSqliteIntegrity(legacyDb)
    const legacySchema = readLegacyV5Schema(legacyDb)
    const legacyDbNames = Object.keys(legacySchema.versions)
    const primaryLegacyDbName = legacyDbNames[0]

    // Bind global IndexedDB temporarily to the staging file (`store.sqlite.migrating`)
    stagingFactory = installSqliteIndexedDb({
      mode: "disk",
      sqliteDir: dir,
      primaryFileName: migratingFileName,
      binaryRoot: opts.root,
      synchronous: "NORMAL", // safe during staging; final integrity_check + rename is atomic
      isPrimaryDatabase: (name) =>
        primaryLegacyDbName
          ? name === primaryLegacyDbName
          : name === "cognia-claude" || name === "CogniaDB",
      rebindable: true,
      force: true,
    })

    sources = await opts.getSources()
    await opts.whenReady?.()
    for (const source of sources) await source.db.open?.()

    if (opts.prepareDynamicSchema) {
      await opts.prepareDynamicSchema(sources, legacySchema.versions, legacySchema.tables)
    }

    // Check schema compatibility (refuse downgrades from newer builds) & clear seeded target tables
    const tableLookup = new Map<
      string,
      Map<string, { db: LegacyMigrationDbLike; table: LegacyMigrationTableLike }>
    >()
    for (const source of sources) {
      const legacyVersion = legacySchema.versions[source.name]
      if (legacyVersion !== undefined && legacyVersion > source.db.verno) {
        throw new DurabilityFault(
          "schema-mismatch",
          `persisted schema version ${legacyVersion} is newer than database ${source.name} version ${source.db.verno}`
        )
      }
      const excluded = new Set([...SNAPSHOT_DERIVED_TABLES, ...(source.excludeTables ?? [])])
      const persistedSet = new Set(legacySchema.tables[source.name] ?? [])
      const map = new Map<string, { db: LegacyMigrationDbLike; table: LegacyMigrationTableLike }>()
      tableLookup.set(source.name, map)
      for (const table of source.db.tables) {
        if (excluded.has(table.name) || !persistedSet.has(table.name)) continue
        await clearTableRemote(source.db, table)
        map.set(table.name, { db: source.db, table })
      }
      for (const name of persistedSet) {
        if (name.includes(":") && !excluded.has(name) && !map.has(name)) {
          throw new DurabilityFault(
            "schema-mismatch",
            `Cannot migrate plugin table ${source.name}.${name} without its schema. Restore the plugin before retrying.`
          )
        }
      }
    }

    // Stream rows in batches of 512 using StatementSync.iterate() (bounded RAM)
    const binaryStore = {
      read: (reference: string, byteLength: number) =>
        readBinarySync(opts.root, reference, byteLength),
    }

    let activeDb: LegacyMigrationDbLike | undefined
    let activeTable: LegacyMigrationTableLike | undefined
    let batch: Array<{ encodedKey: string; rawValue: unknown }> = []
    let migratedRows = 0

    const flushBatch = async () => {
      if (!activeDb || !activeTable || batch.length === 0) return
      const keyPath = activeTable.schema?.primKey?.keyPath ?? null
      const auto = typeof keyPath === "string" && Boolean(activeTable.schema?.primKey?.auto)
      const values = batch.map((entry) => {
        const decoded = decodeSnapshotRows([entry.rawValue], binaryStore)[0]
        if (auto && keyPath) {
          Dexie.setByKeyPath(decoded as object, keyPath, decodeLegacyCanonicalKey(entry.encodedKey))
        }
        return decoded
      })
      const outboundKeys = keyPath
        ? undefined
        : batch.map((entry) => decodeLegacyCanonicalKey(entry.encodedKey))

      await putBatchRemote(activeDb, activeTable, values, outboundKeys)
      migratedRows += batch.length
      batch = []
    }

    for (const raw of legacyDb
      .prepare(
        `SELECT database, table_name, row_key, value, value_codec FROM ${LEGACY_V5_ROWS_TABLE} ` +
          "ORDER BY database, table_name, row_key"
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
      const rowKey = String(raw.row_key)
      if (tableName === "storageLayout" && rowKey === "s:session-list-v241") continue

      const entry = tableLookup.get(dbName)?.get(tableName)
      if (!entry) continue

      if (Number(raw.value_codec) !== 1) {
        throw new DurabilityFault(
          "sqlite-integrity-failure",
          `legacy sqlite-v5 row ${dbName}.${tableName} uses unsupported value codec ${raw.value_codec}`
        )
      }
      const parsedValue = JSON.parse(String(raw.value)) as unknown
      if (activeTable && (activeTable !== entry.table || batch.length >= MIGRATION_BATCH_SIZE)) {
        await flushBatch()
      }
      activeDb = entry.db
      activeTable = entry.table
      batch.push({ encodedKey: rowKey, rawValue: parsedValue })
    }
    await flushBatch()

    // Rebuild sessionList derived projection once after streaming all sessions
    await prepareRestoredSessionLists(sources as never)

    // Close Dexie sources cleanly before pinning sequence and closing SQLite
    for (const source of sources) source.db.close?.()
    stagingFactory.closeAll()
    stagingFactory = undefined

    // Pin exact legacy sequence into migrated idb_meta so telemetry/backup stay monotonic
    const finalizeDb = new DatabaseSync(migratingFile)
    try {
      finalizeDb.exec("BEGIN IMMEDIATE;")
      finalizeDb
        .prepare("INSERT OR REPLACE INTO idb_meta (key, value) VALUES ('sequence', ?)")
        .run(String(legacySchema.sequence))
      finalizeDb.exec("COMMIT;")
      finalizeDb.exec("PRAGMA wal_checkpoint(TRUNCATE);")
    } finally {
      finalizeDb.close()
    }

    // Verify the migrated store completely before touching the original store.sqlite
    verifySqliteIdbFile(migratingFile, opts.root)
    backupLegacyStore(legacyDb, backupFile)
    legacyDb.close()
    foldLegacyWal(targetFile)

    removeSqliteSidecars(migratingFile)
    fs.chmodSync(migratingFile, 0o600)
    fs.renameSync(migratingFile, targetFile)
    syncDirectorySync(dir)

    return { migratedRows, sequence: legacySchema.sequence }
  } catch (error) {
    for (const source of sources) {
      try {
        source.db.close?.()
      } catch {
        // ignore
      }
    }
    try {
      stagingFactory?.closeAll()
    } catch {
      // ignore
    }
    try {
      legacyDb.close()
    } catch {
      // ignore
    }
    fs.rmSync(migratingFile, { force: true })
    removeSqliteSidecars(migratingFile)
    throw error
  }
}

async function clearTableRemote(
  db: LegacyMigrationDbLike,
  table: LegacyMigrationTableLike
): Promise<void> {
  if (typeof db.transaction === "function") {
    await db.transaction("rw", table, async (tx) => {
      if (tx?.idbtrans) markRemoteTransaction(tx.idbtrans)
      await table.clear()
    })
    return
  }
  await table.clear()
}

async function putBatchRemote(
  db: LegacyMigrationDbLike,
  table: LegacyMigrationTableLike,
  values: unknown[],
  outboundKeys?: unknown[]
): Promise<void> {
  if (typeof db.transaction === "function") {
    await db.transaction("rw", table, async (tx) => {
      if (tx?.idbtrans) markRemoteTransaction(tx.idbtrans)
      if (outboundKeys) await table.bulkPut(values, outboundKeys)
      else await table.bulkPut(values)
    })
    return
  }
  if (outboundKeys) await table.bulkPut(values, outboundKeys)
  else await table.bulkPut(values)
}
