/**
 * W3C IDBFactory implementation over `node:sqlite`, plus rebindable proxy
 * support so eager Dexie singletons (`schedulerDb`, etc.) constructed at import
 * time can freeze a stable factory reference before CLI args / `home` /
 * `accountId` are parsed.
 */
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import { isPluginDatabaseName } from "@/lib/runtime/plugin-database-name"

import { BinaryCollector } from "./binary-collector"
import {
  AbortError,
  SqliteEvent,
  SqliteIDBVersionChangeEvent,
  toDomException,
  VersionError,
} from "./errors"
import {
  DatabaseCoordinator,
  SqliteIDBDatabase,
  type CommittedStoresListener,
} from "./idb-database"
import { SqliteIDBOpenDBRequest } from "./idb-request"
import { SqliteIDBTransaction } from "./idb-transaction"
import { cmp } from "./key-codec"
import { queueTask } from "./scheduling"
import {
  type DatabaseMeta,
  type ManagedConnection,
  SqliteDbEngine,
  type MaintenanceResult,
  type SqliteEngineOptions,
} from "./sqlite-backend"
import { readDatabaseInfo } from "./sqlite-file"

const MAX_SAFE_IDB_VERSION = Number.MAX_SAFE_INTEGER // 2^53 - 1

export interface SqliteIDBFactoryOptions extends Pick<
  SqliteEngineOptions,
  "assertWritable" | "replica"
> {
  /** `"memory"` uses `:memory:` per DB; `"disk"` persists under `sqliteDir`. */
  mode: "memory" | "disk"
  /** Directory storing `.sqlite` files when `mode === "disk"`. */
  sqliteDir?: string
  /** Optional root directory holding `binary/<sha256>` side files and writer leases. */
  binaryRoot?: string
  /**
   * File name inside `sqliteDir` for the designated primary database
   * (default `"store.sqlite"`, matching `crates/cognia-companion/src/backup.rs`).
   */
  primaryFileName?: string
  /**
   * Predicate identifying which IndexedDB database name maps to the primary
   * SQLite file (`store.sqlite`). Defaults to `CogniaDB` / `cognia-account-*`.
   */
  isPrimaryDatabase?: (dbName: string) => boolean
  /**
   * Predicate identifying ephemeral databases (e.g., `cognia-named-locks:*`,
   * `cognia-logs`, `cognia-next-tts-cache`) that should stay in-memory so they
   * never inflate backups or contend with disk locks.
   */
  isEphemeralDatabase?: (dbName: string) => boolean
  /** SQLite synchronous setting for disk mode (`"FULL"` for serve, `"NORMAL"` for CLI). */
  synchronous?: "FULL" | "NORMAL"
  /** SQLite page cache cap in KiB for the primary database writer (default 16 MiB). */
  cacheKiB?: number
  /** Acquire exclusive `.sqlite-writer.sqlite` lease on the primary database. */
  acquirePrimaryLease?: boolean
  /** Enforce strict W3C active->inactive transaction deactivation between tasks. */
  strictDeactivation?: boolean
  /** Run periodic WAL maintenance every N commits on disk DBs (default 500). */
  checkpointEveryCommits?: number
}

const PLUGIN_AUXILIARY_CACHE_KIB = 1_000
const PLUGIN_AUXILIARY_IDLE_READERS = 1
const FUSION_DB_SUFFIX = "-router-fusion-v1"

function defaultIsPrimary(dbName: string): boolean {
  if (isPluginDatabaseName(dbName) || dbName.endsWith(FUSION_DB_SUFFIX)) {
    return false
  }
  return dbName === "cognia-claude" || dbName === "CogniaDB" || dbName.startsWith("cognia-account-")
}

function defaultIsEphemeral(dbName: string): boolean {
  return (
    dbName.startsWith("cognia-named-locks") ||
    dbName.endsWith(":availability") ||
    dbName === "cognia-logs" ||
    dbName === "cognia-next-tts-cache"
  )
}

function auxiliaryFileName(dbName: string): string {
  const safe = dbName.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48)
  const hash = createHash("sha256").update(dbName, "utf8").digest("hex").slice(0, 8)
  return `db-${safe}-${hash}.sqlite`
}

