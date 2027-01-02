/**
 * CLI-local IndexedDB keystone. The standalone CLI has no browser, so to reuse
 * the desktop's `lib/db/*` Dexie layer (and the headless goal/workflow/team
 * runners that read it) we install `fake-indexeddb` as the process IndexedDB,
 * open the real `CogniaDB`, restore a JSON snapshot from `~/.cognia/db.json`, and
 * persist it back on mutation/exit.
 *
 * Lazy: only the DB-backed feature handlers call `ensureCliDb()` — plain
 * `chat`/`run` never pay the open/seed/restore cost. The serialise/restore logic
 * lives in the pure `./snapshot` module; this file is the (injectable)
 * orchestration.
 */
import os from "node:os"
import path from "node:path"
import fs from "node:fs"
import { createHash, randomUUID } from "node:crypto"
import { DatabaseSync } from "node:sqlite"

import { fusionDatabaseName } from "@/lib/router-fusion/gate/database-name"
import { getDb, recreateActiveDatabaseForSchemaUpgrade, whenSeeded } from "@/lib/db/schema"
import {
  holdBinaries,
  installSqliteIndexedDb,
  ReadOnlyError,
  verifySqliteIdbFile,
  type SqliteIDBFactory,
} from "@/lib/db/sqlite-indexeddb"
import { createLogger } from "@/packages/logging/src/core"
// Canonical home moved to lib/headless (ADR-0059) so the headless Node backend
// shares the exact shim; re-exported for the existing CLI import sites.
import { ensureNodeWindowShim, installFakeIndexedDb } from "@/lib/headless/node-indexeddb"
import {
  detectStoreFormat,
  readSqliteIdbMetadata,
} from "../serve/persistence/legacy-sqlite-v5-migration"
import { copyLiveSqliteFile, listAuxiliarySqliteFiles } from "../serve/persistence/sqlite"

import { resolveHome } from "../config/load"
import { installWriteFlush, type DexieLike } from "./write-flush"
import { VERSION } from "../version"
import {
  acquireStoreLock,
  readStoreLock,
  releaseStoreLock,
  startStoreLockHeartbeat,
  type StoreLock,
} from "./store-lock"
import {
  decodeSnapshotRowsAsync,
  SNAPSHOT_DERIVED_TABLES,
  selectSnapshotRestoreTables,
  snapshotRowsForTable,
  prepareRestoredSessionLists,
  encodeSnapshotRows,
  parseMultiSnapshot,
  restoreMultiSnapshot,
  serializeSnapshot,
  serializeSources,
  SnapshotVersionMismatchError,
  type DbLike,
  type SnapshotSource,
  type SnapshotBinaryStore,
} from "./snapshot"

export { installFakeIndexedDb }

const log = createLogger("cli.db")

export interface EnsureCliDbOptions {
  /** Config home (`~/.cognia`). */
  home?: string
  /** Snapshot file name within `home`. */
  fileName?: string
  /** Debounced-flush delay (ms). */
  debounceMs?: number
  // ── Injected seams (tests) ──────────────────────────────────────────────────
  installGlobals?: () => void | Promise<void>
  /**
   * Single-database seam. Kept for callers that only care about `CogniaDB`;
   * `getDatabases` wins when both are supplied.
   */
  getDatabase?: () => DbLike
  /**
   * Every database this host persists, in order — the FIRST entry is the
   * primary. Middleware that must attach before Dexie opens (see
   * `cli/src/serve/durability.ts`) belongs inside this callback.
   */
  getDatabases?: () => readonly SnapshotSource[] | Promise<readonly SnapshotSource[]>
  whenReady?: () => Promise<void>
  readSnapshot?: (path: string) => string | null
  writeSnapshot?: (path: string, data: string) => void
  /** Schedule a deferred flush; returns a cancel fn. Defaults to setTimeout. */
  schedule?: (fn: () => void | Promise<void>, ms: number) => () => void
  /** Re-declare dynamic schemas before a production table snapshot is restored. */
  prepareDynamicSchema?: (
    sources: readonly SnapshotSource[],
    snapshotVersions: Readonly<Record<string, number>>,
    snapshotTables?: Readonly<Record<string, readonly string[]>>
  ) => Promise<void>
}

export interface CliDbHandle {
  /** Resolves once globals are installed, the db is open + seeded, and any
   * snapshot has been restored. */
  ready: Promise<void>
  /**
   * Whether this process persists the store. `"writer"` holds the
   * `${file}.lock` store lock (or runs an injected-seam store, which has no
   * lock). `"read-only"` is a deliberate dormant mode (Working Rule 7): it
   * NEVER changes a file of the store, and `scheduleFlush`,
   * `scheduleTableFlush` and `flush` are no-ops. Surfaced once via `log.warn`;
   * pinned in `bootstrap.test.ts`. What a table write does depends on how the
   * process got there:
   * - It never owned the store: it works on a private copy that is deleted when
   *   it exits. Writes succeed there because a turn records its own run, so
   *   anything that promises durability must check `mode` first.
   * - It lost the lock: its tables are the owner's store, so every write
   *   transaction fails with `ReadOnlyError`, also through a table obtained
   *   earlier. Reads keep working.
   */
  readonly mode: "writer" | "read-only"
  /**
   * The store-lock holder when `mode` is `"read-only"` because another live
   * process owns the store; `null` for a writer (or when the holder's lock
   * record could not be parsed).
   */
  readonly heldBy: StoreLock | null
  /** Attach the account ledger before dispatch. Only a durable writer may reserve. */
  ensureFusionSnapshot?(): Promise<boolean>
  /** Schedule a debounced persist (call after a mutation). */
  scheduleFlush(): void
  /** Schedule a debounced persist for one mutated database table. */
  scheduleTableFlush(databaseName: string, tableName: string): void
  /** Persist dirty tables now (all tables for the injected single-file seam). */
  flush(): Promise<void>
  /** Final flush + detach. Safe to call more than once. */
  dispose(): Promise<void>
}

let cached: CliDbHandle | null = null
/** Where the default account database's write-flush middleware reports. */
let defaultDbWriteSink: ((databaseName: string, tableName: string) => void) | null = null

export class CliDbSnapshotError extends Error {
  readonly snapshotPath: string
  readonly preservedPath: string | null

  constructor(message: string, snapshotPath: string, preservedPath: string | null) {
    super(message)
    this.name = "CliDbSnapshotError"
    this.snapshotPath = snapshotPath
    this.preservedPath = preservedPath
  }
}

function defaultSchedule(fn: () => void | Promise<void>, ms: number): () => void {
  const handle = setTimeout(() => void fn(), ms)
  return () => clearTimeout(handle)
}

function replaceFile(source: string, destination: string): void {
  if (process.platform === "win32") {
    try {
      fs.rmSync(destination, { force: true })
    } catch {
      // A missing destination is fine; rename below remains the source of truth.
    }
  }
  fs.renameSync(source, destination)
}

function writeSyncedFile(file: string, data: string): void {
  const descriptor = fs.openSync(file, "w", 0o600)
  try {
    fs.writeFileSync(descriptor, data, "utf8")
    fs.fsyncSync(descriptor)
  } finally {
    fs.closeSync(descriptor)
  }
}

function syncExistingFile(file: string): void {
  const descriptor = fs.openSync(file, "r")
  try {
    fs.fsyncSync(descriptor)
  } finally {
    fs.closeSync(descriptor)
  }
}

function syncParentDirectory(file: string): void {
  if (process.platform === "win32") return
  const descriptor = fs.openSync(path.dirname(file), "r")
  try {
    fs.fsyncSync(descriptor)
  } finally {
    fs.closeSync(descriptor)
  }
}

