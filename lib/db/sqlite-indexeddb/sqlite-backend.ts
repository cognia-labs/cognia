/**
 * SQLite storage engine backing `sqlite-indexeddb` over Node's built-in
 * `node:sqlite` (`DatabaseSync` / `StatementSync` — compatible with both
 * Node 26 and Bun 1.4).
 *
 * Key properties:
 * - On-disk WAL mode uses 1 Writer connection + dynamic ReadOnly connection pool
 *   (soft cap 32, idle eviction) with an immediate `SELECT 1` after `BEGIN DEFERRED`
 *   to pin the WAL MVCC snapshot at transaction admission.
 * - `:memory:` mode uses a single `DatabaseSync(":memory:")` connection
 *   (`journal_mode = MEMORY`), supporting fast `serialize()`/`deserialize()`
 *   snapshots without hitting SQLite's shared-cache or WAL-on-memory restrictions.
 * - Per-database file isolation avoids cross-DB single-writer deadlocks
 *   (e.g., `lib/locks/named-lock.ts` nesting DB A -> DB B readwrite transactions).
 * - `idb_records` uses `row_id INTEGER PRIMARY KEY` (no `AUTOINCREMENT`) with
 *   `UNIQUE(object_store_id, key)` and `ON DELETE CASCADE` to secondary index tables.
 */
import fs from "node:fs"
import path from "node:path"
import { DatabaseSync, type StatementSync, type SQLInputValue } from "node:sqlite"

import {
  acquireWriterLease,
  BINARY_PRUNE_GRACE_MS,
  binaryDir,
  pruneBinaries,
  verifyBinarySync,
  WriterBusyError,
} from "./binary-store"
import { ConstraintError, DataError } from "./errors"
import {
  canInjectKey,
  cmpKeys,
  decodeIdbKey,
  encodeIdbKey,
  extractKey,
  injectKey,
  type IdbValidKey,
  type SqliteIDBKeyRange,
  valueToKey,
} from "./key-codec"
import {
  collectBinaryRefsFromValue,
  decodeStoredValue,
  type PreparedValue,
  VALUE_CODEC_ENVELOPE,
} from "./value-codec"

const MAX_KEY_GENERATOR = 9007199254740992 // 2^53 (W3C IndexedDB §4.2)
const DEFAULT_IDLE_READERS = 4
const DEFAULT_CACHE_KIB = 16_000
const DEFAULT_READER_CACHE_KIB = 4_000
const DEFAULT_CHECKPOINT_EVERY_COMMITS = 500

export const SQLITE_IDB_SCHEMA_FORMAT = "sqlite-idb-v1" as const

