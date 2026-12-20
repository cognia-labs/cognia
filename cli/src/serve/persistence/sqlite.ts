/**
 * `sqlite-v5` — Node's built-in SQLite as the headless durability store.
 *
 * Deliberately **generic**: three tables holding database/table/key/value rows
 * (`durability_rows_codec1`) plus commit sequence and schema metadata. Mirroring the Dexie schema into
 * SQL would create a second hand-maintained Cognia schema that drifts on every
 * Dexie version bump — the exact failure ADR-0059 rejects.
 *
 * Durability posture: WAL + `synchronous=FULL` so a returned `COMMIT` survives
 * process *and* OS loss, `foreign_keys=ON` so a row can never outlive its
 * schema row, and `integrity_check` on open so corruption surfaces as a typed
 * fault instead of as missing rows. The database directory is `0700` and every
 * SQLite file in it is `0600`.
 */
import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

import {
  BINARY_PRUNE_GRACE_MS,
  binaryDir,
  collectBinaryReferences,
  pruneBinaries,
} from "./binary-store"
import { acquireWriterLease } from "./writer-lock"
import { canonicalJson } from "./canonical"
import { VALUE_CODEC } from "./value-codec"
import {
  DurabilityFault,
  type CompactionResult,
  type DurabilityCommit,
  type DurabilityMutation,
  type DurabilitySchema,
  type DurabilityState,
  type HeadlessDurabilityBackend,
} from "./types"

export function sqliteDir(root: string): string {
  return path.join(root, "sqlite")
}