export function writeSnapshotAtomically(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.tmp`
  const backup = `${file}.bak`
  const backupTemporary = `${backup}.tmp`

  writeSyncedFile(temporary, data)
  if (fs.existsSync(file)) {
    fs.copyFileSync(file, backupTemporary)
    fs.chmodSync(backupTemporary, 0o600)
    syncExistingFile(backupTemporary)
    replaceFile(backupTemporary, backup)
  }
  replaceFile(temporary, file)
  fs.chmodSync(file, 0o600)
  syncParentDirectory(file)
}

async function replaceFileAsync(source: string, destination: string): Promise<void> {
  if (process.platform === "win32") {
    await fs.promises.rm(destination, { force: true }).catch(() => {})
  }
  await fs.promises.rename(source, destination)
}

async function syncFileAsync(file: string): Promise<void> {
  const descriptor = await fs.promises.open(file, "r")
  try {
    await descriptor.sync()
  } finally {
    await descriptor.close()
  }
}

/** Same commit order as the synchronous seam, without blocking the serving loop on disk I/O. */
async function writeSnapshotAtomicallyAsync(file: string, data: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.tmp`
  const backup = `${file}.bak`
  const backupTemporary = `${backup}.tmp`
  const descriptor = await fs.promises.open(temporary, "w", 0o600)
  try {
    await descriptor.writeFile(data, "utf8")
    await descriptor.sync()
  } finally {
    await descriptor.close()
  }
  let fileExists = false
  try {
    await fs.promises.access(file)
    fileExists = true
  } catch {
    fileExists = false
  }
  if (fileExists) {
    await fs.promises.copyFile(file, backupTemporary)
    await fs.promises.chmod(backupTemporary, 0o600)
    await syncFileAsync(backupTemporary)
    await replaceFileAsync(backupTemporary, backup)
  }
  await replaceFileAsync(temporary, file)
  await fs.promises.chmod(file, 0o600)
  if (process.platform !== "win32") await syncFileAsync(path.dirname(file))
}

function nextPreservedPath(file: string, label: "corrupt" | "incompatible"): string {
  let generation = 1
  let candidate = `${file}.${label}-${generation}`
  while (fs.existsSync(candidate)) {
    generation++
    candidate = `${file}.${label}-${generation}`
  }
  return candidate
}

function formatStoreLockOwner(heldBy: StoreLock | null): string {
  if (!heldBy) return "another cognia process"
  return `cognia ${heldBy.cliVersion} (pid ${heldBy.pid} on ${heldBy.host}, started ${heldBy.startedAt})`
}

function preserveUnsafeSnapshot(
  file: string,
  label: "corrupt" | "incompatible",
  problem: string,
  readOnlyOwner?: StoreLock | null
): CliDbSnapshotError {
  if (readOnlyOwner !== undefined) {
    // Read-only follower: the file belongs to the lock holder. Refuse without
    // touching it — a follower never renames or quarantines.
    return new CliDbSnapshotError(
      `Database snapshot is ${problem}. The store at ${file} belongs to ${formatStoreLockOwner(readOnlyOwner)}; this process runs read-only, so the snapshot was left untouched.`,
      file,
      null
    )
  }
  const preservedPath = nextPreservedPath(file, label)
  try {
    fs.renameSync(file, preservedPath)
    return new CliDbSnapshotError(
      `Database snapshot is ${problem}. It was preserved at ${preservedPath}; no data was overwritten.`,
      file,
      preservedPath
    )
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return new CliDbSnapshotError(
      `Database snapshot is ${problem}. No data was overwritten, but the snapshot could not be moved aside: ${detail}`,
      file,
      null
    )
  }
}

/** Preserved quarantine generations for `file`, newest first (mtime, then numeric suffix). */
function preservedSnapshotGenerations(file: string): string[] {
  if (fs.existsSync(file) || !fs.existsSync(path.dirname(file))) return []
  const name = path.basename(file)
  const directory = path.dirname(file)
  return fs
    .readdirSync(directory)
    .filter((entry) =>
      ["corrupt", "incompatible"].some((label) => {
        const prefix = `${name}.${label}-`
        return entry.startsWith(prefix) && /^[1-9]\d*$/.test(entry.slice(prefix.length))
      })
    )
    .map((entry) => {
      const full = path.join(directory, entry)
      return { entry, full, mtimeMs: fs.statSync(full).mtimeMs }
    })
    .sort(
      (a, b) =>
        b.mtimeMs - a.mtimeMs || b.entry.localeCompare(a.entry, undefined, { numeric: true })
    )
    .map((item) => item.full)
}

function assertNoPendingSnapshotRecovery(file: string): void {
  const preservedPath = preservedSnapshotGenerations(file)[0]
  if (!preservedPath) return
  throw new CliDbSnapshotError(
    `Database snapshot requires recovery. A snapshot was preserved at ${preservedPath}; restore a compatible snapshot at ${file} before restarting. No data was overwritten.`,
    file,
    preservedPath
  )
}

interface TableStoreWriter {
  pid: number
  host: string
  cliVersion: string
  writtenAt: number
}

/**
 * Table-store manifest format. 4 holds value-codec-1 rows (`encodeSnapshotRows`);
 * any other format is refused.
 */
const TABLE_STORE_FORMAT = 4 as const

interface TableStoreManifest {
  snapshotFormat: typeof TABLE_STORE_FORMAT
  dbs: Record<string, { version: number; tables: string[] }>
  /** Diagnostics about the process that last flushed. Never load-bearing. */
  writer?: TableStoreWriter
}

/**
 * The format number of a manifest a newer build wrote, or `null`. Lets a
 * refusal say "newer version" instead of "corrupt" for a store this build
 * simply cannot read yet.
 */
function newerTableStoreFormat(text: string): number | null {
  try {
    const format = (JSON.parse(text) as { snapshotFormat?: unknown } | null)?.snapshotFormat
    return Number.isInteger(format) && (format as number) > TABLE_STORE_FORMAT
      ? (format as number)
      : null
  } catch {
    return null
  }
}

function newerTableStoreProblem(format: number): string {
  return `incompatible: table manifest format ${format} was written by a newer version of Cognia (this version reads up to ${TABLE_STORE_FORMAT})`
}

/** Human-readable writer provenance for error messages; empty when absent. */
function describeWriter(writer: TableStoreWriter | undefined): string {
  if (!writer) return ""
  return `; written by cognia ${writer.cliVersion} pid ${writer.pid} on ${writer.host} at ${new Date(writer.writtenAt).toISOString()}`
}

function tableKey(databaseName: string, tableName: string): string {
  return `${databaseName}\0${tableName}`
}

function splitTableKey(key: string): [databaseName: string, tableName: string] {
  const separator = key.indexOf("\0")
  return [key.slice(0, separator), key.slice(separator + 1)]
}

function tableFileName(databaseName: string, tableName: string): string {
  return `${encodeURIComponent(databaseName)}--${encodeURIComponent(tableName)}.json`
}

/** Binary originals do not belong in a JSON string: a supported 500 MiB source
 * exceeds V8's string limit after base64. Sidecars commit before their row refs. */
function tableBinaryStore(tableDirectory: string): SnapshotBinaryStore {
  const directory = path.join(tableDirectory, "binary")
  const readBlob = async (
    reference: string,
    byteLength: number,
    mediaType: string
  ): Promise<Blob> => {
    if (!/^[a-f0-9]{64}$/.test(reference)) throw new Error("invalid binary source reference")
    const blob = await fs.openAsBlob(path.join(directory, reference), { type: mediaType })
    if (blob.size !== byteLength) throw new Error("snapshot binary length mismatch")
    const hash = createHash("sha256")
    for (let offset = 0; offset < blob.size; offset += 1024 * 1024) {
      hash.update(new Uint8Array(await blob.slice(offset, offset + 1024 * 1024).arrayBuffer()))
    }
    if (hash.digest("hex") !== reference) throw new Error("snapshot binary content mismatch")
    // Node's direct file-backed Blob rejects structuredClone, which IndexedDB
    // requires. A native composite Blob shares the backing data lazily while
    // remaining cloneable; do not turn the source into an ArrayBuffer here.
    return new Blob([blob], { type: mediaType })
  }
  return {
    readBlob,
    write: async (value) => {
      await fs.promises.mkdir(directory, { recursive: true })
      const temporary = path.join(directory, `.tmp-${randomUUID()}`)
      const descriptor = await fs.promises.open(temporary, "wx", 0o600)
      const hash = createHash("sha256")
      const size = value instanceof Blob ? value.size : value.byteLength
      try {
        try {
          for (let offset = 0; offset < size; offset += 1024 * 1024) {
            const bytes =
              value instanceof Blob
                ? new Uint8Array(await value.slice(offset, offset + 1024 * 1024).arrayBuffer())
                : value instanceof Uint8Array
                  ? value.subarray(offset, offset + 1024 * 1024)
                  : new Uint8Array(value, offset, Math.min(1024 * 1024, size - offset))
            hash.update(bytes)
            await descriptor.writeFile(bytes)
          }
          await descriptor.sync()
        } finally {
          await descriptor.close()
        }
        const reference = hash.digest("hex")
        const destination = path.join(directory, reference)
        if (fs.existsSync(destination)) {
          // A restored Blob is backed by this immutable file. Replacing it,
          // even with identical bytes, invalidates Node's lazy Blob handles.
          await readBlob(reference, size, "")
        } else {
          await replaceFileAsync(temporary, destination)
        }
        if (process.platform !== "win32") await syncFileAsync(directory)
        return reference
      } finally {
        await fs.promises.rm(temporary, { force: true }).catch(() => {})
      }
    },
    read: (reference, byteLength) => {
      if (!/^[a-f0-9]{64}$/.test(reference)) throw new Error("invalid binary source reference")
      const file = path.join(directory, reference)
      if (fs.statSync(file).size !== byteLength) throw new Error("snapshot binary length mismatch")
      const bytes = fs.readFileSync(file)
      if (createHash("sha256").update(bytes).digest("hex") !== reference)
        throw new Error("snapshot binary content mismatch")
      return bytes
    },
  }
}