const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS idb_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS idb_databases (
  id      INTEGER PRIMARY KEY,
  name    TEXT NOT NULL UNIQUE,
  version INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE IF NOT EXISTS idb_object_stores (
  id              INTEGER PRIMARY KEY,
  database_id     INTEGER NOT NULL REFERENCES idb_databases(id) ON DELETE CASCADE,
  name            TEXT NOT NULL,
  key_path        TEXT,
  auto_increment  INTEGER NOT NULL DEFAULT 0,
  key_gen_current INTEGER NOT NULL DEFAULT 1,
  UNIQUE(database_id, name)
) STRICT;

CREATE TABLE IF NOT EXISTS idb_indexes (
  id              INTEGER PRIMARY KEY,
  object_store_id INTEGER NOT NULL REFERENCES idb_object_stores(id) ON DELETE CASCADE,
  name            TEXT NOT NULL,
  key_path        TEXT NOT NULL,
  is_unique       INTEGER NOT NULL DEFAULT 0,
  multi_entry     INTEGER NOT NULL DEFAULT 0,
  UNIQUE(object_store_id, name)
) STRICT;

CREATE TABLE IF NOT EXISTS idb_records (
  row_id          INTEGER PRIMARY KEY,
  object_store_id INTEGER NOT NULL REFERENCES idb_object_stores(id) ON DELETE CASCADE,
  key             BLOB NOT NULL,
  value           BLOB NOT NULL,
  value_codec     INTEGER NOT NULL,
  UNIQUE(object_store_id, key)
) STRICT;

CREATE TABLE IF NOT EXISTS idb_index_entries (
  index_id      INTEGER NOT NULL REFERENCES idb_indexes(id) ON DELETE CASCADE,
  index_key     BLOB NOT NULL,
  primary_key   BLOB NOT NULL,
  record_row_id INTEGER NOT NULL REFERENCES idb_records(row_id) ON DELETE CASCADE,
  PRIMARY KEY (index_id, index_key, primary_key)
) STRICT, WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idb_index_entries_by_record
  ON idb_index_entries(record_row_id);

CREATE TABLE IF NOT EXISTS idb_unique_index_entries (
  index_id      INTEGER NOT NULL REFERENCES idb_indexes(id) ON DELETE CASCADE,
  index_key     BLOB NOT NULL,
  primary_key   BLOB NOT NULL,
  record_row_id INTEGER NOT NULL REFERENCES idb_records(row_id) ON DELETE CASCADE,
  PRIMARY KEY (index_id, index_key)
) STRICT, WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idb_unique_index_entries_by_record
  ON idb_unique_index_entries(record_row_id);
`

export interface IndexMeta {
  id: number
  objectStoreId: number
  name: string
  keyPath: string | string[]
  unique: boolean
  multiEntry: boolean
}

export interface ObjectStoreMeta {
  id: number
  databaseId: number
  name: string
  keyPath: string | string[] | null
  autoIncrement: boolean
  keyGenCurrent: number
  indexes: Map<string, IndexMeta>
}

export interface DatabaseMeta {
  id: number
  name: string
  version: number
  stores: Map<string, ObjectStoreMeta>
}

export interface ManagedConnection {
  readonly db: DatabaseSync
  readonly isWriter: boolean
  prepare(sql: string): StatementSync
  clearStatements(): void
}

function wrapConnection(db: DatabaseSync, isWriter: boolean): ManagedConnection {
  const cache = new Map<string, StatementSync>()
  return {
    db,
    isWriter,
    prepare(sql: string): StatementSync {
      let stmt = cache.get(sql)
      if (!stmt) {
        stmt = db.prepare(sql)
        cache.set(sql, stmt)
      }
      return stmt
    },
    clearStatements(): void {
      cache.clear()
    },
  }
}

export interface SqliteEngineOptions {
  /** `"memory"` uses `:memory:`; `"disk"` persists to `filePath`. */
  mode: "memory" | "disk"
  /** Absolute path to the `.sqlite` file when `mode === "disk"`. */
  filePath?: string
  /** Optional root directory holding `binary/<sha256>` side files and writer leases. */
  binaryRoot?: string
  /** SQLite durability mode for disk WAL (`"FULL"` for serve, `"NORMAL"` for CLI). */
  synchronous?: "FULL" | "NORMAL"
  /** Page cache cap in KiB for the writer connection (default 16 MiB). */
  cacheKiB?: number
  /** Page cache cap in KiB for readonly reader connections (default 4 MiB). */
  readerCacheKiB?: number
  /** Maximum idle readonly connections retained in pool (default 4). */
  maxIdleReaders?: number
  /** Acquire exclusive `.sqlite-writer.sqlite` kernel lease when `binaryRoot` is set. */
  acquireLease?: boolean
  /** Run periodic WAL passive checkpoint every N commits (0 disables). */
  checkpointEveryCommits?: number
  /** A sibling may still be reading rows that disappeared from the latest commit. */
  hasSiblingReaders?: () => boolean
}

export interface CursorRow {
  keyBytes: Uint8Array
  primaryKeyBytes: Uint8Array
  key: IdbValidKey
  primaryKey: IdbValidKey
  value?: unknown
}

export interface MaintenanceResult {
  busy: boolean
  logFrames: number
  checkpointedFrames: number
  prunedBinaries: string[]
}

function restrictPermissions(filePath: string): void {
  if (process.platform === "win32") return
  for (const candidate of [filePath, `${filePath}-wal`, `${filePath}-shm`]) {
    try {
      if (fs.existsSync(candidate)) fs.chmodSync(candidate, 0o600)
    } catch {
      // Best-effort tightening on filesystems without POSIX chmod.
    }
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const errcode = (error as { errcode?: number }).errcode
  const message = (error as { message?: string }).message ?? ""
  return (
    errcode === 19 ||
    errcode === 1555 ||
    errcode === 2067 ||
    message.includes("UNIQUE constraint failed") ||
    message.includes("PRIMARY KEY constraint failed")
  )
}

function buildRangeWhere(
  column: string,
  range: SqliteIDBKeyRange | undefined,
  params: SQLInputValue[]
): string {
  if (!range) return ""
  const clauses: string[] = []
  if (range.lower !== undefined) {
    clauses.push(`${column} ${range.lowerOpen ? ">" : ">="} ?`)
    params.push(encodeIdbKey(range.lower))
  }
  if (range.upper !== undefined) {
    clauses.push(`${column} ${range.upperOpen ? "<" : "<="} ?`)
    params.push(encodeIdbKey(range.upper))
  }
  return clauses.length > 0 ? ` AND ${clauses.join(" AND ")}` : ""
}

export class SqliteDbEngine {
  readonly mode: "memory" | "disk"
  readonly filePath?: string
  readonly binaryRoot?: string
  private readonly synchronous: "FULL" | "NORMAL"
  private readonly cacheKiB: number
  private readonly readerCacheKiB: number
  private readonly maxIdleReaders: number
  private readonly checkpointEveryCommits: number
  private readonly hasSiblingReaders?: () => boolean

  private readonly writer: ManagedConnection
  private readonly idleReaders: ManagedConnection[] = []
  private activeReaders = 0
  private closed = false
  private releaseLease: (() => void) | null = null
  private commitSeq = 0
  private commitsSinceMaintain = 0
  private metadataCache = new Map<string, DatabaseMeta>()

  constructor(opts: SqliteEngineOptions) {
    this.mode = opts.mode
    this.filePath = opts.filePath
    this.binaryRoot = opts.binaryRoot
    this.synchronous = opts.synchronous ?? "FULL"
    this.cacheKiB = opts.cacheKiB ?? DEFAULT_CACHE_KIB
    this.readerCacheKiB = opts.readerCacheKiB ?? DEFAULT_READER_CACHE_KIB
    this.maxIdleReaders = Math.max(0, opts.maxIdleReaders ?? DEFAULT_IDLE_READERS)
    this.checkpointEveryCommits = opts.checkpointEveryCommits ?? DEFAULT_CHECKPOINT_EVERY_COMMITS
    this.hasSiblingReaders = opts.hasSiblingReaders

    if (this.mode === "disk") {
      if (!this.filePath) {
        throw new Error("SqliteDbEngine in disk mode requires filePath.")
      }
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 })
      if (opts.acquireLease && this.binaryRoot) {
        this.releaseLease = acquireWriterLease(this.binaryRoot, "sqlite")
      }
      let raw: DatabaseSync | undefined
      try {
        raw = new DatabaseSync(this.filePath)
        raw.exec("PRAGMA journal_mode = WAL;")
        raw.exec(`PRAGMA synchronous = ${this.synchronous};`)
        raw.exec("PRAGMA foreign_keys = ON;")
        raw.exec("PRAGMA temp_store = MEMORY;")
        raw.exec(`PRAGMA cache_size = -${this.cacheKiB};`)
        raw.exec("PRAGMA mmap_size = 0;")
        raw.exec("PRAGMA busy_timeout = 5000;")
        this.writer = wrapConnection(raw, true)
        this.initSchema()
        restrictPermissions(this.filePath)
      } catch (error) {
        try {
          raw?.close()
        } finally {
          this.releaseLease?.()
          this.releaseLease = null
        }
        throw error
      }
    } else {
      const raw = new DatabaseSync(":memory:")
      raw.exec("PRAGMA journal_mode = MEMORY;")
      raw.exec("PRAGMA synchronous = OFF;")
      raw.exec("PRAGMA foreign_keys = ON;")
      raw.exec("PRAGMA temp_store = MEMORY;")
      this.writer = wrapConnection(raw, true)
      this.initSchema()
    }
  }

  private initSchema(): void {
    this.writer.db.exec(`BEGIN IMMEDIATE; ${SCHEMA_DDL} COMMIT;`)
    this.writer
      .prepare("INSERT OR IGNORE INTO idb_meta (key, value) VALUES ('format', ?)")
      .run(SQLITE_IDB_SCHEMA_FORMAT)
    this.writer
      .prepare("INSERT OR IGNORE INTO idb_meta (key, value) VALUES ('sequence', '0')")
      .run()
    const seqRow = this.writer
      .prepare("SELECT value FROM idb_meta WHERE key = 'sequence'")
      .get() as { value?: string } | undefined
    this.commitSeq = Number(seqRow?.value ?? 0) || 0
    this.reloadMetadata()
  }

  isClosed(): boolean {
    return this.closed
  }

  sequence(): number {
    return this.commitSeq
  }

  /** Reset the persisted monotonic commit sequence (used once right after fresh-boot seeding). */
  resetSequence(value = 0): void {
    const w = this.beginWrite()
    try {
      w.prepare("UPDATE idb_meta SET value = ? WHERE key = 'sequence'").run(String(value))
      this.commitSeq = value
      this.commitWrite(false)
    } catch (error) {
      this.rollbackWrite(false)
      throw error
    }
  }

  activeReaderCount(): number {
    return this.activeReaders
  }

  /** Reload all database, store, and index metadata from SQLite (<1 ms). */
  reloadMetadata(): void {
    const next = new Map<string, DatabaseMeta>()
    const dbById = new Map<number, DatabaseMeta>()
    const dbs = this.writer
      .prepare("SELECT id, name, version FROM idb_databases ORDER BY id")
      .all() as Array<{ id: number; name: string; version: number }>
    for (const row of dbs) {
      const meta: DatabaseMeta = {
        id: Number(row.id),
        name: String(row.name),
        version: Number(row.version),
        stores: new Map(),
      }
      next.set(meta.name, meta)
      dbById.set(meta.id, meta)
    }

    const storeById = new Map<number, ObjectStoreMeta>()
    const stores = this.writer
      .prepare(
        "SELECT id, database_id, name, key_path, auto_increment, key_gen_current FROM idb_object_stores ORDER BY id"
      )
      .all() as Array<{
      id: number
      database_id: number
      name: string
      key_path: string | null
      auto_increment: number
      key_gen_current: number
    }>
    for (const row of stores) {
      const dbMeta = dbById.get(Number(row.database_id))
      if (!dbMeta) continue
      const meta: ObjectStoreMeta = {
        id: Number(row.id),
        databaseId: dbMeta.id,
        name: String(row.name),
        keyPath: row.key_path === null ? null : (JSON.parse(row.key_path) as string | string[]),
        autoIncrement: row.auto_increment !== 0,
        keyGenCurrent: Number(row.key_gen_current),
        indexes: new Map(),
      }
      dbMeta.stores.set(meta.name, meta)
      storeById.set(meta.id, meta)
    }

    const indexes = this.writer
      .prepare(
        "SELECT id, object_store_id, name, key_path, is_unique, multi_entry FROM idb_indexes ORDER BY id"
      )
      .all() as Array<{
      id: number
      object_store_id: number
      name: string
      key_path: string
      is_unique: number
      multi_entry: number
    }>
    for (const row of indexes) {
      const storeMeta = storeById.get(Number(row.object_store_id))
      if (!storeMeta) continue
      const idx: IndexMeta = {
        id: Number(row.id),
        objectStoreId: storeMeta.id,
        name: String(row.name),
        keyPath: JSON.parse(row.key_path) as string | string[],
        unique: row.is_unique !== 0,
        multiEntry: row.multi_entry !== 0,
      }
      storeMeta.indexes.set(idx.name, idx)
    }

    this.metadataCache = next
  }

  getDatabaseMeta(name: string): DatabaseMeta | undefined {
    return this.metadataCache.get(name)
  }

  listDatabases(): Array<{ name: string; version: number }> {
    return [...this.metadataCache.values()].map((d) => ({ name: d.name, version: d.version }))
  }

  ensureDatabaseRecord(conn: ManagedConnection, name: string, initialVersion = 0): DatabaseMeta {
    const existing = this.metadataCache.get(name)
    if (existing) return existing
    const row = conn
      .prepare("INSERT INTO idb_databases (name, version) VALUES (?, ?) RETURNING id")
      .get(name, initialVersion) as { id: number }
    const meta: DatabaseMeta = {
      id: Number(row.id),
      name,
      version: initialVersion,
      stores: new Map(),
    }
    this.metadataCache.set(name, meta)
    return meta
  }

  setDatabaseVersion(conn: ManagedConnection, dbMeta: DatabaseMeta, version: number): void {
    conn.prepare("UPDATE idb_databases SET version = ? WHERE id = ?").run(version, dbMeta.id)
    dbMeta.version = version
  }

  deleteDatabaseRecord(name: string): boolean {
    const existing = this.metadataCache.get(name)
    if (!existing) return false
    this.writer.db.exec("BEGIN IMMEDIATE")
    try {
      this.writer.prepare("DELETE FROM idb_databases WHERE id = ?").run(existing.id)
      this.commitSeq += 1
      this.writer
        .prepare("UPDATE idb_meta SET value = ? WHERE key = 'sequence'")
        .run(String(this.commitSeq))
      this.writer.db.exec("COMMIT")
      this.metadataCache.delete(name)
      return true
    } catch (error) {
      try {
        this.writer.db.exec("ROLLBACK")
      } catch {
        // Already rolled back.
      }
      throw error
    }
  }

  // ── Connection & Transaction Management ────────────────────────────────────

  /**
   * Acquire a read connection and IMMEDIATELY pin its WAL MVCC snapshot by
   * issuing a zero-cost `SELECT 1` after `BEGIN DEFERRED`.
   */
  beginRead(): ManagedConnection {
    if (this.closed) throw new Error("SqliteDbEngine is closed.")
    if (this.mode === "memory") {
      // Single-connection memory mode: serialize through the transaction scheduler;
      // the writer connection itself runs readonly reads directly.
      this.activeReaders += 1
      return this.writer
    }
    let conn = this.idleReaders.pop()
    if (!conn) {
      const raw = new DatabaseSync(this.filePath!, { readOnly: true })
      raw.exec("PRAGMA query_only = ON;")
      raw.exec("PRAGMA temp_store = MEMORY;")
      raw.exec(`PRAGMA cache_size = -${this.readerCacheKiB};`)
      raw.exec("PRAGMA mmap_size = 0;")
      raw.exec("PRAGMA busy_timeout = 5000;")
      conn = wrapConnection(raw, false)
    }
    this.activeReaders += 1
    try {
      conn.db.exec("BEGIN DEFERRED")
      // Pin the WAL read-mark synchronously right now so concurrent writes
      // committed after admission are invisible to this snapshot.
      conn.prepare("SELECT 1 FROM idb_databases LIMIT 1").get()
      return conn
    } catch (error) {
      this.activeReaders -= 1
      try {
        conn.db.close()
      } catch {
        // ignore
      }
      throw error
    }
  }

  endRead(conn: ManagedConnection): void {
    this.activeReaders = Math.max(0, this.activeReaders - 1)
    if (this.mode === "memory") return
    try {
      conn.db.exec("COMMIT")
    } catch {
      try {
        conn.db.exec("ROLLBACK")
      } catch {
        // ignore
      }
    }
    if (this.closed || this.idleReaders.length >= this.maxIdleReaders) {
      try {
        conn.db.close()
      } catch {
        // ignore
      }
      return
    }
    this.idleReaders.push(conn)
  }

  beginWrite(): ManagedConnection {
    if (this.closed) throw new Error("SqliteDbEngine is closed.")
    this.writer.db.exec("BEGIN IMMEDIATE")
    return this.writer
  }

  commitWrite(incrementSequence = true): number {
    if (incrementSequence) {
      this.commitSeq += 1
      this.writer
        .prepare("UPDATE idb_meta SET value = ? WHERE key = 'sequence'")
        .run(String(this.commitSeq))
    }
    this.writer.db.exec("COMMIT")
    if (this.mode === "disk" && this.checkpointEveryCommits > 0) {
      this.commitsSinceMaintain += 1
      if (this.commitsSinceMaintain >= this.checkpointEveryCommits) {
        this.commitsSinceMaintain = 0
        try {
          this.maintain()
        } catch {
          // Upkeep failure does not compromise already-committed durability.
        }
      }
    }
    return this.commitSeq
  }

  rollbackWrite(reloadMeta = false): void {
    try {
      this.writer.db.exec("ROLLBACK")
    } catch {
      // Already rolled back by SQLite.
    }
    if (reloadMeta) this.reloadMetadata()
  }

  savepoint(conn: ManagedConnection, name = "sp_req"): void {
    conn.db.exec(`SAVEPOINT ${name}`)
  }

  releaseSavepoint(conn: ManagedConnection, name = "sp_req"): void {
    conn.db.exec(`RELEASE SAVEPOINT ${name}`)
  }

  rollbackToSavepoint(conn: ManagedConnection, name = "sp_req"): void {
    conn.db.exec(`ROLLBACK TO SAVEPOINT ${name}; RELEASE SAVEPOINT ${name}`)
  }

  /** Fast snapshot/restore for `:memory:` mode (used by Jest test fixtures). */
  serializeMemory(): Uint8Array {
    if (this.mode !== "memory") {
      throw new Error("serializeMemory() is only valid for :memory: engines.")
    }
    return this.writer.db.serialize()
  }

  deserializeMemory(snapshot: Uint8Array): void {
    if (this.mode !== "memory") {
      throw new Error("deserializeMemory() is only valid for :memory: engines.")
    }
    this.writer.clearStatements()
    this.writer.db.deserialize(snapshot)
    this.writer.db.exec("PRAGMA foreign_keys = ON;")
    const seqRow = this.writer
      .prepare("SELECT value FROM idb_meta WHERE key = 'sequence'")
      .get() as { value?: string } | undefined
    this.commitSeq = Number(seqRow?.value ?? 0) || 0
    this.reloadMetadata()
  }

  // ── Schema DDL (called inside versionchange write transaction) ─────────────

  createObjectStore(
    conn: ManagedConnection,
    dbMeta: DatabaseMeta,
    name: string,
    keyPath: string | string[] | null,
    autoIncrement: boolean
  ): ObjectStoreMeta {
    const row = conn
      .prepare(
        "INSERT INTO idb_object_stores (database_id, name, key_path, auto_increment, key_gen_current) " +
          "VALUES (?, ?, ?, ?, 1) RETURNING id"
      )
      .get(
        dbMeta.id,
        name,
        keyPath === null ? null : JSON.stringify(keyPath),
        autoIncrement ? 1 : 0
      ) as { id: number }
    const storeMeta: ObjectStoreMeta = {
      id: Number(row.id),
      databaseId: dbMeta.id,
      name,
      keyPath,
      autoIncrement,
      keyGenCurrent: 1,
      indexes: new Map(),
    }
    dbMeta.stores.set(name, storeMeta)
    return storeMeta
  }

  deleteObjectStore(conn: ManagedConnection, dbMeta: DatabaseMeta, name: string): void {
    const store = dbMeta.stores.get(name)
    if (!store) return
    conn.prepare("DELETE FROM idb_object_stores WHERE id = ?").run(store.id)
    dbMeta.stores.delete(name)
  }

  renameObjectStore(
    conn: ManagedConnection,
    dbMeta: DatabaseMeta,
    storeMeta: ObjectStoreMeta,
    newName: string
  ): void {
    conn.prepare("UPDATE idb_object_stores SET name = ? WHERE id = ?").run(newName, storeMeta.id)
    dbMeta.stores.delete(storeMeta.name)
    storeMeta.name = newName
    dbMeta.stores.set(newName, storeMeta)
  }

  createIndex(
    conn: ManagedConnection,
    storeMeta: ObjectStoreMeta,
    name: string,
    keyPath: string | string[],
    unique: boolean,
    multiEntry: boolean
  ): IndexMeta {
    const row = conn
      .prepare(
        "INSERT INTO idb_indexes (object_store_id, name, key_path, is_unique, multi_entry) " +
          "VALUES (?, ?, ?, ?, ?) RETURNING id"
      )
      .get(storeMeta.id, name, JSON.stringify(keyPath), unique ? 1 : 0, multiEntry ? 1 : 0) as {
      id: number
    }
    const idxMeta: IndexMeta = {
      id: Number(row.id),
      objectStoreId: storeMeta.id,
      name,
      keyPath,
      unique,
      multiEntry,
    }
    storeMeta.indexes.set(name, idxMeta)

    // Backfill existing records in this object store (W3C IndexedDB §4.8).
    // Any unique constraint violation throws ConstraintError and aborts versionchange.
    const existingRows = conn
      .prepare("SELECT row_id, key, value, value_codec FROM idb_records WHERE object_store_id = ?")
      .iterate(storeMeta.id) as Iterable<{
      row_id: number
      key: Uint8Array
      value: Uint8Array
      value_codec: number
    }>
    for (const rec of existingRows) {
      const value = decodeStoredValue(rec.value, rec.value_codec, this.binaryRoot)
      this.insertIndexEntriesForRecord(conn, idxMeta, Number(rec.row_id), rec.key, value)
    }

    return idxMeta
  }

  deleteIndex(conn: ManagedConnection, storeMeta: ObjectStoreMeta, name: string): void {
    const idx = storeMeta.indexes.get(name)
    if (!idx) return
    conn.prepare("DELETE FROM idb_indexes WHERE id = ?").run(idx.id)
    storeMeta.indexes.delete(name)
  }

  renameIndex(
    conn: ManagedConnection,
    storeMeta: ObjectStoreMeta,
    idxMeta: IndexMeta,
    newName: string
  ): void {
    conn.prepare("UPDATE idb_indexes SET name = ? WHERE id = ?").run(newName, idxMeta.id)
    storeMeta.indexes.delete(idxMeta.name)
    idxMeta.name = newName
    storeMeta.indexes.set(newName, idxMeta)
  }

  // ── Record Mutations ───────────────────────────────────────────────────────

  private insertIndexEntriesForRecord(
    conn: ManagedConnection,
    idx: IndexMeta,
    rowId: number,
    pkBytes: Uint8Array,
    value: unknown
  ): void {
    let extracted: { found: boolean; key?: IdbValidKey; multiKeys?: IdbValidKey[] }
    try {
      extracted = extractKey(idx.keyPath, value, idx.multiEntry)
    } catch (error) {
      // Per W3C IndexedDB: an invalid index key simply omits the record from the index.
      if (error instanceof DOMException && error.name === "DataError") return
      throw error
    }
    if (!extracted.found) return

    const keys =
      idx.multiEntry && extracted.multiKeys
        ? extracted.multiKeys
        : extracted.key !== undefined
          ? [extracted.key]
          : []
    if (keys.length === 0) return

    const table = idx.unique ? "idb_unique_index_entries" : "idb_index_entries"
    const stmt = conn.prepare(
      `INSERT INTO ${table} (index_id, index_key, primary_key, record_row_id) VALUES (?, ?, ?, ?)`
    )
    for (const k of keys) {
      const idxKeyBytes = encodeIdbKey(k)
      try {
        stmt.run(idx.id, idxKeyBytes, pkBytes, rowId)
      } catch (error) {
        if (idx.unique && isUniqueConstraintError(error)) {
          throw new ConstraintError(`Key already exists in unique index "${idx.name}".`)
        }
        throw error
      }
    }
  }

  /**
   * Store a prepared record inside an active write transaction + savepoint.
   * Handles keyPath extraction, key injection, autoIncrement generator rules,
   * overwrite deletion (`ON DELETE CASCADE`), and all secondary indexes.
   */
  storeRecord(
    conn: ManagedConnection,
    storeMeta: ObjectStoreMeta,
    prepared: PreparedValue,
    encodedValue: { codec: number; bytes: Uint8Array },
    explicitKey: IdbValidKey | undefined,
    noOverwrite: boolean
  ): IdbValidKey {
    let key: IdbValidKey | undefined = explicitKey
    const valueForIndexes = prepared.snapshotValue
    let finalEncoded = encodedValue
    const prevKeyGen = storeMeta.keyGenCurrent

    // Extract inline key when store has keyPath
    if (storeMeta.keyPath !== null) {
      const extracted = extractKey(storeMeta.keyPath, valueForIndexes, false)
      if (extracted.found && extracted.key !== undefined) {
        key = extracted.key
      }
    }

    // Generate autoIncrement key when absent
    let keyGenUpdated = false
    if (key === undefined) {
      if (!storeMeta.autoIncrement) {
        throw new DataError("Evaluating the object store's key path did not yield a value.")
      }
      if (storeMeta.keyGenCurrent > MAX_KEY_GENERATOR) {
        throw new ConstraintError("Key generator exceeded maximum value 2^53.")
      }
      key = storeMeta.keyGenCurrent
      storeMeta.keyGenCurrent += 1
      keyGenUpdated = true

      if (typeof storeMeta.keyPath === "string") {
        if (!canInjectKey(storeMeta.keyPath, valueForIndexes)) {
          storeMeta.keyGenCurrent = prevKeyGen
          throw new DataError("Cannot inject generated key into value.")
        }
        injectKey(storeMeta.keyPath, valueForIndexes, key)
        // Re-encode value with injected key
        if (finalEncoded.codec === 2) {
          finalEncoded = {
            codec: 2,
            bytes: Buffer.from(JSON.stringify(valueForIndexes), "utf8"),
          }
        } else {
          // Patch inline key directly into already-encoded envelope or re-encode
          // Re-encoding synchronously is safe because all Blobs were already staged
          // in WeakMap / already written if needed — for simplicity re-encode via
          // JSON patch if top-level property, else full sync encode.
          const parsed = JSON.parse(Buffer.from(finalEncoded.bytes).toString("utf8")) as Record<
            string,
            unknown
          >
          injectKey(storeMeta.keyPath, parsed, key)
          finalEncoded = {
            codec: finalEncoded.codec,
            bytes: Buffer.from(JSON.stringify(parsed), "utf8"),
          }
        }
      }
    } else if (
      storeMeta.autoIncrement &&
      typeof key === "number" &&
      key >= storeMeta.keyGenCurrent
    ) {
      const floored = Math.floor(key)
      const nextVal = floored >= MAX_KEY_GENERATOR ? MAX_KEY_GENERATOR + 1 : floored + 1
      if (nextVal > storeMeta.keyGenCurrent) {
        storeMeta.keyGenCurrent = nextVal
        keyGenUpdated = true
      }
    }

    const pkBytes = encodeIdbKey(key)

    try {
      if (keyGenUpdated) {
        conn
          .prepare("UPDATE idb_object_stores SET key_gen_current = ? WHERE id = ?")
          .run(storeMeta.keyGenCurrent, storeMeta.id)
      }

      if (!noOverwrite) {
        conn
          .prepare("DELETE FROM idb_records WHERE object_store_id = ? AND key = ?")
          .run(storeMeta.id, pkBytes)
      }

      let rowId: number
      try {
        const inserted = conn
          .prepare(
            "INSERT INTO idb_records (object_store_id, key, value, value_codec) VALUES (?, ?, ?, ?) RETURNING row_id"
          )
          .get(storeMeta.id, pkBytes, finalEncoded.bytes, finalEncoded.codec) as { row_id: number }
        rowId = Number(inserted.row_id)
      } catch (error) {
        if (noOverwrite && isUniqueConstraintError(error)) {
          throw new ConstraintError("Key already exists in the object store.")
        }
        throw error
      }

      for (const idx of storeMeta.indexes.values()) {
        this.insertIndexEntriesForRecord(conn, idx, rowId, pkBytes, valueForIndexes)
      }

      return key
    } catch (error) {
      // Restore in-memory keyGenCurrent (SQLite SAVEPOINT restores DB column).
      storeMeta.keyGenCurrent = prevKeyGen
      throw error
    }
  }

  deleteStoreRange(
    conn: ManagedConnection,
    storeMeta: ObjectStoreMeta,
    range: SqliteIDBKeyRange
  ): void {
    const params: SQLInputValue[] = [storeMeta.id]
    const where = buildRangeWhere("key", range, params)
    conn.prepare(`DELETE FROM idb_records WHERE object_store_id = ?${where}`).run(...params)
  }

  clearStore(conn: ManagedConnection, storeMeta: ObjectStoreMeta): void {
    conn.prepare("DELETE FROM idb_records WHERE object_store_id = ?").run(storeMeta.id)
  }

  // ── ObjectStore Reads ──────────────────────────────────────────────────────

  getStoreValue(
    conn: ManagedConnection,
    storeMeta: ObjectStoreMeta,
    range: SqliteIDBKeyRange
  ): unknown {
    const params: SQLInputValue[] = [storeMeta.id]
    const where = buildRangeWhere("key", range, params)
    const row = conn
      .prepare(
        `SELECT value, value_codec FROM idb_records WHERE object_store_id = ?${where} ORDER BY key ASC LIMIT 1`
      )
      .get(...params) as { value: Uint8Array; value_codec: number } | undefined
    if (!row) return undefined
    return decodeStoredValue(row.value, row.value_codec, this.binaryRoot)
  }

  getStoreKey(
    conn: ManagedConnection,
    storeMeta: ObjectStoreMeta,
    range: SqliteIDBKeyRange
  ): IdbValidKey | undefined {
    const params: SQLInputValue[] = [storeMeta.id]
    const where = buildRangeWhere("key", range, params)
    const row = conn
      .prepare(
        `SELECT key FROM idb_records WHERE object_store_id = ?${where} ORDER BY key ASC LIMIT 1`
      )
      .get(...params) as { key: Uint8Array } | undefined
    return row ? decodeIdbKey(row.key) : undefined
  }

  countStore(
    conn: ManagedConnection,
    storeMeta: ObjectStoreMeta,
    range: SqliteIDBKeyRange | undefined
  ): number {
    const params: SQLInputValue[] = [storeMeta.id]
    const where = buildRangeWhere("key", range, params)
    const row = conn
      .prepare(`SELECT COUNT(*) AS cnt FROM idb_records WHERE object_store_id = ?${where}`)
      .get(...params) as { cnt: number }
    return Number(row.cnt)
  }

  getAllStoreValues(
    conn: ManagedConnection,
    storeMeta: ObjectStoreMeta,
    range: SqliteIDBKeyRange | undefined,
    count: number | undefined,
    direction: IDBCursorDirection = "next"
  ): unknown[] {
    const desc = direction === "prev" || direction === "prevunique"
    const params: SQLInputValue[] = [storeMeta.id]
    const where = buildRangeWhere("key", range, params)
    const limitSql = count !== undefined && count > 0 ? " LIMIT ?" : ""
    if (limitSql) params.push(count!)
    const rows = conn
      .prepare(
        `SELECT value, value_codec FROM idb_records WHERE object_store_id = ?${where} ORDER BY key ${desc ? "DESC" : "ASC"}${limitSql}`
      )
      .all(...params) as Array<{ value: Uint8Array; value_codec: number }>
    return rows.map((r) => decodeStoredValue(r.value, r.value_codec, this.binaryRoot))
  }

  getAllStoreKeys(
    conn: ManagedConnection,
    storeMeta: ObjectStoreMeta,
    range: SqliteIDBKeyRange | undefined,
    count: number | undefined,
    direction: IDBCursorDirection = "next"
  ): IdbValidKey[] {
    const desc = direction === "prev" || direction === "prevunique"
    const params: SQLInputValue[] = [storeMeta.id]
    const where = buildRangeWhere("key", range, params)
    const limitSql = count !== undefined && count > 0 ? " LIMIT ?" : ""
    if (limitSql) params.push(count!)
    const rows = conn
      .prepare(
        `SELECT key FROM idb_records WHERE object_store_id = ?${where} ORDER BY key ${desc ? "DESC" : "ASC"}${limitSql}`
      )
      .all(...params) as Array<{ key: Uint8Array }>
    return rows.map((r) => decodeIdbKey(r.key))
  }

  getAllStoreRecords(
    conn: ManagedConnection,
    storeMeta: ObjectStoreMeta,
    range: SqliteIDBKeyRange | undefined,
    count: number | undefined,
    direction: IDBCursorDirection = "next"
  ): Array<{ key: IdbValidKey; primaryKey: IdbValidKey; value: unknown }> {
    const desc = direction === "prev" || direction === "prevunique"
    const params: SQLInputValue[] = [storeMeta.id]
    const where = buildRangeWhere("key", range, params)
    const limitSql = count !== undefined && count > 0 ? " LIMIT ?" : ""
    if (limitSql) params.push(count!)
    const rows = conn
      .prepare(
        `SELECT key, value, value_codec FROM idb_records WHERE object_store_id = ?${where} ORDER BY key ${desc ? "DESC" : "ASC"}${limitSql}`
      )
      .all(...params) as Array<{ key: Uint8Array; value: Uint8Array; value_codec: number }>
    return rows.map((r) => {
      const k = decodeIdbKey(r.key)
      return {
        key: k,
        primaryKey: decodeIdbKey(r.key),
        value: decodeStoredValue(r.value, r.value_codec, this.binaryRoot),
      }
    })
  }

  // ── Index Reads ────────────────────────────────────────────────────────────

  private indexTable(idx: IndexMeta): string {
    return idx.unique ? "idb_unique_index_entries" : "idb_index_entries"
  }

  getIndexValue(conn: ManagedConnection, idx: IndexMeta, range: SqliteIDBKeyRange): unknown {
    const table = this.indexTable(idx)
    const params: SQLInputValue[] = [idx.id]
    const where = buildRangeWhere("ie.index_key", range, params)
    const order = idx.unique ? "ie.index_key ASC" : "ie.index_key ASC, ie.primary_key ASC"
    const row = conn
      .prepare(
        `SELECT r.value, r.value_codec FROM ${table} ie JOIN idb_records r ON r.row_id = ie.record_row_id ` +
          `WHERE ie.index_id = ?${where} ORDER BY ${order} LIMIT 1`
      )
      .get(...params) as { value: Uint8Array; value_codec: number } | undefined
    return row ? decodeStoredValue(row.value, row.value_codec, this.binaryRoot) : undefined
  }

  getIndexKey(
    conn: ManagedConnection,
    idx: IndexMeta,
    range: SqliteIDBKeyRange
  ): IdbValidKey | undefined {
    const table = this.indexTable(idx)
    const params: SQLInputValue[] = [idx.id]
    const where = buildRangeWhere("index_key", range, params)
    const order = idx.unique ? "index_key ASC" : "index_key ASC, primary_key ASC"
    const row = conn
      .prepare(
        `SELECT primary_key FROM ${table} WHERE index_id = ?${where} ORDER BY ${order} LIMIT 1`
      )
      .get(...params) as { primary_key: Uint8Array } | undefined
    return row ? decodeIdbKey(row.primary_key) : undefined
  }

  countIndex(
    conn: ManagedConnection,
    idx: IndexMeta,
    range: SqliteIDBKeyRange | undefined
  ): number {
    const table = this.indexTable(idx)
    const params: SQLInputValue[] = [idx.id]
    const where = buildRangeWhere("index_key", range, params)
    const row = conn
      .prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE index_id = ?${where}`)
      .get(...params) as { cnt: number }
    return Number(row.cnt)
  }

  getAllIndexValues(
    conn: ManagedConnection,
    idx: IndexMeta,
    range: SqliteIDBKeyRange | undefined,
    count: number | undefined,
    direction: IDBCursorDirection = "next"
  ): unknown[] {
    if (!idx.unique && (direction === "nextunique" || direction === "prevunique")) {
      return this.getAllIndexUniqueRecords(conn, idx, range, count, direction, true).map(
        (r) => r.value
      )
    }
    const desc = direction === "prev" || direction === "prevunique"
    const table = this.indexTable(idx)
    const params: SQLInputValue[] = [idx.id]
    const where = buildRangeWhere("ie.index_key", range, params)
    const order = idx.unique
      ? `ie.index_key ${desc ? "DESC" : "ASC"}`
      : `ie.index_key ${desc ? "DESC" : "ASC"}, ie.primary_key ${desc ? "DESC" : "ASC"}`
    const limitSql = count !== undefined && count > 0 ? " LIMIT ?" : ""
    if (limitSql) params.push(count!)
    const rows = conn
      .prepare(
        `SELECT r.value, r.value_codec FROM ${table} ie JOIN idb_records r ON r.row_id = ie.record_row_id ` +
          `WHERE ie.index_id = ?${where} ORDER BY ${order}${limitSql}`
      )
      .all(...params) as Array<{ value: Uint8Array; value_codec: number }>
    return rows.map((r) => decodeStoredValue(r.value, r.value_codec, this.binaryRoot))
  }

  getAllIndexKeys(
    conn: ManagedConnection,
    idx: IndexMeta,
    range: SqliteIDBKeyRange | undefined,
    count: number | undefined,
    direction: IDBCursorDirection = "next"
  ): IdbValidKey[] {
    if (!idx.unique && (direction === "nextunique" || direction === "prevunique")) {
      return this.getAllIndexUniqueRecords(conn, idx, range, count, direction, false).map(
        (r) => r.primaryKey
      )
    }
    const desc = direction === "prev" || direction === "prevunique"
    const table = this.indexTable(idx)
    const params: SQLInputValue[] = [idx.id]
    const where = buildRangeWhere("index_key", range, params)
    const order = idx.unique
      ? `index_key ${desc ? "DESC" : "ASC"}`
      : `index_key ${desc ? "DESC" : "ASC"}, primary_key ${desc ? "DESC" : "ASC"}`
    const limitSql = count !== undefined && count > 0 ? " LIMIT ?" : ""
    if (limitSql) params.push(count!)
    const rows = conn
      .prepare(
        `SELECT primary_key FROM ${table} WHERE index_id = ?${where} ORDER BY ${order}${limitSql}`
      )
      .all(...params) as Array<{ primary_key: Uint8Array }>
    return rows.map((r) => decodeIdbKey(r.primary_key))
  }

  getAllIndexRecords(
    conn: ManagedConnection,
    idx: IndexMeta,
    range: SqliteIDBKeyRange | undefined,
    count: number | undefined,
    direction: IDBCursorDirection = "next"
  ): Array<{ key: IdbValidKey; primaryKey: IdbValidKey; value: unknown }> {
    if (!idx.unique && (direction === "nextunique" || direction === "prevunique")) {
      return this.getAllIndexUniqueRecords(conn, idx, range, count, direction, true)
    }
    const desc = direction === "prev" || direction === "prevunique"
    const table = this.indexTable(idx)
    const params: SQLInputValue[] = [idx.id]
    const where = buildRangeWhere("ie.index_key", range, params)
    const order = idx.unique
      ? `ie.index_key ${desc ? "DESC" : "ASC"}`
      : `ie.index_key ${desc ? "DESC" : "ASC"}, ie.primary_key ${desc ? "DESC" : "ASC"}`
    const limitSql = count !== undefined && count > 0 ? " LIMIT ?" : ""
    if (limitSql) params.push(count!)
    const rows = conn
      .prepare(
        `SELECT ie.index_key, ie.primary_key, r.value, r.value_codec FROM ${table} ie ` +
          `JOIN idb_records r ON r.row_id = ie.record_row_id ` +
          `WHERE ie.index_id = ?${where} ORDER BY ${order}${limitSql}`
      )
      .all(...params) as Array<{
      index_key: Uint8Array
      primary_key: Uint8Array
      value: Uint8Array
      value_codec: number
    }>
    return rows.map((r) => ({
      key: decodeIdbKey(r.index_key),
      primaryKey: decodeIdbKey(r.primary_key),
      value: decodeStoredValue(r.value, r.value_codec, this.binaryRoot),
    }))
  }

  /**
   * For `nextunique` and `prevunique` on non-unique indexes: per W3C IndexedDB,
   * both directions emit the LOWEST `primary_key` for each distinct `index_key`.
   */
  private getAllIndexUniqueRecords(
    conn: ManagedConnection,
    idx: IndexMeta,
    range: SqliteIDBKeyRange | undefined,
    count: number | undefined,
    direction: "nextunique" | "prevunique",
    includeValue: boolean
  ): Array<{ key: IdbValidKey; primaryKey: IdbValidKey; value: unknown }> {
    const desc = direction === "prevunique"
    const params: SQLInputValue[] = [idx.id]
    const where = buildRangeWhere("index_key", range, params)
    const limitSql = count !== undefined && count > 0 ? " LIMIT ?" : ""
    if (limitSql) params.push(count!)
    // Because PRIMARY KEY (index_id, index_key, primary_key) orders primary_key ASC,
    // MIN(primary_key) per index_key gives the exact W3C lowest primary key!
    const distinctKeys = conn
      .prepare(
        `SELECT index_key, MIN(primary_key) AS primary_key FROM idb_index_entries ` +
          `WHERE index_id = ?${where} GROUP BY index_key ORDER BY index_key ${desc ? "DESC" : "ASC"}${limitSql}`
      )
      .all(...params) as Array<{ index_key: Uint8Array; primary_key: Uint8Array }>

    if (!includeValue) {
      return distinctKeys.map((r) => ({
        key: decodeIdbKey(r.index_key),
        primaryKey: decodeIdbKey(r.primary_key),
        value: undefined,
      }))
    }
    const fetchVal = conn.prepare(
      "SELECT value, value_codec FROM idb_records WHERE object_store_id = ? AND key = ?"
    )
    return distinctKeys.map((r) => {
      const rec = fetchVal.get(idx.objectStoreId, r.primary_key) as {
        value: Uint8Array
        value_codec: number
      }
      return {
        key: decodeIdbKey(r.index_key),
        primaryKey: decodeIdbKey(r.primary_key),
        value: decodeStoredValue(rec.value, rec.value_codec, this.binaryRoot),
      }
    })
  }

  // ── Keyset-Paginated Cursor Seeking (ObjectStore & Index) ──────────────────

  seekStoreCursor(
    conn: ManagedConnection,
    storeMeta: ObjectStoreMeta,
    range: SqliteIDBKeyRange | undefined,
    direction: IDBCursorDirection,
    posKeyBytes: Uint8Array | undefined,
    targetKeyBytes: Uint8Array | undefined,
    includeValue: boolean,
    limit: number
  ): CursorRow[] {
    const desc = direction === "prev" || direction === "prevunique"
    const params: SQLInputValue[] = [storeMeta.id]
    let where = buildRangeWhere("key", range, params)
    if (posKeyBytes !== undefined) {
      where += desc ? " AND key < ?" : " AND key > ?"
      params.push(posKeyBytes)
    }
    if (targetKeyBytes !== undefined) {
      where += desc ? " AND key <= ?" : " AND key >= ?"
      params.push(targetKeyBytes)
    }
    params.push(limit)
    const selectCols = includeValue ? "key, value, value_codec" : "key"
    const rows = conn
      .prepare(
        `SELECT ${selectCols} FROM idb_records WHERE object_store_id = ?${where} ORDER BY key ${desc ? "DESC" : "ASC"} LIMIT ?`
      )
      .all(...params) as Array<{ key: Uint8Array; value?: Uint8Array; value_codec?: number }>
    return rows.map((r) => {
      const decodedKey = decodeIdbKey(r.key)
      return {
        keyBytes: r.key,
        primaryKeyBytes: r.key,
        key: decodedKey,
        primaryKey: decodeIdbKey(r.key),
        ...(includeValue
          ? { value: decodeStoredValue(r.value!, r.value_codec!, this.binaryRoot) }
          : {}),
      }
    })
  }

  seekIndexCursor(
    conn: ManagedConnection,
    idx: IndexMeta,
    range: SqliteIDBKeyRange | undefined,
    direction: IDBCursorDirection,
    posKeyBytes: Uint8Array | undefined,
    posPkBytes: Uint8Array | undefined,
    targetKeyBytes: Uint8Array | undefined,
    targetPkBytes: Uint8Array | undefined,
    includeValue: boolean,
    limit: number
  ): CursorRow[] {
    const table = this.indexTable(idx)
    const desc = direction === "prev" || direction === "prevunique"
    const uniqueDir = direction === "nextunique" || direction === "prevunique"

    if (!idx.unique && uniqueDir) {
      return this.seekIndexUniqueCursor(
        conn,
        idx,
        range,
        direction as "nextunique" | "prevunique",
        posKeyBytes,
        targetKeyBytes,
        includeValue,
        limit
      )
    }

    const params: SQLInputValue[] = [idx.id]
    let where = buildRangeWhere("ie.index_key", range, params)

    if (posKeyBytes !== undefined) {
      if (idx.unique || posPkBytes === undefined) {
        where += desc ? " AND ie.index_key < ?" : " AND ie.index_key > ?"
        params.push(posKeyBytes)
      } else {
        where += desc
          ? " AND (ie.index_key < ? OR (ie.index_key = ? AND ie.primary_key < ?))"
          : " AND (ie.index_key > ? OR (ie.index_key = ? AND ie.primary_key > ?))"
        params.push(posKeyBytes, posKeyBytes, posPkBytes)
      }
    }

    if (targetKeyBytes !== undefined) {
      if (targetPkBytes !== undefined && !idx.unique) {
        where += desc
          ? " AND (ie.index_key < ? OR (ie.index_key = ? AND ie.primary_key <= ?))"
          : " AND (ie.index_key > ? OR (ie.index_key = ? AND ie.primary_key >= ?))"
        params.push(targetKeyBytes, targetKeyBytes, targetPkBytes)
      } else {
        where += desc ? " AND ie.index_key <= ?" : " AND ie.index_key >= ?"
        params.push(targetKeyBytes)
      }
    }

    params.push(limit)
    const order = idx.unique
      ? `ie.index_key ${desc ? "DESC" : "ASC"}`
      : `ie.index_key ${desc ? "DESC" : "ASC"}, ie.primary_key ${desc ? "DESC" : "ASC"}`

    if (includeValue) {
      const rows = conn
        .prepare(
          `SELECT ie.index_key, ie.primary_key, r.value, r.value_codec FROM ${table} ie ` +
            `JOIN idb_records r ON r.row_id = ie.record_row_id ` +
            `WHERE ie.index_id = ?${where} ORDER BY ${order} LIMIT ?`
        )
        .all(...params) as Array<{
        index_key: Uint8Array
        primary_key: Uint8Array
        value: Uint8Array
        value_codec: number
      }>
      return rows.map((r) => ({
        keyBytes: r.index_key,
        primaryKeyBytes: r.primary_key,
        key: decodeIdbKey(r.index_key),
        primaryKey: decodeIdbKey(r.primary_key),
        value: decodeStoredValue(r.value, r.value_codec, this.binaryRoot),
      }))
    }

    const rows = conn
      .prepare(
        `SELECT ie.index_key, ie.primary_key FROM ${table} ie WHERE ie.index_id = ?${where} ORDER BY ${order} LIMIT ?`
      )
      .all(...params) as Array<{ index_key: Uint8Array; primary_key: Uint8Array }>
    return rows.map((r) => ({
      keyBytes: r.index_key,
      primaryKeyBytes: r.primary_key,
      key: decodeIdbKey(r.index_key),
      primaryKey: decodeIdbKey(r.primary_key),
    }))
  }

  private seekIndexUniqueCursor(
    conn: ManagedConnection,
    idx: IndexMeta,
    range: SqliteIDBKeyRange | undefined,
    direction: "nextunique" | "prevunique",
    posKeyBytes: Uint8Array | undefined,
    targetKeyBytes: Uint8Array | undefined,
    includeValue: boolean,
    limit: number
  ): CursorRow[] {
    const desc = direction === "prevunique"
    const results: CursorRow[] = []
    let cursorPos = posKeyBytes
    const fetchVal = includeValue
      ? conn.prepare(
          "SELECT value, value_codec FROM idb_records WHERE object_store_id = ? AND key = ?"
        )
      : null

    for (let step = 0; step < limit; step += 1) {
      const params: SQLInputValue[] = [idx.id]
      let where = buildRangeWhere("index_key", range, params)
      if (cursorPos !== undefined) {
        where += desc ? " AND index_key < ?" : " AND index_key > ?"
        params.push(cursorPos)
      }
      if (step === 0 && targetKeyBytes !== undefined) {
        where += desc ? " AND index_key <= ?" : " AND index_key >= ?"
        params.push(targetKeyBytes)
      }

      if (!desc) {
        // nextunique: 1 single B-tree seek gives both smallest index_key AND its smallest primary_key!
        const row = conn
          .prepare(
            `SELECT index_key, primary_key FROM idb_index_entries WHERE index_id = ?${where} ` +
              "ORDER BY index_key ASC, primary_key ASC LIMIT 1"
          )
          .get(...params) as { index_key: Uint8Array; primary_key: Uint8Array } | undefined
        if (!row) break
        cursorPos = row.index_key
        const rec = fetchVal
          ? (fetchVal.get(idx.objectStoreId, row.primary_key) as {
              value: Uint8Array
              value_codec: number
            })
          : undefined
        results.push({
          keyBytes: row.index_key,
          primaryKeyBytes: row.primary_key,
          key: decodeIdbKey(row.index_key),
          primaryKey: decodeIdbKey(row.primary_key),
          ...(rec ? { value: decodeStoredValue(rec.value, rec.value_codec, this.binaryRoot) } : {}),
        })
      } else {
        // prevunique: 2 O(log N) seeks — find largest preceding index_key, then its lowest primary_key!
        const keyRow = conn
          .prepare(
            `SELECT index_key FROM idb_index_entries WHERE index_id = ?${where} ORDER BY index_key DESC LIMIT 1`
          )
          .get(...params) as { index_key: Uint8Array } | undefined
        if (!keyRow) break
        const pkRow = conn
          .prepare(
            "SELECT primary_key FROM idb_index_entries WHERE index_id = ? AND index_key = ? ORDER BY primary_key ASC LIMIT 1"
          )
          .get(idx.id, keyRow.index_key) as { primary_key: Uint8Array } | undefined
        if (!pkRow) break
        cursorPos = keyRow.index_key
        const rec = fetchVal
          ? (fetchVal.get(idx.objectStoreId, pkRow.primary_key) as {
              value: Uint8Array
              value_codec: number
            })
          : undefined
        results.push({
          keyBytes: keyRow.index_key,
          primaryKeyBytes: pkRow.primary_key,
          key: decodeIdbKey(keyRow.index_key),
          primaryKey: decodeIdbKey(pkRow.primary_key),
          ...(rec ? { value: decodeStoredValue(rec.value, rec.value_codec, this.binaryRoot) } : {}),
        })
      }
    }
    return results
  }

  // ── Upkeep, Verification & Shutdown ────────────────────────────────────────

  maintain(collectBinaries = true): MaintenanceResult {
    if (this.closed || this.mode !== "disk") {
      return { busy: false, logFrames: 0, checkpointedFrames: 0, prunedBinaries: [] }
    }
    // Use TRUNCATE only when no readers hold WAL read-marks; otherwise PASSIVE.
    const mode = this.activeReaders === 0 ? "TRUNCATE" : "PASSIVE"
    const res = this.writer.prepare(`PRAGMA wal_checkpoint(${mode})`).get() as {
      busy: number
      log: number
      checkpointed: number
    }
    const checkpoint = {
      busy: res.busy !== 0,
      logFrames: Number(res.log ?? 0),
      checkpointedFrames: Number(res.checkpointed ?? 0),
    }
    const prunedBinaries = collectBinaries ? this.pruneUnreferencedBinaries() : []
    return { ...checkpoint, prunedBinaries }
  }

  private pruneUnreferencedBinaries(): string[] {
    if (!this.binaryRoot || !this.filePath?.endsWith(".sqlite")) return []
    if (this.activeReaders > 0 || this.hasSiblingReaders?.()) return []
    // A follower or migration can open a disposable copy with the writer's
    // binaryRoot. Only the canonical SQLite directory can authorize deletion.
    const sqliteDir = path.resolve(this.binaryRoot, "sqlite")
    const currentFile = path.resolve(this.filePath)
    if (path.dirname(currentFile) !== sqliteDir) return []
    const dir = binaryDir(this.binaryRoot)
    const now = Date.now()
    if (
      !fs.existsSync(dir) ||
      !fs.readdirSync(dir).some((name) => {
        const stat = fs.statSync(path.join(dir, name), { throwIfNoEntry: false })
        return stat && now - stat.mtimeMs >= BINARY_PRUNE_GRACE_MS
      })
    ) {
      return []
    }
    const refs = new Set<string>()
    // All databases share binary/<sha256>, including plugins and FusionDB
    // that have not yet been opened since the last restart.
    try {
      const files = fs.readdirSync(sqliteDir)
      if (!files.includes(path.basename(currentFile))) return []
      for (const name of files) {
        if (name.endsWith(".sqlite.migrating")) return []
        if (!name.endsWith(".sqlite")) continue
        const file = path.join(sqliteDir, name)
        const db = file === currentFile ? this.writer.db : openReadOnlySqlite(file)
        try {
          const format = db.prepare("SELECT value FROM idb_meta WHERE key = 'format'").get()
          if (format?.value !== SQLITE_IDB_SCHEMA_FORMAT) return []
          const rows = db.prepare(
            `SELECT value FROM idb_records WHERE value_codec = ${VALUE_CODEC_ENVELOPE}`
          )
          for (const row of rows.iterate()) {
            collectBinaryRefsFromValue(row.value as Uint8Array, VALUE_CODEC_ENVELOPE, refs)
          }
        } finally {
          if (db !== this.writer.db) db.close()
        }
      }
    } catch {
      // A missing, busy or unreadable sibling makes the keep set incomplete.
      return []
    }
    return pruneBinaries(this.binaryRoot, refs, now)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const reader of this.idleReaders) {
      try {
        reader.db.close()
      } catch {
        // ignore
      }
    }
    this.idleReaders.length = 0
    try {
      if (this.mode === "disk" && this.activeReaders === 0) {
        try {
          this.writer.db.exec("PRAGMA wal_checkpoint(TRUNCATE);")
        } catch {
          // Best-effort final checkpoint.
        }
      }
      this.writer.db.close()
      if (this.filePath) restrictPermissions(this.filePath)
    } finally {
      this.releaseLease?.()
      this.releaseLease = null
    }
  }
}