function unlinkSqliteFiles(filePath: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    try {
      fs.rmSync(`${filePath}${suffix}`, { force: true })
    } catch {
      // Best-effort cleanup.
    }
  }
}

export class SqliteIDBFactory implements IDBFactory {
  readonly options: SqliteIDBFactoryOptions
  private readonly engines = new Map<string, SqliteDbEngine>()
  private readonly coordinators = new Map<string, DatabaseCoordinator>()
  private readonly opQueues = new Map<string, Promise<void>>()
  private readonly committedListeners = new Set<CommittedStoresListener>()
  private readonly binaryCollector?: BinaryCollector
  private primaryOwnerName: string | null = null
  private closed = false

  constructor(options: SqliteIDBFactoryOptions = { mode: "memory" }) {
    this.options = options
    if (options.mode === "disk" && options.binaryRoot && !options.replica) {
      this.binaryCollector = new BinaryCollector({
        root: options.binaryRoot,
        mayRemove: () => this.mayRemoveBinaries(),
      })
    }
  }

  /** The databases share the side files, so all of them have to be done with one. */
  private mayRemoveBinaries(): boolean {
    for (const engine of this.engines.values()) {
      if (!engine.isClosed() && engine.mode === "disk" && engine.needsBinaries()) return false
    }
    try {
      this.options.assertWritable?.()
      return !this.closed
    } catch {
      return false
    }
  }

  onCommittedStores(listener: CommittedStoresListener): () => void {
    this.committedListeners.add(listener)
    return () => {
      this.committedListeners.delete(listener)
    }
  }

  private getIsPrimary(): (dbName: string) => boolean {
    return this.options.isPrimaryDatabase ?? defaultIsPrimary
  }

  private getIsEphemeral(): (dbName: string) => boolean {
    return this.options.isEphemeralDatabase ?? defaultIsEphemeral
  }

  private resolveFilePath(dbName: string): {
    mode: "memory" | "disk"
    filePath?: string
    isPrimary: boolean
  } {
    if (this.options.mode === "memory" || this.getIsEphemeral()(dbName)) {
      return { mode: "memory", isPrimary: false }
    }
    const dir = this.options.sqliteDir
    if (!dir) throw new Error("SqliteIDBFactory in disk mode requires sqliteDir.")
    const isPrimaryCandidate = this.getIsPrimary()(dbName)
    if (
      isPrimaryCandidate &&
      (this.primaryOwnerName === null || this.primaryOwnerName === dbName)
    ) {
      this.primaryOwnerName = dbName
      return {
        mode: "disk",
        filePath: path.join(dir, this.options.primaryFileName ?? "store.sqlite"),
        isPrimary: true,
      }
    }
    return {
      mode: "disk",
      filePath: path.join(dir, auxiliaryFileName(dbName)),
      isPrimary: false,
    }
  }

  private getOrCreateEngine(dbName: string): SqliteDbEngine {
    const existing = this.engines.get(dbName)
    if (existing && !existing.isClosed()) return existing

    const resolved = this.resolveFilePath(dbName)
    const isPluginDb = isPluginDatabaseName(dbName)
    const engine = new SqliteDbEngine({
      mode: resolved.mode,
      filePath: resolved.filePath,
      binaryRoot: resolved.mode === "disk" ? this.options.binaryRoot : undefined,
      synchronous: this.options.synchronous ?? "FULL",
      cacheKiB: resolved.isPrimary
        ? this.options.cacheKiB
        : isPluginDb
          ? PLUGIN_AUXILIARY_CACHE_KIB
          : 4_000,
      readerCacheKiB: isPluginDb ? PLUGIN_AUXILIARY_CACHE_KIB : undefined,
      maxIdleReaders: isPluginDb ? PLUGIN_AUXILIARY_IDLE_READERS : undefined,
      acquireLease: resolved.isPrimary && Boolean(this.options.acquirePrimaryLease),
      checkpointEveryCommits: this.options.checkpointEveryCommits,
      ...(resolved.mode === "disk"
        ? {
            assertWritable: this.options.assertWritable,
            replica: this.options.replica,
            binaryCollector: this.binaryCollector,
          }
        : {}),
    })
    this.engines.set(dbName, engine)
    return engine
  }