/** Keep both current and recovery-table generations; a failed flush cannot
 * collect source bytes that its last durable table or backup still references. */
async function collectTableBinaryOrphans(tableDirectory: string): Promise<void> {
  const directory = path.join(tableDirectory, "binary")
  let binaryFiles: string[]
  try {
    binaryFiles = (await fs.promises.readdir(directory)).filter((file) =>
      /^[a-f0-9]{64}$/.test(file)
    )
  } catch {
    return
  }
  // Fast exit: when no binary sidecar files exist, avoid reading and parsing
  // every table `.json` and `.json.bak` file in the database on every flush.
  if (binaryFiles.length === 0) return
  const references = new Set<string>()
  const visit = (value: unknown): void => {
    if (!value || typeof value !== "object") return
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    const object = value as Record<string, unknown>
    const envelope = object.$cogniaSnapshotValue as { fileRef?: unknown } | undefined
    if (envelope && typeof envelope.fileRef === "string") references.add(envelope.fileRef)
    for (const item of Object.values(object)) visit(item)
  }
  try {
    for (const file of await fs.promises.readdir(tableDirectory)) {
      if (file.endsWith(".json") || file.endsWith(".json.bak")) {
        const raw = await fs.promises.readFile(path.join(tableDirectory, file), "utf8")
        // Fast skip: only parse table files that actually contain a snapshot binary ref.
        if (!raw.includes('"$cogniaSnapshotValue"') || !raw.includes('"fileRef"')) continue
        visit(JSON.parse(raw))
      }
    }
  } catch {
    return
  }
  for (const file of binaryFiles) {
    if (!references.has(file)) await fs.promises.rm(path.join(directory, file), { force: true })
  }
}

function includedTableNames(source: SnapshotSource): string[] {
  const excluded = new Set([...SNAPSHOT_DERIVED_TABLES, ...(source.excludeTables ?? [])])
  return source.db.tables.filter((table) => !excluded.has(table.name)).map((table) => table.name)
}

function markAllTablesDirty(sources: readonly SnapshotSource[], dirtyTables: Set<string>): void {
  for (const source of sources) {
    for (const tableName of includedTableNames(source)) {
      dirtyTables.add(tableKey(source.name, tableName))
    }
  }
}

function parseTableStoreManifest(text: string): TableStoreManifest | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const root = parsed as Record<string, unknown>
  if (root.snapshotFormat !== TABLE_STORE_FORMAT || !root.dbs || typeof root.dbs !== "object")
    return null
  const dbs: TableStoreManifest["dbs"] = {}
  for (const [databaseName, raw] of Object.entries(root.dbs as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
    const entry = raw as Record<string, unknown>
    if (
      typeof entry.version !== "number" ||
      !Number.isFinite(entry.version) ||
      !Array.isArray(entry.tables) ||
      entry.tables.some((table) => typeof table !== "string")
    ) {
      return null
    }
    dbs[databaseName] = {
      version: entry.version,
      tables: [...(entry.tables as string[])],
    }
  }
  // `writer` is diagnostics, not data: a malformed record is dropped, never a
  // reason to refuse the store.
  let writer: TableStoreWriter | undefined
  if (root.writer && typeof root.writer === "object" && !Array.isArray(root.writer)) {
    const candidate = root.writer as Record<string, unknown>
    if (
      typeof candidate.pid === "number" &&
      typeof candidate.host === "string" &&
      typeof candidate.cliVersion === "string" &&
      typeof candidate.writtenAt === "number"
    ) {
      writer = {
        pid: candidate.pid,
        host: candidate.host,
        cliVersion: candidate.cliVersion,
        writtenAt: candidate.writtenAt,
      }
    }
  }
  return {
    snapshotFormat: TABLE_STORE_FORMAT,
    dbs,
    writer,
  }
}

interface TableStoreRestore {
  /** Tables whose snapshot rows were overlaid onto the live database. */
  restored: Set<string>
  /**
   * Every included table of a source whose snapshot sat at a LOWER schema
   * version — an ordinary forward move. The next flush must rewrite these
   * table files and the manifest at the live version so the on-disk store
   * converges instead of being re-adopted on every boot.
   */
  forwardMoved: Set<string>
}

async function restoreTableStore(
  sources: readonly SnapshotSource[],
  manifestFile: string,
  tableDirectory: string,
  preserve: (label: "corrupt" | "incompatible", problem: string) => CliDbSnapshotError = (
    label,
    problem
  ) => preserveUnsafeSnapshot(manifestFile, label, problem)
): Promise<TableStoreRestore> {
  const rawManifest = fs.readFileSync(manifestFile, "utf8")
  const manifest = parseTableStoreManifest(rawManifest)
  if (!manifest) {
    const newer = newerTableStoreFormat(rawManifest)
    if (newer !== null) throw preserve("incompatible", newerTableStoreProblem(newer))
    throw preserve("corrupt", "corrupt (invalid table manifest)")
  }
  const restored = new Set<string>()
  const forwardMoved = new Set<string>()
  for (const source of sources) {
    const entry = manifest.dbs[source.name]
    if (!entry) continue
    // Same rule as `lib/db/storage-layout.ts`: a LOWER snapshot version is an
    // ordinary forward move — restored rows go back through the table
    // middleware, so stamping happens. Only a snapshot written by a NEWER
    // build is unsafe to open.
    if (entry.version > source.db.verno) {
      throw preserve(
        "incompatible",
        `incompatible: snapshot schema version ${entry.version} is newer than database schema version ${source.db.verno} for database ${source.name}; it was written by a newer build${describeWriter(manifest.writer)}`
      )
    }
    const tablesByName = new Map(source.db.tables.map((table) => [table.name, table]))
    for (const tableName of selectSnapshotRestoreTables(
      entry.tables,
      new Set(tablesByName.keys())
    )) {
      const table = tablesByName.get(tableName)!
      const tableFile = path.join(tableDirectory, tableFileName(source.name, tableName))
      let rows: unknown
      try {
        const raw: unknown = JSON.parse(fs.readFileSync(tableFile, "utf8"))
        rows = await decodeSnapshotRowsAsync(raw, tableBinaryStore(tableDirectory))
      } catch {
        throw preserve(
          "corrupt",
          `corrupt (missing or invalid table file for ${source.name}.${tableName})`
        )
      }
      if (!Array.isArray(rows)) {
        throw preserve(
          "corrupt",
          `corrupt (table file for ${source.name}.${tableName} is not an array)`
        )
      }
      const authoritativeRows = snapshotRowsForTable(tableName, rows)
      await table.clear()
      if (authoritativeRows.length > 0) await table.bulkPut(authoritativeRows)
      restored.add(tableKey(source.name, tableName))
    }
    if (entry.version < source.db.verno) {
      for (const tableName of includedTableNames(source)) {
        forwardMoved.add(tableKey(source.name, tableName))
      }
    }
  }
  return { restored, forwardMoved }
}