// ── Standalone Verification & Offline Compaction Tooling ─────────────────────

export interface SqliteIdbVerifyResult {
  sequence: number
  databases: Array<{ name: string; version: number; storeCount: number }>
  recordCount: number
  binaryRefCount: number
}

/**
 * Stream-verify a SQLite IndexedDB store file in O(1) RAM:
 * `PRAGMA integrity_check` + metadata consistency + streaming value decode +
 * SHA-256 verification of every referenced `<binaryRoot>/binary/<sha256>`.
 */
function openReadOnlySqlite(filePath: string): DatabaseSync {
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(filePath, { readOnly: true })
    // Probe one lightweight pragma so Bun's lazy WAL-shm error (errcode 14) surfaces here.
    db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get()
    return db
  } catch (error) {
    db?.close()
    const code = (error as { errcode?: number }).errcode
    if (code === 14 && !fs.existsSync(`${filePath}-wal`)) {
      return new DatabaseSync(`file:${encodeURI(filePath)}?immutable=1`, { readOnly: true })
    }
    throw error
  }
}

export function verifySqliteIdbFile(filePath: string, binaryRoot?: string): SqliteIdbVerifyResult {
  const db = openReadOnlySqlite(filePath)
  try {
    const checks = db.prepare("PRAGMA integrity_check;").all() as Array<Record<string, unknown>>
    const verdicts = checks.map((row) => String(Object.values(row)[0] ?? "")).filter(Boolean)
    if (verdicts.length !== 1 || verdicts[0] !== "ok") {
      throw new Error(`sqlite integrity_check reported: ${verdicts.join("; ") || "no result"}`)
    }
    for (const tbl of [
      "idb_meta",
      "idb_databases",
      "idb_object_stores",
      "idb_indexes",
      "idb_records",
      "idb_index_entries",
      "idb_unique_index_entries",
    ]) {
      const exists = db
        .prepare("SELECT type FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(tbl) as { type?: string } | undefined
      if (exists?.type !== "table") {
        throw new Error(`sqlite-idb store is missing required table ${tbl}`)
      }
    }
    const seqRow = db.prepare("SELECT value FROM idb_meta WHERE key = 'sequence'").get() as
      { value?: string } | undefined
    const sequence = Number(seqRow?.value)
    if (!Number.isSafeInteger(sequence) || sequence < 0 || String(sequence) !== seqRow?.value) {
      throw new Error("sqlite-idb store has an invalid commit sequence")
    }

    const dbRows = db
      .prepare(
        "SELECT d.name, d.version, COUNT(s.id) AS store_count " +
          "FROM idb_databases d LEFT JOIN idb_object_stores s ON s.database_id = d.id " +
          "GROUP BY d.id ORDER BY d.name"
      )
      .all() as Array<{ name: string; version: number; store_count: number }>

    let recordCount = 0
    const verifiedBinaries = new Set<string>()
    for (const row of db
      .prepare("SELECT key, value, value_codec FROM idb_records")
      .iterate() as Iterable<{ key: Uint8Array; value: Uint8Array; value_codec: number }>) {
      recordCount += 1
      decodeIdbKey(row.key)
      if (row.value_codec === VALUE_CODEC_ENVELOPE && binaryRoot) {
        const rowRefs = collectBinaryRefsFromValue(row.value, row.value_codec, new Set())
        for (const ref of rowRefs) verifiedBinaries.add(ref)
      }
      // Decode value (and verify referenced binaries via readBinarySync when binaryRoot is set)
      decodeStoredValue(row.value, row.value_codec, binaryRoot)
    }

    if (binaryRoot) {
      // Double-check every unique binary ref explicitly if decode didn't touch it
      for (const ref of verifiedBinaries) {
        const file = path.join(binaryDir(binaryRoot), ref)
        if (!fs.existsSync(file)) {
          throw new Error(`durability binary ${ref} is missing`)
        }
        const size = fs.statSync(file).size
        verifyBinarySync(binaryRoot, ref, size)
      }
    }

    return {
      sequence,
      databases: dbRows.map((r) => ({
        name: String(r.name),
        version: Number(r.version),
        storeCount: Number(r.store_count),
      })),
      recordCount,
      binaryRefCount: verifiedBinaries.size,
    }
  } finally {
    db.close()
  }
}

/** Offline `VACUUM` with exclusive `.sqlite-writer.sqlite` lease fencing. */
export function compactSqliteIdbFile(
  filePath: string,
  binaryRoot?: string
): { bytesBefore: number; bytesAfter: number } {
  if (!fs.existsSync(filePath)) {
    throw new Error("no SQLite store exists to compact")
  }
  const release = binaryRoot ? acquireWriterLease(binaryRoot, "sqlite") : () => {}
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(filePath)
    const checks = db.prepare("PRAGMA integrity_check;").all() as Array<Record<string, unknown>>
    const verdicts = checks.map((row) => String(Object.values(row)[0] ?? "")).filter(Boolean)
    if (verdicts.length !== 1 || verdicts[0] !== "ok") {
      throw new Error(`sqlite integrity_check reported: ${verdicts.join("; ") || "no result"}`)
    }
    const pre = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number }
    if (pre.busy !== 0) {
      throw new WriterBusyError("SQLite WAL checkpoint busy; close readers before compaction")
    }
    const bytesBefore = fs.statSync(filePath).size
    db.exec("VACUUM")
    const post = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number }
    if (post.busy !== 0) {
      throw new WriterBusyError("SQLite WAL checkpoint busy after VACUUM")
    }
    return { bytesBefore, bytesAfter: fs.statSync(filePath).size }
  } finally {
    try {
      db?.close()
    } finally {
      release()
    }
  }
}

export { cmpKeys, valueToKey }