  private getOrCreateCoordinator(dbName: string): DatabaseCoordinator {
    const existing = this.coordinators.get(dbName)
    if (existing) return existing

    const engine = this.getOrCreateEngine(dbName)
    let dbMeta = engine.getDatabaseMeta(dbName)
    if (!dbMeta) {
      dbMeta = { id: -1, name: dbName, version: 0, stores: new Map() }
    }
    const coordinator = new DatabaseCoordinator(
      dbName,
      engine,
      dbMeta,
      Boolean(this.options.strictDeactivation),
      () => this.committedListeners
    )
    this.coordinators.set(dbName, coordinator)
    return coordinator
  }

  private enqueueDbOp(dbName: string, task: () => Promise<void>): void {
    const prior = this.opQueues.get(dbName) ?? Promise.resolve()
    const next = prior.then(task, task)
    this.opQueues.set(dbName, next)
    void next.finally(() => {
      if (this.opQueues.get(dbName) === next) this.opQueues.delete(dbName)
    })
  }

  cmp(first: unknown, second: unknown): number {
    if (arguments.length < 2) {
      throw new TypeError("Failed to execute 'cmp' on 'IDBFactory': 2 arguments required.")
    }
    return cmp(first, second)
  }

  async databases(): Promise<IDBDatabaseInfo[]> {
    const found = new Map<string, number>()
    const openFiles = new Set<string>()
    for (const [name, engine] of this.engines) {
      if (engine.isClosed()) continue
      if (engine.filePath) openFiles.add(path.basename(engine.filePath))
      for (const info of engine.listDatabases()) {
        if (info.version > 0 && (engine.filePath || info.name === name)) {
          found.set(info.name, info.version)
        }
      }
    }

    // Databases nobody opened since the start exist only as files.
    const { mode, sqliteDir } = this.options
    if (mode === "disk" && sqliteDir && fs.existsSync(sqliteDir)) {
      for (const entry of fs.readdirSync(sqliteDir)) {
        if (!entry.endsWith(".sqlite") || openFiles.has(entry)) continue
        try {
          for (const { name, version } of readDatabaseInfo(path.join(sqliteDir, entry))) {
            if (!found.has(name)) found.set(name, version)
          }
        } catch {
          // Unreadable, or not a SQLite file.
        }
      }
    }

    return [...found.entries()].map(([name, version]) => ({ name, version }))
  }