async function flushDirtyTables(
  sources: readonly SnapshotSource[],
  dirtyKeys: readonly string[],
  tableDirectory: string,
  manifestFile: string
): Promise<void> {
  const sourceByName = new Map(sources.map((source) => [source.name, source]))
  // The content-addressed binary store can return file-backed Blobs. Serialize
  // encoding so equal blobs in different tables cannot replace an inode while
  // a sibling is reading it; only independent JSON commits run in parallel.
  let encoding: Promise<unknown> = Promise.resolve()
  const writeTable = async (key: string): Promise<void> => {
    const [databaseName, tableName] = splitTableKey(key)
    const source = sourceByName.get(databaseName)
    const table = source?.db.tables.find((candidate) => candidate.name === tableName)
    if (
      !source ||
      !table ||
      source.excludeTables?.includes(tableName) ||
      SNAPSHOT_DERIVED_TABLES.includes(tableName)
    )
      return
    const rows = snapshotRowsForTable(tableName, await table.toArray())
    const encoded = encoding.then(() => encodeSnapshotRows(rows, tableBinaryStore(tableDirectory)))
    encoding = encoded.catch(() => undefined)
    const data = JSON.stringify(await encoded)
    await writeSnapshotAtomicallyAsync(
      path.join(tableDirectory, tableFileName(databaseName, tableName)),
      data
    )
  }
  // Independent files retain their own atomic replace + fsync protocol. Bound
  // outstanding disk work, and drain every sibling before surfacing a failure
  // so a retry or lock release cannot race an unfinished previous generation.
  for (let offset = 0; offset < dirtyKeys.length; offset += 4) {
    const results = await Promise.allSettled(dirtyKeys.slice(offset, offset + 4).map(writeTable))
    const failure = results.find((result) => result.status === "rejected")
    if (failure?.status === "rejected") throw failure.reason
  }

  const existingFiles = new Set(await fs.promises.readdir(tableDirectory))
  const dbs: TableStoreManifest["dbs"] = {}
  for (const source of sources) {
    dbs[source.name] = {
      version: source.db.verno,
      // Dynamic plugin schemas can be registered while a long flush is still
      // writing its original dirty-key snapshot. Only publish tables whose
      // files are already durable; a later table mutation/flush adds the new
      // table after its own file has been written.
      tables: includedTableNames(source).filter((tableName) =>
        existingFiles.has(tableFileName(source.name, tableName))
      ),
    }
  }
  await writeSnapshotAtomicallyAsync(
    manifestFile,
    JSON.stringify({
      snapshotFormat: TABLE_STORE_FORMAT,
      dbs,
      writer: {
        pid: process.pid,
        host: os.hostname(),
        cliVersion: VERSION,
        writtenAt: Date.now(),
      },
    } satisfies TableStoreManifest)
  )
  await collectTableBinaryOrphans(tableDirectory)
}

/**
 * Normalise the database seams into one source factory.
 *
 * Default: `CogniaDB`, whose Dexie name is per-account and so is read off the
 * instance rather than hardcoded. The scheduler used to contribute a second
 * source (`CogniaSchedulerDB`); schema v219 folded it into the account
 * database, so what survives is its table exclusion. The scheduler module is
 * imported lazily so `chat` and `run`, which never open a database, keep paying
 * nothing for it.
 */
function resolveSourcesFactory(opts: EnsureCliDbOptions): () => Promise<readonly SnapshotSource[]> {
  if (opts.getDatabases) return async () => opts.getDatabases!()
  if (opts.getDatabase) {
    return async () => {
      const db = opts.getDatabase!()
      return [{ name: db.name ?? "CogniaDB", db }]
    }
  }
  return async () => {
    const { SCHEDULER_SNAPSHOT_EXCLUDED_TABLES } = await import("@/lib/scheduler/scheduler-db")
    const dexie = getDb()
    // Every settled write schedules a flush of its table. Without this a row
    // reached disk only if the code path that wrote it remembered to call
    // `scheduleFlush` — a `/remember` or a workflow run started by a model
    // tool did not, and was lost when the process ended before the next
    // unrelated flush. Attached here because the dbcore stack is built at
    // open time: a `use()` after open is inert until a reopen. The callback
    // goes through `defaultDbWriteSink` so a handle re-created after
    // `dispose()` still hears writes from the stack the first open built.
    installWriteFlush(
      dexie as unknown as DexieLike,
      (tableName) => defaultDbWriteSink?.(dexie.name, tableName),
      { ignoreTables: SCHEDULER_SNAPSHOT_EXCLUDED_TABLES }
    )
    const primary = dexie as unknown as DbLike
    return [
      {
        name: primary.name ?? "CogniaDB",
        db: primary,
        excludeTables: SCHEDULER_SNAPSHOT_EXCLUDED_TABLES,
      },
    ]
  }
}

/**
 * Re-declare the built-in plugins' Dexie tables up to the version a snapshot
 * or checkpoint was persisted at, so it restores onto the same schema. Shared
 * by the snapshot store here and the ledger store (`serve/durability.ts`).
 */
const DISK_DEXIE_TABLE_NAME_RE = /^[a-z][a-zA-Z0-9_]{0,30}$/
const MAX_DISK_DEXIE_TABLES = 20
const DEXIE_KEY_PATH_RE = /^[a-zA-Z_$][a-zA-Z0-9_$]*(?:\.[a-zA-Z_$][a-zA-Z0-9_$]*)*$/

function isValidDexieIndexSpec(spec: string, isPrimary: boolean): boolean {
  const trimmed = spec.trim()
  if (!trimmed) return false
  let rest = trimmed
  let isAutoIncrement = false
  let isMultiEntry = false
  if (rest.startsWith("++")) {
    if (!isPrimary) return false
    isAutoIncrement = true
    rest = rest.slice(2).trim()
    if (!rest) return true // outbound auto-increment primary key `++`
  } else if (rest.startsWith("&")) {
    rest = rest.slice(1).trim()
  } else if (rest.startsWith("*")) {
    if (isPrimary) return false
    isMultiEntry = true
    rest = rest.slice(1).trim()
  }
  if (!rest) return false
  if (rest.startsWith("[")) {
    if (isAutoIncrement || isMultiEntry || !rest.endsWith("]")) return false
    const inner = rest.slice(1, -1)
    const parts = inner.split("+")
    if (parts.length < 2) return false
    return parts.every((part) => DEXIE_KEY_PATH_RE.test(part.trim()))
  }
  return DEXIE_KEY_PATH_RE.test(rest)
}

export function isValidDexieSchemaString(schema: string): boolean {
  if (typeof schema !== "string" || schema.trim().length === 0) return false
  const parts = schema.split(",")
  for (let i = 0; i < parts.length; i++) {
    if (!isValidDexieIndexSpec(parts[i]!, i === 0)) return false
  }
  return true
}

function parseDiskPluginDexieBlock(
  raw: unknown
): NonNullable<
  import("@cognia/plugin-contract/types/plugin/index").PluginManifest["dexie"]
> | null {
  if (!raw || typeof raw !== "object") return null
  const candidate = raw as { tables?: unknown; migrations?: unknown }
  if (!Array.isArray(candidate.tables) || candidate.tables.length === 0) return null
  if (candidate.tables.length > MAX_DISK_DEXIE_TABLES) return null
  const tables: Array<{ name: string; schema: string }> = []
  const seenNames = new Set<string>()
  for (const item of candidate.tables) {
    if (!item || typeof item !== "object") return null
    const table = item as { name?: unknown; schema?: unknown }
    if (
      typeof table.name !== "string" ||
      !DISK_DEXIE_TABLE_NAME_RE.test(table.name) ||
      seenNames.has(table.name)
    ) {
      return null
    }
    if (typeof table.schema !== "string" || !isValidDexieSchemaString(table.schema)) {
      return null
    }
    seenNames.add(table.name)
    tables.push({ name: table.name, schema: table.schema })
  }
  let migrations:
    | NonNullable<
        import("@cognia/plugin-contract/types/plugin/index").PluginManifest["dexie"]
      >["migrations"]
    | undefined
  if (candidate.migrations !== undefined) {
    if (!Array.isArray(candidate.migrations)) return null
    const validMigrations: NonNullable<
      import("@cognia/plugin-contract/types/plugin/index").PluginManifest["dexie"]
    >["migrations"] = []
    for (const mig of candidate.migrations) {
      if (!mig || typeof mig !== "object") return null
      const m = mig as { toVersion?: unknown; upgrade?: unknown }
      if (
        typeof m.toVersion !== "number" ||
        !Number.isSafeInteger(m.toVersion) ||
        m.toVersion < 1 ||
        typeof m.upgrade !== "string" ||
        m.upgrade.trim().length === 0
      ) {
        return null
      }
      validMigrations.push({ toVersion: m.toVersion, upgrade: m.upgrade })
    }
    migrations = validMigrations
  }
  return {
    tables,
    ...(migrations !== undefined ? { migrations } : {}),
  }
}

function collectDiskPluginDexieManifests(
  roots: readonly string[],
  directHomeRoots: ReadonlySet<string> = new Set()
): Map<
  string,
  NonNullable<import("@cognia/plugin-contract/types/plugin/index").PluginManifest["dexie"]>