export function sqliteFile(root: string): string {
  return path.join(sqliteDir(root), "store.sqlite")
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS durability_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS durability_schema (
  database TEXT PRIMARY KEY,
  version  INTEGER NOT NULL,
  tables   TEXT NOT NULL
) STRICT;

`

/**
 * Row values live in `durability_rows_codec1`, each marked with the value codec
 * it was written in. Only this build writes the table, so the marker cannot
 * disagree with the bytes.
 */
export const SQLITE_ROWS_TABLE = "durability_rows_codec1"

/** Pre-codec-1 rows table; if present with legacy rows, opening or verifying must fail closed. */
const LEGACY_SQLITE_ROWS_TABLE = "durability_rows"

const ROWS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS ${SQLITE_ROWS_TABLE} (
  database    TEXT NOT NULL REFERENCES durability_schema(database) ON DELETE CASCADE,
  table_name  TEXT NOT NULL,
  row_key     TEXT NOT NULL,
  value       TEXT NOT NULL,
  value_codec INTEGER NOT NULL,
  PRIMARY KEY (database, table_name, row_key)
) STRICT, WITHOUT ROWID;
`

// The codec emits literal JSON field names via canonicalJson. Keep just the
// candidate primary keys in a partial index, maintained atomically by SQLite
// on every insert, replacement and delete. The decoder checks the envelope.
const BINARY_CANDIDATE = `instr(value, '"fileRef"') > 0`
const BINARY_INDEX_SQL = `
CREATE INDEX IF NOT EXISTS durability_binary_candidates
ON ${SQLITE_ROWS_TABLE} (database) WHERE ${BINARY_CANDIDATE};
`

/** The `node:sqlite` surface used here, narrowed so tests can substitute it. */
export interface SqliteDatabaseLike {
  exec(sql: string): void
  prepare(sql: string): {
    run(...params: unknown[]): unknown
    get(...params: unknown[]): unknown
    all(...params: unknown[]): unknown[]
    iterate(...params: unknown[]): Iterable<Record<string, unknown>>
  }
  close(): void
}

export interface SqliteBackendOptions {
  root: string
  /** Injected database factory (tests). */
  open?: (file: string) => SqliteDatabaseLike
}

function defaultOpen(file: string): SqliteDatabaseLike {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(file) as unknown as SqliteDatabaseLike
  try {
    db.exec("PRAGMA journal_mode = WAL;")
    db.exec("PRAGMA synchronous = FULL;")
    db.exec("PRAGMA foreign_keys = ON;")
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function restrictPermissions(file: string): void {
  if (process.platform === "win32") return
  for (const candidate of [file, `${file}-wal`, `${file}-shm`]) {
    try {
      if (fs.existsSync(candidate)) fs.chmodSync(candidate, 0o600)
    } catch {
      // Permission tightening is best-effort on exotic filesystems; the parent
      // directory is already 0700, which is the boundary that matters.
    }
  }
}

/** Run `PRAGMA integrity_check` and raise a typed fault on anything but `ok`. */
export function assertIntegrity(db: SqliteDatabaseLike): void {
  const rows = db.prepare("PRAGMA integrity_check;").all() as Array<Record<string, unknown>>
  const verdicts = rows.map((row) => String(Object.values(row)[0] ?? "")).filter(Boolean)
  if (verdicts.length !== 1 || verdicts[0] !== "ok") {
    throw new DurabilityFault(
      "sqlite-integrity-failure",
      `sqlite integrity_check reported: ${verdicts.join("; ") || "no result"}`
    )
  }
}

export interface SqliteMaintenanceResult {
  busy: boolean
  logFrames: number
  checkpointedFrames: number
  prunedBinaries: string[]
}

function tableExists(db: SqliteDatabaseLike, name: string): boolean {
  const row = db
    .prepare("SELECT type FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { type?: string } | undefined
  return row?.type === "table"
}

/**
 * Fail closed if an incompatible pre-codec-1 `durability_rows` table is
 * present with unmigrated rows or without the current codec-1 rows table.
 * Prevents silently opening or verifying a legacy Host database as empty.
 */
function assertNoLegacyRowsTable(db: SqliteDatabaseLike): void {
  if (!tableExists(db, LEGACY_SQLITE_ROWS_TABLE)) return
  const countRow = db.prepare(`SELECT COUNT(*) AS count FROM ${LEGACY_SQLITE_ROWS_TABLE}`).get() as
    { count?: number } | undefined
  const legacyCount = Number(countRow?.count ?? 0)
  const hasCurrentTable = tableExists(db, SQLITE_ROWS_TABLE)
  if (legacyCount > 0 || !hasCurrentTable) {
    throw new DurabilityFault(
      "sqlite-integrity-failure",
      `sqlite store has no readable rows table: incompatible pre-codec-1 table ${LEGACY_SQLITE_ROWS_TABLE} holds ${legacyCount} row(s); restore a compatible backup or reset the store before starting`
    )
  }
}

function assertStoreTables(db: SqliteDatabaseLike): void {
  if (!tableExists(db, SQLITE_ROWS_TABLE)) {
    throw new DurabilityFault("sqlite-integrity-failure", "sqlite store has no readable rows table")
  }
  for (const name of ["durability_meta", "durability_schema"]) {
    if (!tableExists(db, name)) {
      throw new DurabilityFault("sqlite-integrity-failure", `sqlite store is missing ${name}`)
    }
  }
}

function readSequence(db: SqliteDatabaseLike): number {
  const row = db.prepare("SELECT value FROM durability_meta WHERE key = 'sequence'").get() as
    { value: string } | undefined
  // An initialized but not yet seeded store has no metadata or schemas.
  if (!row && !db.prepare("SELECT 1 FROM durability_schema LIMIT 1").get()) return 0
  const sequence = Number(row?.value)
  if (!Number.isSafeInteger(sequence) || sequence < 0 || String(sequence) !== row?.value) {
    throw new DurabilityFault(
      "sqlite-integrity-failure",
      "sqlite store has an invalid commit sequence"
    )
  }
  return sequence
}

type SqliteBackend = Omit<HeadlessDurabilityBackend, "maintain"> & {
  maintain(): SqliteMaintenanceResult
  scan(): { state: DurabilityState; rows: IterableIterator<DurabilityMutation> }
}

export function openSqliteBackend(opts: SqliteBackendOptions): SqliteBackend {
  const file = sqliteFile(opts.root)
  // Each backend owns its sequence and compaction snapshot. Even another
  // writer in the same process could otherwise publish an older sequence.
  const release = opts.open ? () => {} : acquireWriterLease(opts.root, "sqlite")
  let opened: SqliteDatabaseLike | undefined
  try {
    opened = (opts.open ?? defaultOpen)(file)
    assertIntegrity(opened)
    assertNoLegacyRowsTable(opened)
    if (opened.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' LIMIT 1").get()) {
      assertStoreTables(opened)
    } else {
      opened.exec(`BEGIN IMMEDIATE; ${SCHEMA_SQL} ${ROWS_TABLE_SQL} COMMIT;`)
    }
    opened.exec(BINARY_INDEX_SQL)
    restrictPermissions(file)
    return prepareBackend(opts, opened, release)
  } catch (error) {
    try {
      opened?.close()
    } finally {
      release()
    }
    throw error
  }
}

function prepareBackend(
  opts: SqliteBackendOptions,
  db: SqliteDatabaseLike,
  release: () => void
): SqliteBackend {
  const file = sqliteFile(opts.root)
  const upsertSequence = db.prepare(
    "INSERT INTO durability_meta (key, value) VALUES ('sequence', ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  )
  const upsertSchema = db.prepare(
    "INSERT INTO durability_schema (database, version, tables) VALUES (?, ?, ?) " +
      "ON CONFLICT(database) DO UPDATE SET version = excluded.version, tables = excluded.tables"
  )
  const selectSchemaTables = db.prepare("SELECT tables FROM durability_schema WHERE database = ?")
  const updateSchemaTables = db.prepare(
    "UPDATE durability_schema SET tables = ? WHERE database = ?"
  )
  // Values arrive in codec-1 form (the store encodes them at the Dexie boundary).
  const upsertRow = db.prepare(
    `INSERT INTO ${SQLITE_ROWS_TABLE} (database, table_name, row_key, value, value_codec) ` +
      `VALUES (?, ?, ?, ?, ${VALUE_CODEC}) ` +
      "ON CONFLICT(database, table_name, row_key) DO UPDATE SET value = excluded.value, " +
      "value_codec = excluded.value_codec"
  )
  const deleteRow = db.prepare(
    `DELETE FROM ${SQLITE_ROWS_TABLE} WHERE database = ? AND table_name = ? AND row_key = ?`
  )

  let sequence = readSequence(db)
  let closed = false

  function writeSchemas(state: DurabilityState): void {
    for (const [database, entry] of Object.entries(state.dbs)) {
      upsertSchema.run(
        database,
        entry.schema.version,
        canonicalJson([...entry.schema.tables].sort())
      )
    }
  }

  async function load(): Promise<DurabilityState> {
    return materializeSqlite(db, sequence)
  }

  const knownSchemaTables = new Map<string, Set<string>>()

  /**
   * List every table a commit touches: a table added after the schema row was
   * written (a live upgrade, a plugin table) is listed from its first commit,
   * even one that only deletes, so a restart re-declares it.
   */
  function listTouchedTables(commit: DurabilityCommit): void {
    const touched = new Map<string, Set<string>>()
    for (const mutation of commit.mutations) {
      let tables = touched.get(mutation.database)
      if (!tables) touched.set(mutation.database, (tables = new Set()))
      tables.add(mutation.table)
    }
    for (const [database, tables] of touched) {
      let known = knownSchemaTables.get(database)
      if (!known) {
        const row = selectSchemaTables.get(database) as { tables?: string } | undefined
        if (!row) continue
        known = new Set(parseSchemaTables(database, row.tables))
        knownSchemaTables.set(database, known)
      }
      const missing: string[] = []
      for (const table of tables) {
        if (!known.has(table)) missing.push(table)
      }
      if (missing.length === 0) continue
      const next = [...known, ...missing].sort()
      updateSchemaTables.run(canonicalJson(next), database)
      for (const table of missing) known.add(table)
    }
  }

  function rollback(error: unknown): never {
    knownSchemaTables.clear()
    try {
      db.exec("ROLLBACK")
    } catch {
      /* SQLite may already have rolled back. */
    }
    throw error
  }

  function commitSync(commit: DurabilityCommit): void {
    if (closed) throw new DurabilityFault("sqlite-integrity-failure", "sqlite backend is closed")
    if (commit.sequence !== sequence + 1) {
      throw new DurabilityFault(
        "sequence-gap",
        `sqlite expected sequence ${sequence + 1} but was handed ${commit.sequence}`,
        sequence + 1
      )
    }
    db.exec("BEGIN IMMEDIATE")
    try {
      listTouchedTables(commit)
      for (const mutation of commit.mutations) {
        if (mutation.value === null) {
          deleteRow.run(mutation.database, mutation.table, mutation.key)
        } else {
          upsertRow.run(
            mutation.database,
            mutation.table,
            mutation.key,
            canonicalJson(mutation.value)
          )
        }
      }
      upsertSequence.run(String(commit.sequence))
      db.exec("COMMIT")
    } catch (error) {
      rollback(error)
    }
    sequence = commit.sequence
  }

  /**
   * Replace SQLite's whole content with `state`, inside one transaction.
   *
   * Used by `compact`: a verified rewrite that also re-pins the schema rows,
   * and seeds an empty store on first boot.
   */
  function replaceAll(state: DurabilityState): void {
    knownSchemaTables.clear()
    db.exec("BEGIN IMMEDIATE")
    try {
      db.exec(`DELETE FROM ${SQLITE_ROWS_TABLE}`)
      db.exec("DELETE FROM durability_schema")
      writeSchemas(state)
      for (const [database, entry] of Object.entries(state.dbs)) {
        for (const [table, rows] of Object.entries(entry.rows)) {
          for (const [key, value] of Object.entries(rows)) {
            upsertRow.run(database, table, key, canonicalJson(value))
          }
        }
      }
      upsertSequence.run(String(state.sequence))
      db.exec("COMMIT")
    } catch (error) {
      rollback(error)
    }
    sequence = state.sequence
  }

  const backend: SqliteBackend & {
    replaceAll(state: DurabilityState): void
  } = {
    id: "sqlite-v5",
    load,
    scan() {
      const state = readSchemas(db, sequence)
      return { state, rows: scanRows(db, state) }
    },
    commitSync,
    async commit(commit) {
      commitSync(commit)
    },
    lastSequence: () => sequence,
    replaceAll,
    async compact(state: DurabilityState): Promise<CompactionResult> {
      replaceAll(state)
      assertIntegrity(db)
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);")
      return { sequence }
    },
    maintain() {
      const result = checkpointWal(db)
      if (result.busy)
        console.warn("durability: SQLite WAL checkpoint busy; a reader retains WAL frames")
      const now = Date.now()
      const directory = binaryDir(opts.root)
      let releaseBinaries: () => void
      try {
        releaseBinaries = acquireWriterLease(opts.root, "binary", { shared: true })
      } catch (error) {
        if (error instanceof DurabilityFault && error.code === "writer-busy")
          return { ...result, prunedBinaries: [] }
        throw error
      }
      try {
        if (
          !fs.existsSync(directory) ||
          !fs.readdirSync(directory).some((name) => {
            const stat = fs.statSync(path.join(directory, name), { throwIfNoEntry: false })
            return stat && now - stat.mtimeMs >= BINARY_PRUNE_GRACE_MS
          })
        )
          return { ...result, prunedBinaries: [] }
        if (!fs.existsSync(file)) return { ...result, prunedBinaries: [] }
        const references = collectSqliteBinaryReferencesFromDb(db, new Set<string>())
        return { ...result, prunedBinaries: pruneBinaries(opts.root, references, now) }
      } finally {
        releaseBinaries()
      }
    },
    async close() {
      if (closed) return
      closed = true
      try {
        db.close()
        restrictPermissions(file)
      } finally {
        release()
      }
    },
  }
  return backend
}

/**
 * Side-file references every SQLite row holds, read straight from the file so
 * binary garbage collection keeps them. A store that does not exist references
 * nothing.
 */
function collectSqliteBinaryReferencesFromDb(
  db: SqliteDatabaseLike,
  into: Set<string>
): Set<string> {
  assertNoLegacyRowsTable(db)
  if (!tableExists(db, SQLITE_ROWS_TABLE)) return into
  for (const raw of db
    .prepare(`SELECT value FROM ${SQLITE_ROWS_TABLE} WHERE ${BINARY_CANDIDATE}`)
    .iterate()) {
    let value: unknown
    try {
      value = JSON.parse(String(raw.value))
    } catch {
      throw new DurabilityFault(
        "sqlite-integrity-failure",
        "SQLite binary reference row holds unreadable JSON"
      )
    }
    collectBinaryReferences(value, into)
  }
  return into
}

export function collectSqliteBinaryReferences(root: string, into: Set<string>): Set<string> {
  const file = sqliteFile(root)
  if (!fs.existsSync(file)) return into
  const db = new DatabaseSync(file, { readOnly: true }) as unknown as SqliteDatabaseLike
  try {
    return collectSqliteBinaryReferencesFromDb(db, into)
  } finally {
    db.close()
  }
}

function parseSchemaTables(database: string, value: unknown): string[] {
  const fault = () =>
    new DurabilityFault(
      "sqlite-integrity-failure",
      `sqlite schema row for ${database} has an unreadable table list`
    )
  let tables: unknown
  try {
    tables = JSON.parse(String(value))
  } catch {
    throw fault()
  }
  if (
    !Array.isArray(tables) ||
    !tables.every((t) => typeof t === "string") ||
    new Set(tables).size !== tables.length
  )
    throw fault()
  return tables
}

function readSchemas(db: SqliteDatabaseLike, sequence: number): DurabilityState {
  const state: DurabilityState = { sequence, dbs: {} }
  for (const raw of db
    .prepare("SELECT database, version, tables FROM durability_schema")
    .all() as Array<Record<string, unknown>>) {
    const database = String(raw.database)
    const tables = parseSchemaTables(database, raw.tables)
    const version = raw.version
    if (typeof version !== "number" || !Number.isSafeInteger(version) || version <= 0) {
      throw new DurabilityFault(
        "sqlite-integrity-failure",
        `sqlite schema row for ${database} has an invalid version`
      )
    }
    const schema: DurabilitySchema = { version, tables }
    const rows: Record<string, Record<string, unknown>> = {}
    for (const table of tables) rows[table] = {}
    state.dbs[database] = { schema, rows }
  }
  if (sequence > 0 && Object.keys(state.dbs).length === 0) {
    throw new DurabilityFault(
      "sqlite-integrity-failure",
      "sqlite committed store has missing schemas"
    )
  }
  return state
}

/** The WITHOUT ROWID primary key keeps each table's rows together without sorting. */
function* scanRows(
  db: SqliteDatabaseLike,
  state: DurabilityState
): IterableIterator<DurabilityMutation> {
  for (const raw of db
    .prepare(
      `SELECT database, table_name, row_key, value, value_codec FROM ${SQLITE_ROWS_TABLE}
              ORDER BY database, table_name, row_key`
    )
    .iterate()) {
    const entry = state.dbs[String(raw.database)]
    if (!entry) {
      throw new DurabilityFault(
        "sqlite-integrity-failure",
        `sqlite row references missing schema for ${String(raw.database)}`
      )
    }
    const tableName = String(raw.table_name)
    const key = String(raw.row_key)
    // Every commit lists the tables it touches (`listTouchedTables`), so a
    // row of a table its schema row does not list means a damaged store.
    if (!entry.schema.tables.includes(tableName)) {
      throw new DurabilityFault(
        "sqlite-integrity-failure",
        `sqlite holds rows for ${String(raw.database)}.${tableName}, which its schema row does not list`
      )
    }
    let value: unknown
    try {
      value = JSON.parse(String(raw.value))
    } catch {
      throw new DurabilityFault(
        "sqlite-integrity-failure",
        `sqlite row ${String(raw.database)}.${tableName} holds unreadable JSON`
      )
    }
    const codec = Number(raw.value_codec)
    if (codec !== VALUE_CODEC) {
      throw new DurabilityFault(
        "sqlite-integrity-failure",
        `sqlite row ${String(raw.database)}.${tableName} uses unsupported value codec ${codec}`
      )
    }
    yield { database: String(raw.database), table: tableName, key, value }
  }
}

function materializeSqlite(db: SqliteDatabaseLike, sequence: number): DurabilityState {
  const state = readSchemas(db, sequence)
  for (const row of scanRows(db, state)) {
    state.dbs[row.database].rows[row.table][row.key] = row.value
  }
  return state
}

/** Read the SQLite store without chmod or a write-capable handle. */
export function readSqliteState(root: string): DurabilityState {
  const db = new DatabaseSync(sqliteFile(root), { readOnly: true }) as unknown as SqliteDatabaseLike
  try {
    db.exec("BEGIN")
    assertIntegrity(db)
    assertNoLegacyRowsTable(db)
    assertStoreTables(db)
    return materializeSqlite(db, readSequence(db))
  } finally {
    db.close()
  }
}

function checkpointWal(db: SqliteDatabaseLike): Omit<SqliteMaintenanceResult, "prunedBinaries"> {
  const result = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as {
    busy: number
    log: number
    checkpointed: number
  }
  return { busy: result.busy !== 0, logFrames: result.log, checkpointedFrames: result.checkpointed }
}

/** Explicit offline VACUUM: routine maintenance only checkpoints and collects binaries. */
export function compactSqlite(root: string): { bytesBefore: number; bytesAfter: number } {
  const file = sqliteFile(root)
  if (!fs.existsSync(file))
    throw new DurabilityFault("sqlite-integrity-failure", "no SQLite store exists to compact")
  const release = acquireWriterLease(root, "sqlite")
  let db: SqliteDatabaseLike | undefined
  try {
    db = new DatabaseSync(file) as unknown as SqliteDatabaseLike
    assertIntegrity(db)
    assertNoLegacyRowsTable(db)
    if (checkpointWal(db).busy)
      throw new DurabilityFault(
        "writer-busy",
        "SQLite WAL checkpoint busy; close readers before compaction"
      )
    const bytesBefore = fs.statSync(file).size
    db.exec("VACUUM")
    if (checkpointWal(db).busy)
      throw new DurabilityFault("writer-busy", "SQLite WAL checkpoint busy after VACUUM")
    assertIntegrity(db)
    return { bytesBefore, bytesAfter: fs.statSync(file).size }
  } finally {
    try {
      db?.close()
    } finally {
      release()
    }
  }
}