  open(name: string, version?: number): IDBOpenDBRequest {
    if (arguments.length === 0) {
      throw new TypeError("Failed to execute 'open' on 'IDBFactory': 1 argument required.")
    }
    const dbName = String(name)
    let requestedVersion: number | undefined
    if (version !== undefined) {
      const num = Number(version)
      if (!Number.isFinite(num) || num < 1 || num > MAX_SAFE_IDB_VERSION) {
        throw new TypeError(`Invalid IndexedDB version: ${String(version)}`)
      }
      requestedVersion = Math.floor(num)
    }

    const request = new SqliteIDBOpenDBRequest<IDBDatabase>()

    this.enqueueDbOp(dbName, async () => {
      if (this.closed) {
        this.failOpenRequest(request, new AbortError("IndexedDB factory is closed."))
        return
      }

      let coordinator: DatabaseCoordinator
      try {
        coordinator = this.getOrCreateCoordinator(dbName)
      } catch (error) {
        this.failOpenRequest(request, toDomException(error))
        return
      }

      const engine = coordinator.engine
      const existingMeta = engine.getDatabaseMeta(dbName)
      const currentVersion = existingMeta?.version ?? 0
      const targetVersion =
        requestedVersion === undefined
          ? currentVersion === 0
            ? 1
            : currentVersion
          : requestedVersion

      if (requestedVersion !== undefined && requestedVersion < currentVersion) {
        this.failOpenRequest(
          request,
          new VersionError(
            `The requested version (${requestedVersion}) is less than the existing version (${currentVersion}).`
          )
        )
        return
      }

      // Same version -> open connection immediately without upgrade.
      if (targetVersion === currentVersion && existingMeta) {
        coordinator.dbMeta = existingMeta
        const connection = new SqliteIDBDatabase(coordinator)
        await new Promise<void>((resolve) => {
          queueTask(() => {
            request._readyState = "done"
            request._result = connection as unknown as IDBDatabase
            request._error = null
            request.dispatchEvent(new SqliteEvent("success"))
            resolve()
          })
        })
        return
      }

      // Upgrade needed: notify other open connections via `versionchange`.
      const openOthers = [...coordinator.connections].filter((c) => !c._closed && !c._closePending)
      if (openOthers.length > 0) {
        await new Promise<void>((resolve) => {
          queueTask(() => {
            for (const other of openOthers) {
              if (!other._closed && !other._closePending) {
                other.dispatchEvent(
                  new SqliteIDBVersionChangeEvent("versionchange", {
                    oldVersion: currentVersion,
                    newVersion: targetVersion,
                  })
                )
              }
            }
            resolve()
          })
        })
      }

      if (coordinator.hasOpenConnections()) {
        // Fire `blocked` event only when at least one other connection did NOT
        // close in response to `versionchange` (W3C IndexedDB §4.7).
        queueTask(() => {
          request.dispatchEvent(
            new SqliteIDBVersionChangeEvent("blocked", {
              oldVersion: currentVersion,
              newVersion: targetVersion,
            })
          )
        })
      }
      if (coordinator.hasActiveConnectionsOrTransactions()) {
        await coordinator.waitForConnectionsToClose()
      }

      // Begin upgrade transaction.
      let conn: ManagedConnection | undefined
      let dbMeta: DatabaseMeta | undefined
      try {
        conn = engine.beginWrite()
        dbMeta = engine.getDatabaseMeta(dbName)
        if (!dbMeta) {
          dbMeta = engine.ensureDatabaseRecord(conn, dbName, targetVersion)
        } else {
          engine.setDatabaseVersion(conn, dbMeta, targetVersion)
        }
      } catch (error) {
        if (conn) engine.rollbackWrite(true)
        this.failOpenRequest(request, toDomException(error))
        return
      }
      coordinator.dbMeta = dbMeta

      const connection = new SqliteIDBDatabase(coordinator)
      const upgradeTx = new SqliteIDBTransaction(
        Array.from(dbMeta.stores.keys()),
        "versionchange",
        "default",
        connection
      )
      upgradeTx._conn = conn
      upgradeTx._started = true
      upgradeTx._openRequest = request
      connection._upgradeTransaction = upgradeTx
      coordinator.transactions.push(upgradeTx)

      const upgradeOutcome = new Promise<"committed" | "aborted">((resolve) => {
        upgradeTx.addEventListener("complete", () => resolve("committed"), { once: true })
        upgradeTx.addEventListener("abort", () => resolve("aborted"), { once: true })
      })

      // Fire `upgradeneeded` in a macrotask.
      await new Promise<void>((resolve) => {
        queueTask(() => {
          request._readyState = "done"
          request._result = connection as unknown as IDBDatabase
          request._transaction = upgradeTx
          request._error = null

          const ev = new SqliteIDBVersionChangeEvent("upgradeneeded", {
            oldVersion: currentVersion,
            newVersion: targetVersion,
          })
          try {
            request.dispatchEvent(ev)
          } catch (err) {
            if (upgradeTx._state !== "finished") {
              upgradeTx._abortWithError(
                err instanceof DOMException
                  ? err
                  : new AbortError(err instanceof Error ? err.message : String(err))
              )
            }
          }
          if (upgradeTx._state !== "finished") {
            // Drain any requests queued inside `onupgradeneeded` and commit.
            queueTask(() => {
              if (upgradeTx._state !== "finished") {
                upgradeTx._pump()
              }
            })
          }
          resolve()
        })
      })

      const outcome = await upgradeOutcome
      coordinator.refreshDbMeta()

      if (outcome === "committed") {
        await new Promise<void>((resolve) => {
          queueTask(() => {
            request._transaction = null
            request._readyState = "done"
            request._result = connection as unknown as IDBDatabase
            request._error = null
            request.dispatchEvent(new SqliteEvent("success"))
            resolve()
          })
        })
      } else {
        connection._finalizeClose()
        await new Promise<void>((resolve) => {
          queueTask(() => {
            request._transaction = null
            request._readyState = "done"
            request._result = undefined
            request._error = upgradeTx.error ?? new AbortError("Upgrade transaction aborted.")
            request.dispatchEvent(new SqliteEvent("error", { bubbles: true, cancelable: true }))
            resolve()
          })
        })
      }
    })

    return request as unknown as IDBOpenDBRequest
  }