> {
  const found = new Map<
    string,
    NonNullable<import("@cognia/plugin-contract/types/plugin/index").PluginManifest["dexie"]>
  >()
  const scannedDirs = new Set<string>()
  const scanPluginsDir = (pluginsDir: string) => {
    const resolvedDir = path.resolve(pluginsDir)
    if (scannedDirs.has(resolvedDir)) return
    scannedDirs.add(resolvedDir)
    let entryNames: string[]
    try {
      entryNames = fs.readdirSync(resolvedDir)
    } catch {
      return
    }
    for (const entryName of entryNames) {
      const pluginDir = path.join(resolvedDir, entryName)
      let rawText: string | null = null
      for (const filename of ["plugin.json", "manifest.json"] as const) {
        try {
          rawText = fs.readFileSync(path.join(pluginDir, filename), "utf8")
          break
        } catch {
          // Try next manifest filename or skip non-directory / unreadable entries.
        }
      }
      if (rawText === null) continue
      try {
        const raw = JSON.parse(rawText) as { id?: unknown; dexie?: unknown }
        if (typeof raw?.id !== "string") continue
        const id = raw.id.trim()
        if (!id || id.includes(":") || found.has(id)) continue
        const dexie = parseDiskPluginDexieBlock(raw.dexie)
        if (dexie) found.set(id, dexie)
      } catch {
        // Ignore malformed manifests during schema preflight.
      }
    }
  }
  for (const root of roots) {
    scanPluginsDir(path.join(root, ".cognia", "plugins"))
    const resolved = path.resolve(root)
    if (path.basename(resolved) === ".cognia" || directHomeRoots.has(resolved)) {
      scanPluginsDir(path.join(root, "plugins"))
    }
  }
  return found
}

export async function prepareBuiltinPluginSchema(
  sources: readonly SnapshotSource[],
  snapshotVersions: Readonly<Record<string, number>>,
  snapshotTables: Readonly<Record<string, readonly string[]>> = {},
  options: { home?: string; diskPluginRoots?: readonly string[] } = {}
): Promise<void> {
  const primary = sources[0]
  if (!primary) return
  const snapshotVersion = snapshotVersions[primary.name] ?? primary.db.verno
  // A newer code version can catch up with the number plugin tables lifted
  // the snapshot to (code 247 + one plugin = 248, then code itself ships 248).
  // The version alone then says "nothing to lift" while the plugin tables are
  // still undeclared, and their rows would be dropped on restore. So a table
  // the snapshot holds and this database does not declare also asks for it.
  const declared = new Set(primary.db.tables.map((table) => table.name))
  const physicalStoreNames = (() => {
    const maybeBackend = (
      primary.db as unknown as { backendDB?: () => IDBDatabase | null }
    ).backendDB?.()
    return maybeBackend ? Array.from(maybeBackend.objectStoreNames) : []
  })()
  const persistedTables =
    (snapshotTables[primary.name]?.length ?? 0) > 0
      ? snapshotTables[primary.name]!
      : physicalStoreNames
  const missingTables = persistedTables.some((name) => !declared.has(name))
  if (snapshotVersion <= primary.db.verno && !missingTables) return

  const [{ getBrowserBuiltinRegistry }, { restorePluginTables }, { pluginDiscoveryRoots }] =
    await Promise.all([
      import("@/lib/plugin/core/browser-builtin-registry"),
      import("@/lib/plugin/dexie/bridge"),
      import("../plugin/discover-plugins"),
    ])
  // A migration target initially contains only core stores. The source
  // manifest owns the table list until the data has been imported.
  const persistedPluginTableNames = persistedTables.filter((name) => name.includes(":"))
  const persistedPluginIds =
    persistedPluginTableNames.length > 0 || physicalStoreNames.length > 0
      ? new Set(persistedPluginTableNames.map((name) => name.slice(0, name.indexOf(":"))))
      : null

  const manifestDexie = new Map(
    getBrowserBuiltinRegistry()
      .map((entry) => [entry.manifest.id, entry.manifest.dexie] as const)
      .filter(
        (entry): entry is readonly [string, NonNullable<(typeof entry)[1]>] =>
          entry[1] !== undefined && (!persistedPluginIds || persistedPluginIds.has(entry[0]))
      )
  )

  const envHome = resolveHome(process.env, os.homedir())
  const directHomeRoots = new Set<string>([path.resolve(envHome)])
  if (process.env.COGNIA_HOME?.trim())
    directHomeRoots.add(path.resolve(process.env.COGNIA_HOME.trim()))
  if (process.env.COGNIA_DATA_DIR?.trim()) {
    directHomeRoots.add(path.resolve(process.env.COGNIA_DATA_DIR.trim()))
  }
  const extraHomeRoots: string[] = []
  if (options.home) {
    extraHomeRoots.push(options.home)
    directHomeRoots.add(path.resolve(options.home))
    if (path.basename(path.resolve(options.home)) === "serve") {
      const parent = path.dirname(path.resolve(options.home))
      extraHomeRoots.push(parent)
      directHomeRoots.add(parent)
    }
  }
  const diskRoots = options.diskPluginRoots
    ? [...options.diskPluginRoots]
    : [
        ...new Set([
          ...extraHomeRoots,
          ...pluginDiscoveryRoots(process.env, process.cwd(), envHome),
          os.homedir(),
        ]),
      ]
  if (options.diskPluginRoots) {
    for (const r of options.diskPluginRoots) directHomeRoots.add(path.resolve(r))
  }

  // When the snapshot/ledger supplies its persisted table list, restrict disk
  // plugin pre-declaration to plugins that actually own at least one table in
  // the snapshot so disabled, purged, or unrelated plugins in cwd/home never
  // leak into isolated stores or poison boot (F3.4-1 / F3.4-3).
  let disabledPlugins: Set<string> | undefined
  if (!persistedPluginIds) {
    try {
      const { readDisabledPlugins } = await import("../plugin/plugin-state")
      disabledPlugins = await readDisabledPlugins(options.home ?? envHome)
    } catch {
      disabledPlugins = undefined
    }
  }

  // A plugin whose package an interrupted update moved aside still owns tables here.
  const { recoverInterruptedInstalls } = await import("../plugin/install-swap")
  for (const root of diskRoots) await recoverInterruptedInstalls(root)
  for (const [id, dexie] of collectDiskPluginDexieManifests(diskRoots, directHomeRoots)) {
    // Built-in declarations keep precedence over disk duplicates of the same id.
    if (manifestDexie.has(id)) continue
    if (persistedPluginIds && !persistedPluginIds.has(id)) continue
    if (disabledPlugins?.has(id)) continue
    manifestDexie.set(id, dexie)
  }
  if (manifestDexie.size === 0) return
  // `minimumVersion` is what makes the restore land on the SAME number the
  // snapshot was written at. Runtime registration bumps once per table-owning
  // plugin, while this consolidated re-declaration bumps once in total, so
  // without the floor the database opens one or more versions below its own
  // snapshot and `restoreTableStore` rejects it as incompatible. On the
  // headless Node backend that rejection is silent data loss: the manifest is moved
  // aside and the supervisor reboots the brain on an empty database.
  await restorePluginTables(() => primary.db as unknown as import("dexie").default, manifestDexie, {
    registerMissing: true,
    minimumVersion: snapshotVersion,
  })
}

function cliSqliteRoot(home: string): string {
  return path.join(home, "sqlite-db")
}

function cliSqliteDir(home: string): string {
  return path.join(cliSqliteRoot(home), "sqlite")
}

function cliSqliteFile(home: string): string {
  return path.join(cliSqliteDir(home), "store.sqlite")
}

function create(opts: EnsureCliDbOptions): CliDbHandle {
  const home = opts.home ?? resolveHome(process.env, os.homedir())
  const file = path.join(home, opts.fileName ?? "db.json")
  const debounceMs = opts.debounceMs ?? 400
  const installGlobals = opts.installGlobals ?? (() => installFakeIndexedDb())
  const getDatabases = resolveSourcesFactory(opts)
  // The default account database reports its writes here. Writes made while
  // booting (seed, restore) are accounted for by the restore bookkeeping
  // below, so the sink only takes over once `ready` resolves.
  const usesDefaultDatabase = !opts.getDatabases && !opts.getDatabase
  const writeSink = (databaseName: string, tableName: string): void => {
    if (!disposed) scheduleTableFlush(databaseName, tableName)
  }
  const waitReady = opts.whenReady ?? whenSeeded
  const read = opts.readSnapshot ?? ((p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null))
  const write = opts.writeSnapshot ?? writeSnapshotAtomically
  const schedule = opts.schedule ?? defaultSchedule
  const prepareDynamicSchema =
    opts.prepareDynamicSchema ??
    ((sources, versions, tables) => prepareBuiltinPluginSchema(sources, versions, tables, { home }))
  // Production uses direct on-disk `node:sqlite` WAL storage when no legacy
  // custom DB / snapshot / global test seams are injected. Injected-seam tests
  // keep exercising the table-store and single-file snapshot helpers over
  // `:memory:` SQLite.
  const useTableStore = opts.readSnapshot === undefined && opts.writeSnapshot === undefined
  const useDirectDiskSqlite =
    useTableStore &&
    usesDefaultDatabase &&
    opts.installGlobals === undefined &&
    opts.fileName === undefined
  const tableDirectory = `${file}.tables`
  const manifestFile = path.join(tableDirectory, "manifest.json")
  const sqliteRoot = cliSqliteRoot(home)
  const sqliteDirectory = cliSqliteDir(home)
  const sqliteStorePath = cliSqliteFile(home)
  let diskFactory: SqliteIDBFactory | null = null
  let replicaDirectory: string | null = null
  let releaseReplicaBinaries: (() => void) | null = null

  // ── Single-writer store lock (production table store only) ────────────────
  // Injected-seam stores keep their historical lock-free behaviour. A process
  // that loses the race runs read-only: it restores the snapshot for reads but
  // never mutates a file, so two concurrently running builds cannot fight over
  // the manifest.
  let mode: "writer" | "read-only" = "writer"
  let heldBy: StoreLock | null = null
  let storeLock: StoreLock | null = null
  let stopLockHeartbeat: (() => void) | null = null
  let lockLost = false
  let readOnlyWarned = false

  function releaseStoreLockIfHeld(): void {
    stopLockHeartbeat?.()
    stopLockHeartbeat = null
    if (storeLock) {
      releaseStoreLock(storeLock, file)
      storeLock = null
    }
  }

  function loseStoreLock(): void {
    if (mode !== "writer") return
    mode = "read-only"
    lockLost = true
    heldBy = readStoreLock(file)
    // Never fight another writer: the rest of this handle's life is
    // read-only, and this is the single surfaced notice.
    log.error(
      `Lost the database store lock at ${file}; this process switches to read-only and will not persist further database changes.`
    )
  }

  /** Guards every write transaction of the on-disk store. */
  function assertStoreOwned(): void {
    if (storeLock && !lockLost) {
      // The heartbeat notices a takeover only seconds later. A missing record
      // stays its business: nobody else owns the store yet.
      const holder = readStoreLock(file)
      if (holder && holder.token !== storeLock.token) loseStoreLock()
    }
    if (lockLost) {
      throw new ReadOnlyError(
        `${formatStoreLockOwner(heldBy)} took over ${file}; this process can no longer save changes. Restart Cognia to continue.`
      )
    }
  }

  if (useTableStore) {
    const acquisition = acquireStoreLock(file)
    if (acquisition.ok) {
      storeLock = acquisition.lock
      stopLockHeartbeat = startStoreLockHeartbeat(storeLock, file, {}, loseStoreLock)
    } else {
      mode = "read-only"
      heldBy = acquisition.heldBy
    }
  }

  function warnReadOnly(): void {
    if (readOnlyWarned) return
    readOnlyWarned = true
    log.warn(
      `${formatStoreLockOwner(heldBy)} owns ${file}; this process runs read-only and will not persist database changes. Set COGNIA_HOME to use a separate store.`
    )
  }

  let sources: readonly SnapshotSource[] = []
  let fusionSnapshot: Promise<void> | undefined
  function attachFusionSnapshot() {
    return (fusionSnapshot ??= (async () => {
      const { getFusionDb } = await import("@/lib/router-fusion/db/fusion-db")
      const fusion = getFusionDb(sources[0].name)
      installWriteFlush(fusion as unknown as DexieLike, (table) =>
        defaultDbWriteSink?.(fusion.name, table)
      )
      await fusion.open()
      sources = [...sources, { name: fusion.name, db: fusion as unknown as DbLike }]
    })().catch((error: unknown) => {
      fusionSnapshot = undefined
      throw error
    }))
  }

  let cancelTimer: (() => void) | null = null
  let disposed = false
  let disposing: Promise<void> | null = null
  const dirtyTables = new Set<string>()
  let flushTail: Promise<void> = Promise.resolve()

  function preserve(fileToPreserve: string) {
    return (label: "corrupt" | "incompatible", problem: string) =>
      preserveUnsafeSnapshot(
        fileToPreserve,
        label,
        problem,
        mode === "read-only" ? heldBy : undefined
      )
  }

  async function openDiskStore(directory: string) {
    diskFactory = installSqliteIndexedDb({
      mode: "disk",
      sqliteDir: directory,
      binaryRoot: sqliteRoot,
      synchronous: "NORMAL",
      rebindable: true,
      force: true,
      ...(replicaDirectory ? { replica: true } : { assertWritable: assertStoreOwned }),
    })
    // An earlier caller may have opened the singleton on the memory factory.
    // A freshly published migration also needs a new instance and seed state.
    recreateActiveDatabaseForSchemaUpgrade()
    sources = await getDatabases()
    await waitReady()
    for (const source of sources) await source.db.open?.()
  }

  /** Open the store in `directory`; false when it held no database yet. */
  async function openPersistedDiskStore(directory: string): Promise<boolean> {
    const persisted = readSqliteIdbMetadata(path.join(directory, path.basename(sqliteStorePath)))
    await openDiskStore(directory)
    if (persisted) await prepareDynamicSchema(sources, persisted.versions, persisted.tables)
    return persisted !== null
  }

  function removeReplica(): void {
    process.removeListener("exit", removeReplica)
    releaseReplicaBinaries?.()
    releaseReplicaBinaries = null
    if (!replicaDirectory) return
    fs.rmSync(replicaDirectory, { recursive: true, force: true })
    replicaDirectory = null
  }

  /** Copy the owner's store files, the per-plugin and Router + Fusion ones included. */
  function createReplica(): string {
    // The copy holds the user's data: bind its removal before anything can fail.
    process.once("exit", removeReplica)
    replicaDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-cli-ro-"))
    const directory = path.join(replicaDirectory, "sqlite")
    fs.mkdirSync(directory)
    if (!fs.existsSync(sqliteDirectory)) return directory
    // The copies refer to the owner's side files, which it may delete with
    // their rows. No transaction spans two databases, so each is copied alone.
    releaseReplicaBinaries = holdBinaries(sqliteRoot)
    for (const source of [sqliteStorePath, ...listAuxiliarySqliteFiles(sqliteRoot)]) {
      if (fs.existsSync(source)) {
        copyLiveSqliteFile(source, path.join(directory, path.basename(source)))
      }
    }
    return directory
  }

  function closeDiskStore() {
    for (const source of sources) {
      try {
        ;(source.db as DbLike & { close?: () => void }).close?.()
      } catch {
        // The factory below also force-closes remaining connections.
      }
    }
    sources = []
    fusionSnapshot = undefined
    try {
      diskFactory?.closeAll()
    } finally {
      diskFactory = null
      removeReplica()
    }
    installSqliteIndexedDb({ mode: "memory", rebindable: true, force: true })
  }

  async function restoreIntoStaging(
    staging: string,
    prepareForManifest: (manifest: TableStoreManifest) => Promise<void>
  ) {
    try {
      await openDiskStore(staging)
      const manifest = parseTableStoreManifest(fs.readFileSync(manifestFile, "utf8"))
      if (manifest) {
        await prepareForManifest(manifest)
        const primary = sources[0]
        const declared = new Set(primary.db.tables.map((table) => table.name))
        const missing = manifest.dbs[primary.name]?.tables.find(
          (name) => name.includes(":") && !declared.has(name)
        )
        if (missing) {
          throw new CliDbSnapshotError(
            `Cannot migrate plugin table ${missing} without its schema. Restore the plugin before retrying.`,
            manifestFile,
            null
          )
        }
      }
      await restoreTableStore(sources, manifestFile, tableDirectory, preserve(manifestFile))
      await prepareRestoredSessionLists(sources)
    } finally {
      closeDiskStore()
    }
  }

  async function migrateTableStore(
    prepareForManifest: (manifest: TableStoreManifest) => Promise<void>
  ) {
    // Publish all databases in one rename. A crash or rejected restore
    // must never make an incomplete store.sqlite take precedence on retry.
    fs.mkdirSync(sqliteRoot, { recursive: true, mode: 0o700 })
    const staging = fs.mkdtempSync(path.join(sqliteRoot, "sqlite.migrating-"))
    try {
      await restoreIntoStaging(staging, prepareForManifest)
      const primaryFile = path.join(staging, "store.sqlite")
      verifySqliteIdbFile(primaryFile, sqliteRoot)
      for (const name of fs.readdirSync(staging)) {
        if (name.endsWith(".sqlite") && name !== "store.sqlite") {
          verifySqliteIdbFile(path.join(staging, name), sqliteRoot)
        }
      }
      syncParentDirectory(primaryFile)
      if (lockLost || !storeLock || readStoreLock(file)?.token !== storeLock.token) {
        throw new Error("Lost the CLI database store lock during migration")
      }
      // An empty directory may already have been created by a probe.
      // Never replace existing auxiliary data.
      if (fs.existsSync(sqliteDirectory)) fs.rmdirSync(sqliteDirectory)
      fs.renameSync(staging, sqliteDirectory)
      syncParentDirectory(sqliteDirectory)
    } finally {
      fs.rmSync(staging, { recursive: true, force: true })
    }
  }

  const ready = (async () => {
    if (useTableStore && mode === "read-only") {
      // A follower never mutates the store, so there is no adoption to try:
      // pending recovery still refuses the boot, exactly as it does for a
      // writer, but nothing is renamed or deleted here.
      assertNoPendingSnapshotRecovery(manifestFile)
    } else if (!useTableStore) {
      assertNoPendingSnapshotRecovery(file)
    }

    let dynamicSchemaPrepared = false
    const prepareForManifest = async (manifest: TableStoreManifest) => {
      if (dynamicSchemaPrepared) return
      // Preserve a prior ledger in every subsequent manifest, even on commands
      // that never proxy a request. Fresh stores attach it only on first use.
      if (usesDefaultDatabase && manifest.dbs[fusionDatabaseName(sources[0].name)])
        await attachFusionSnapshot()
      await prepareDynamicSchema(
        sources,
        Object.fromEntries(
          Object.entries(manifest.dbs).map(([name, entry]) => [name, entry.version])
        ),
        Object.fromEntries(
          Object.entries(manifest.dbs).map(([name, entry]) => [name, entry.tables])
        )
      )
      dynamicSchemaPrepared = true
    }

    if (useDirectDiskSqlite) {
      ensureNodeWindowShim()
      if (mode === "writer") {
        const existingFormat = detectStoreFormat(sqliteStorePath)
        if (existingFormat === "corrupt") {
          throw new CliDbSnapshotError(
            `CLI SQLite database at ${sqliteStorePath} is corrupt; restore a backup or reset before restarting.`,
            sqliteStorePath,
            null
          )
        }
        const isFirstDiskBoot = existingFormat === "absent"
        if (isFirstDiskBoot) assertNoPendingSnapshotRecovery(manifestFile)
        const hasLegacyTableStore = isFirstDiskBoot && fs.existsSync(manifestFile)
        if (hasLegacyTableStore) {
          await migrateTableStore(prepareForManifest)
        }

        if (await openPersistedDiskStore(sqliteDirectory)) {
          // Clear excluded append-only tables on restart
          for (const source of sources) {
            const excluded = new Set(source.excludeTables ?? [])
            for (const table of source.db.tables) {
              if (excluded.has(table.name)) await table.clear()
            }
          }
        }
        if (hasLegacyTableStore) {
          const archived = `${tableDirectory}.migrated-bak`
          if (!fs.existsSync(archived)) {
            try {
              fs.renameSync(tableDirectory, archived)
            } catch {
              // Non-fatal if archive rename fails; store.sqlite is now authoritative.
            }
          }
        }
        return
      }

      // Follower (`mode === "read-only"`): serve reads from an isolated disposable
      // copy of `store.sqlite` (never mutating the writer's directory or files).
      await openPersistedDiskStore(createReplica())
      return
    }

    await installGlobals()
    sources = await getDatabases()
    await waitReady()
    // `whenSeeded` only covers the primary database. Open the rest explicitly so
    // their `tables` are live before restore/serialize touch them, and so an
    // open failure surfaces here rather than inside the first debounced flush.
    for (const source of sources) await source.db.open?.()

    if (useTableStore && mode === "writer" && !fs.existsSync(manifestFile)) {
      // The canonical manifest is gone but a quarantine generation remains.
      // Before refusing forever, try to adopt the NEWEST generation — the
      // only one that can be coherent with the shared table files.
      const candidatePath = preservedSnapshotGenerations(manifestFile)[0]
      if (candidatePath) {
        const candidateText = fs.readFileSync(candidatePath, "utf8")
        const candidate = parseTableStoreManifest(candidateText)
        const writerSuffix = describeWriter(candidate?.writer)
        const refuse = (reason: string): never => {
          throw new CliDbSnapshotError(
            `Database snapshot requires recovery. The newest preserved snapshot at ${candidatePath} ${reason}${writerSuffix}. Restore a compatible snapshot at ${manifestFile} before restarting. No data was overwritten.`,
            manifestFile,
            candidatePath
          )
        }
        if (!candidate) {
          const newer = newerTableStoreFormat(candidateText)
          refuse(
            newer !== null
              ? `was written by a newer version of Cognia (table manifest format ${newer} > ${TABLE_STORE_FORMAT})`
              : "is not a valid table manifest"
          )
        } else {
          await prepareForManifest(candidate)
          const tablesBySource = new Map(
            sources.map(
              (source) =>
                [source.name, new Set(source.db.tables.map((table) => table.name))] as const
            )
          )
          for (const source of sources) {
            const entry = candidate.dbs[source.name]
            if (!entry) continue
            if (entry.version > source.db.verno) {
              refuse(
                `was written by a newer build (schema ${entry.version} > ${source.db.verno} for database ${source.name})`
              )
            }
            const schemaTables = tablesBySource.get(source.name) ?? new Set<string>()
            for (const tableName of entry.tables) {
              if (SNAPSHOT_DERIVED_TABLES.includes(tableName) || !schemaTables.has(tableName))
                continue
              const tableFile = path.join(tableDirectory, tableFileName(source.name, tableName))
              let readable = false
              try {
                readable = Array.isArray(JSON.parse(fs.readFileSync(tableFile, "utf8")))
              } catch {
                readable = false
              }
              if (!readable) {
                refuse(`is missing a readable table file for ${source.name}.${tableName}`)
              }
            }
          }
          writeSnapshotAtomically(manifestFile, candidateText)
          const primaryVersion = candidate.dbs[sources[0]?.name ?? ""]?.version
          log.warn(
            `Recovered database snapshot manifest from ${candidatePath} (schema ${primaryVersion ?? "?"} → ${sources[0]?.db.verno ?? "?"}).`
          )
          // It is the canonical manifest now; older generations are left alone.
          fs.rmSync(candidatePath, { force: true })
        }
      }
    }

    let restore: TableStoreRestore | null = null
    if (useTableStore && fs.existsSync(manifestFile)) {
      const manifest = parseTableStoreManifest(fs.readFileSync(manifestFile, "utf8"))
      if (manifest) await prepareForManifest(manifest)
      restore = await restoreTableStore(
        sources,
        manifestFile,
        tableDirectory,
        preserve(manifestFile)
      )
    }
    if (!useTableStore) {
      const parsed = parseMultiSnapshot(read(file))
      if (parsed.kind === "corrupt") {
        throw preserve(file)("corrupt", `corrupt (${parsed.reason})`)
      }
      if (parsed.kind === "newer") {
        throw preserve(file)("incompatible", `incompatible: ${parsed.reason}`)
      }
      if (parsed.kind === "valid") {
        try {
          await restoreMultiSnapshot(sources, parsed.snapshot)
        } catch (error) {
          if (error instanceof SnapshotVersionMismatchError) {
            throw preserve(file)(
              "incompatible",
              `incompatible: snapshot schema version ${error.snapshotVersion} is newer than database schema version ${error.databaseVersion}` +
                (error.databaseName ? ` for database ${error.databaseName}` : "") +
                "; it was written by a newer build"
            )
          }
          throw error
        }
      }
    }
    await prepareRestoredSessionLists(sources)
    if (useTableStore) {
      for (const source of sources) {
        for (const tableName of includedTableNames(source)) {
          const key = tableKey(source.name, tableName)
          if (!restore?.restored.has(key)) dirtyTables.add(key)
        }
      }
      for (const key of restore?.forwardMoved ?? []) dirtyTables.add(key)
    }
  })()

  // A boot that fails must not keep the store lock: the next process (or the
  // repaired retry) would otherwise follow forever behind a dead writer.
  void ready.then(
    () => {
      if (usesDefaultDatabase && !disposed) defaultDbWriteSink = writeSink
    },
    () => {
      try {
        if (diskFactory || replicaDirectory) closeDiskStore()
      } finally {
        releaseStoreLockIfHeld()
      }
    }
  )

  async function flushOnce(): Promise<void> {
    if (cancelTimer) {
      cancelTimer()
      cancelTimer = null
    }
    await ready
    if (useDirectDiskSqlite) {
      if (mode !== "writer") {
        if (!lockLost) warnReadOnly()
        return
      }
      // Every Dexie transaction is already durably committed in SQLite WAL;
      // checkpoint cleanly on explicit flush. Callers wait for this, not for
      // the search for unreferenced side files.
      diskFactory?.maintainAll("background")
      return
    }
    if (useTableStore && mode !== "writer") {
      if (!lockLost) warnReadOnly()
      return
    }
    if (!useTableStore) {
      const snapshot = await serializeSources(sources)
      write(file, serializeSnapshot(snapshot))
      return
    }
    if (dirtyTables.size === 0) return
    const flushing = [...dirtyTables]
    for (const key of flushing) dirtyTables.delete(key)
    try {
      await flushDirtyTables(sources, flushing, tableDirectory, manifestFile)
    } catch (error) {
      // A failed write persisted an unknown prefix. Keep every intended table
      // dirty so the next flush repairs the set; concurrent mutations have
      // already re-added their keys and remain present.
      for (const key of flushing) dirtyTables.add(key)
      throw error
    }
  }

  function flush(): Promise<void> {
    const next = flushTail.then(flushOnce, flushOnce)
    flushTail = next.catch(() => {})
    return next
  }

  function scheduleFlush(): void {
    if (disposed) return
    if (useDirectDiskSqlite) {
      if (mode !== "writer" && !lockLost) warnReadOnly()
      return
    }
    if (useTableStore && mode !== "writer") {
      if (!lockLost) warnReadOnly()
      return
    }
    if (useTableStore) markAllTablesDirty(sources, dirtyTables)
    scheduleDebouncedFlush()
  }

  function scheduleTableFlush(databaseName: string, tableName: string): void {
    if (disposed) return
    if (useDirectDiskSqlite) {
      if (mode !== "writer" && !lockLost) warnReadOnly()
      return
    }
    if (useTableStore && mode !== "writer") {
      if (!lockLost) warnReadOnly()
      return
    }
    if (!useTableStore) {
      scheduleDebouncedFlush()
      return
    }
    const source = sources.find((candidate) => candidate.name === databaseName)
    if (!source || source.excludeTables?.includes(tableName)) return
    if (!source.db.tables.some((table) => table.name === tableName)) return
    dirtyTables.add(tableKey(databaseName, tableName))
    scheduleDebouncedFlush()
  }

  function scheduleDebouncedFlush(): void {
    if (cancelTimer) cancelTimer()
    cancelTimer = null
    // Finalization drains dirty tables itself; no debounce may start a second
    // snapshot after the final flush has released the store lock.
    if (disposing) return
    cancelTimer = schedule(async () => {
      cancelTimer = null
      try {
        await flush()
      } catch (error) {
        log.error("Background database flush failed; pending changes remain in memory.", error, {
          file,
        })
      }
    }, debounceMs)
  }

  function dispose(): Promise<void> {
    if (disposed) return Promise.resolve()
    return (disposing ??= (async () => {
      try {
        if (useDirectDiskSqlite) {
          for (const source of sources) {
            const excluded = new Set(source.excludeTables ?? [])
            if (mode === "writer" && excluded.size > 0) {
              for (const table of source.db.tables) {
                if (excluded.has(table.name)) {
                  await table.clear().catch(() => {})
                }
              }
            }
          }
          closeDiskStore()
          disposed = true
          if (defaultDbWriteSink === writeSink) defaultDbWriteSink = null
          releaseStoreLockIfHeld()
          return
        }
        // A mutation can settle while an earlier snapshot is syncing. Keep it
        // dirty and drain it before detaching the write sink and store lock.
        do {
          await flush()
        } while (useTableStore && mode === "writer" && dirtyTables.size > 0)
        disposed = true
        if (defaultDbWriteSink === writeSink) defaultDbWriteSink = null
        releaseStoreLockIfHeld()
      } catch (error) {
        disposing = null
        throw error
      }
    })())
  }

  return {
    ready,
    get mode() {
      return mode
    },
    get heldBy() {
      return heldBy
    },
    async ensureFusionSnapshot() {
      await ready
      if (!usesDefaultDatabase || !useTableStore || mode !== "writer" || disposed) return false
      await attachFusionSnapshot()
      return mode === "writer" && !disposed
    },
    scheduleFlush,
    scheduleTableFlush,
    flush,
    dispose,
  }
}