  deleteDatabase(name: string): IDBOpenDBRequest {
    if (arguments.length === 0) {
      throw new TypeError(
        "Failed to execute 'deleteDatabase' on 'IDBFactory': 1 argument required."
      )
    }
    const dbName = String(name)
    const request = new SqliteIDBOpenDBRequest<undefined>()

    this.enqueueDbOp(dbName, async () => {
      const coordinator = this.coordinators.get(dbName)
      const engine = this.engines.get(dbName)
      const existingMeta = engine && !engine.isClosed() ? engine.getDatabaseMeta(dbName) : undefined
      const oldVersion = existingMeta?.version ?? 0

      if (coordinator) {
        const openOthers = [...coordinator.connections].filter(
          (c) => !c._closed && !c._closePending
        )
        if (openOthers.length > 0) {
          await new Promise<void>((resolve) => {
            queueTask(() => {
              for (const other of openOthers) {
                if (!other._closed && !other._closePending) {
                  other.dispatchEvent(
                    new SqliteIDBVersionChangeEvent("versionchange", {
                      oldVersion,
                      newVersion: null,
                    })
                  )
                }
              }
              resolve()
            })
          })
        }
        if (coordinator.hasOpenConnections()) {
          queueTask(() => {
            request.dispatchEvent(
              new SqliteIDBVersionChangeEvent("blocked", {
                oldVersion,
                newVersion: null,
              })
            )
          })
        }
        if (coordinator.hasActiveConnectionsOrTransactions()) {
          await coordinator.waitForConnectionsToClose()
        }
      }

      try {
        this.removeDatabaseStorage(dbName)
      } catch (error) {
        this.failOpenRequest(request, toDomException(error))
        return
      }
      this.coordinators.delete(dbName)

      await new Promise<void>((resolve) => {
        queueTask(() => {
          request._readyState = "done"
          request._result = undefined
          request._error = null
          request.dispatchEvent(
            new SqliteIDBVersionChangeEvent("success", {
              oldVersion,
              newVersion: null,
            })
          )
          resolve()
        })
      })
    })

    return request as unknown as IDBOpenDBRequest
  }

  private removeDatabaseStorage(dbName: string): void {
    const engine = this.engines.get(dbName)
    if (this.options.mode === "disk") this.options.assertWritable?.()
    // Windows cannot remove a file the sweep still reads.
    this.binaryCollector?.cancel()
    if (engine && !engine.isClosed()) {
      const filePath = engine.filePath
      const isPrimary = this.primaryOwnerName === dbName
      if (engine.mode === "memory") {
        engine.deleteDatabaseRecord(dbName)
        engine.close()
        this.engines.delete(dbName)
      } else if (!isPrimary && filePath) {
        engine.close()
        this.engines.delete(dbName)
        unlinkSqliteFiles(filePath)
      } else {
        engine.deleteDatabaseRecord(dbName)
      }
    } else if (this.options.mode === "disk" && this.options.sqliteDir) {
      // Delete unopened on-disk database file if present.
      const resolved = this.resolveFilePath(dbName)
      if (resolved.filePath && fs.existsSync(resolved.filePath)) {
        if (resolved.isPrimary) {
          const temp = new SqliteDbEngine({ mode: "disk", filePath: resolved.filePath })
          try {
            temp.deleteDatabaseRecord(dbName)
          } finally {
            temp.close()
          }
        } else {
          unlinkSqliteFiles(resolved.filePath)
        }
      }
    }
  }

  private failOpenRequest(request: SqliteIDBOpenDBRequest<unknown>, error: DOMException): void {
    queueTask(() => {
      request._readyState = "done"
      request._result = undefined
      request._error = error
      request.dispatchEvent(new SqliteEvent("error", { bubbles: true, cancelable: true }))
    })
  }