/**
 * Open (or return the already-open) CLI-local database. Idempotent — the first
 * call installs globals + restores the snapshot; later calls return the cached
 * handle. `dispose()` clears the cache for a clean reopen.
 */
export async function ensureCliDb(opts: EnsureCliDbOptions = {}): Promise<CliDbHandle> {
  if (cached) {
    const pending = cached
    await pending.ready
    return pending
  }
  const handle = create(opts)
  const wrapped: CliDbHandle = {
    ready: handle.ready,
    get mode() {
      return handle.mode
    },
    get heldBy() {
      return handle.heldBy
    },
    ensureFusionSnapshot: handle.ensureFusionSnapshot,
    scheduleFlush: () => handle.scheduleFlush(),
    scheduleTableFlush: (databaseName, tableName) =>
      handle.scheduleTableFlush(databaseName, tableName),
    flush: () => handle.flush(),
    dispose: async () => {
      await handle.dispose()
      if (cached === wrapped) cached = null
    },
  }
  cached = wrapped
  try {
    await wrapped.ready
    return wrapped
  } catch (error) {
    if (cached === wrapped) cached = null
    throw error
  }
}

/**
 * Persist the CLI database now, if this process opened it, and resolve once the
 * write has settled. A no-op when nothing opened the database, or when its boot
 * failed (there is nothing restorable to write). Exit and signal paths await
 * this instead of trusting the debounce timer to fire before the process ends.
 */