  // ── Lifecycle, Telemetry & Test Snapshot Helpers ───────────────────────────

  /** Commit sequence of the primary (or specified) database engine. */
  sequence(dbName?: string): number {
    if (dbName) return this.engines.get(dbName)?.sequence() ?? 0
    if (this.primaryOwnerName) return this.engines.get(this.primaryOwnerName)?.sequence() ?? 0
    let max = 0
    for (const engine of this.engines.values()) {
      max = Math.max(max, engine.sequence())
    }
    return max
  }

  getEngine(dbName: string): SqliteDbEngine | undefined {
    return this.engines.get(dbName)
  }

  getPrimaryFilePath(): string | undefined {
    if (this.primaryOwnerName) {
      return this.engines.get(this.primaryOwnerName)?.filePath
    }
    if (this.options.mode === "disk" && this.options.sqliteDir) {
      return path.join(this.options.sqliteDir, this.options.primaryFileName ?? "store.sqlite")
    }
    return undefined
  }

  /**
   * Checkpoint every open store and remove unreferenced side files: before
   * returning, or with `"background"` in later tasks that report nothing.
   */
  maintainAll(sweep: "now" | "background" = "now"): MaintenanceResult[] {
    const results: MaintenanceResult[] = []
    for (const engine of this.engines.values()) {
      if (engine.isClosed() || !engine.filePath) continue
      // One sweep covers every SQLite file sharing this factory's binary root.
      const first = results.length === 0
      results.push(engine.maintain(first && sweep === "now"))
      if (first && sweep === "background") this.binaryCollector?.schedule(engine.filePath)
    }
    return results
  }

  /** Fast `:memory:` snapshot capture for Jest fixtures (`lib/db/test-fixture.ts`). */
  serializeMemory(dbName: string): Uint8Array {
    const engine = this.engines.get(dbName)
    if (!engine) throw new Error(`No open engine for database "${dbName}".`)
    return engine.serializeMemory()
  }

  /** Fast `:memory:` snapshot restore for Jest fixtures (`lib/db/test-fixture.ts`). */
  deserializeMemory(dbName: string, snapshot: Uint8Array): void {
    const engine = this.engines.get(dbName)
    if (!engine) throw new Error(`No open engine for database "${dbName}".`)
    engine.deserializeMemory(snapshot)
    const coord = this.coordinators.get(dbName)
    if (coord) coord.refreshDbMeta()
  }

  closeAll(): void {
    if (this.closed) return
    this.closed = true
    this.binaryCollector?.cancel()
    for (const coordinator of this.coordinators.values()) {
      for (const conn of [...coordinator.connections]) {
        conn._forceClose()
      }
    }
    for (const engine of this.engines.values()) {
      try {
        engine.close()
      } catch {
        // Best-effort close.
      }
    }
    this.engines.clear()
    this.coordinators.clear()
  }

  get [Symbol.toStringTag](): string {
    return "IDBFactory"
  }
}

/**
 * Rebindable `IDBFactory` proxy so eager Dexie singletons constructed at import
 * time (`cli/src/db/install-indexeddb.ts`) freeze a stable wrapper whose target
 * can later be switched from `:memory:` to a disk-backed `SqliteIDBFactory` once
 * CLI flags / `home` / `accountId` are resolved.
 */
export interface RebindableIDBFactory extends IDBFactory {
  rebind(next: SqliteIDBFactory): SqliteIDBFactory
  current(): SqliteIDBFactory
}

export function createRebindableIdbFactory(
  initial: SqliteIDBFactory = new SqliteIDBFactory({ mode: "memory" })
): RebindableIDBFactory {
  let target = initial
  return {
    open(name: string, version?: number): IDBOpenDBRequest {
      return target.open(name, version)
    },
    deleteDatabase(name: string): IDBOpenDBRequest {
      return target.deleteDatabase(name)
    },
    cmp(first: unknown, second: unknown): number {
      return target.cmp(first, second)
    },
    databases(): Promise<IDBDatabaseInfo[]> {
      return target.databases()
    },
    rebind(next: SqliteIDBFactory): SqliteIDBFactory {
      const previous = target
      target = next
      return previous
    },
    current(): SqliteIDBFactory {
      return target
    },
  }
}