export async function flushOpenCliDb(): Promise<void> {
  const handle = cached
  if (!handle) return
  try {
    await handle.ready
  } catch {
    return
  }
  await handle.flush()
}

/** Return the lock mode of the currently open CLI DB, or null if not yet opened. */
export function getOpenCliDbMode(): "writer" | "read-only" | null {
  return cached ? cached.mode : null
}

/** Drain the store and release its lock on process shutdown, without opening it. */
export async function disposeOpenCliDb(): Promise<void> {
  const handle = cached
  if (!handle) return
  try {
    await handle.ready
  } catch {
    return
  }
  await handle.dispose()
}

/**
 * Whether the CLI store may hold rows of `tableName`, answered without opening
 * the database. Plain chat never opens it; a feature whose rows are usually
 * absent (prompt overrides) uses this to stay off the open/restore cost unless
 * there is something to read. `true` when the database is already open in this
 * process.
 */
export function cliStoreMayHoldRows(
  tableName: string,
  opts: { home?: string; fileName?: string } = {}
): boolean {
  if (cached) return true
  const home = opts.home ?? resolveHome(process.env, os.homedir())

  // Fast read-only SQLite probe for direct on-disk CLI stores (<0.2 ms, zero Dexie boot).
  if (opts.fileName === undefined) {
    const sqlitePath = cliSqliteFile(home)
    if (fs.existsSync(sqlitePath)) {
      let probe: DatabaseSync | undefined
      try {
        probe = new DatabaseSync(sqlitePath, { readOnly: true })
        const row = probe
          .prepare(
            "SELECT 1 FROM idb_records r " +
              "JOIN idb_object_stores s ON s.id = r.object_store_id " +
              "WHERE s.name = ? LIMIT 1"
          )
          .get(tableName)
        return row !== undefined
      } catch {
        // Unreadable or corrupt: let real open diagnose and report.
        return true
      } finally {
        try {
          probe?.close()
        } catch {
          // ignore
        }
      }
    }
  }

  const file = path.join(home, opts.fileName ?? "db.json")
  const tableDirectory = `${file}.tables`
  if (!fs.existsSync(path.join(tableDirectory, "manifest.json"))) return false
  const suffix = `--${encodeURIComponent(tableName)}.json`
  for (const entry of fs.readdirSync(tableDirectory)) {
    if (!entry.endsWith(suffix)) continue
    try {
      const full = path.join(tableDirectory, entry)
      const stat = fs.statSync(full)
      // Empty table JSON is literally `[]` (2 bytes). Avoid JSON.parse for empty or large valid tables.
      if (stat.size === 2) {
        if (fs.readFileSync(full, "utf8") === "[]") continue
        return true
      }
      if (stat.size <= 16) {
        if (fs.readFileSync(full, "utf8").trim() === "[]") continue
        return true
      }
      return true
    } catch {
      // Unreadable: let the real open decide (it quarantines and reports).
      return true
    }
  }
  return false
}

/** Test-only: drop the cached handle. */
export function __resetCliDbForTesting(): void {
  cached = null
  defaultDbWriteSink = null
}
