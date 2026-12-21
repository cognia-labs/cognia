/**
 * Direct on-disk `SqliteIDB` durability lifecycle for `cognia serve` (ADR-0059).
 *
 * Replaces the previous dual-database architecture (`fake-indexeddb` in RAM +
 * `capture.ts` mirroring every write into `durability_rows_codec1`). Dexie now
 * talks directly to on-disk SQLite WAL (`<root>/sqlite/store.sqlite` +
 * `<root>/binary/<sha256>`), so:
 *   - Cold/warm boot is O(schema) (~40 ms, constant RSS regardless of dataset size).
 *   - Every Dexie transaction IS a real SQLite WAL `COMMIT` (`synchronous=FULL`).
 *   - Legacy `sqlite-v5` stores (`durability_rows_codec1`) are auto-detected on
 *     boot and losslessly stream-migrated before opening.
 */
import fs from "node:fs"

import {
  installSqliteIndexedDb,
  SqliteIDBFactory,
  WriterBusyError,
  type MaintenanceResult,
} from "@/lib/db/sqlite-indexeddb"
import { ensureNodeWindowShim } from "@/lib/headless/node-indexeddb"
import { durabilityRoot, ensureDurabilityRoot, sqliteDir, sqliteFile } from "./backend"
import {
  detectStoreFormat,
  migrateLegacySqliteV5Store,
  readSqliteIdbMetadata,
  type LegacyMigrationDbLike,
  type LegacyMigrationSource,
} from "./legacy-sqlite-v5-migration"
import { DURABILITY_BACKEND, DurabilityFault, type DurabilityBackendId } from "./types"
import { acquireWriterLease } from "./writer-lock"

export interface DurabilityTableLike {
  name: string
  schema?: { primKey?: { keyPath?: string | string[] | null; auto?: boolean } }
  toArray(): Promise<unknown[]>
  clear(): Promise<unknown>
  bulkPut(rows: unknown[], keys?: unknown[]): Promise<unknown>
  toCollection?(): { primaryKeys(): Promise<unknown[]> }
}

export interface DurabilityDbLike extends LegacyMigrationDbLike {
  tables: DurabilityTableLike[]
  isOpen?(): boolean
}

export interface DurabilitySourceLike extends LegacyMigrationSource {
  db: DurabilityDbLike
}

export interface DurabilityStoreOptions {
  home: string
  accountId: string
  getSources: () => Promise<readonly DurabilitySourceLike[]>
  whenReady?: () => Promise<void>
  prepareDynamicSchema?: (
    sources: readonly DurabilitySourceLike[],
    persistedVersions: Readonly<Record<string, number>>,
    persistedTables?: Readonly<Record<string, readonly string[]>>
  ) => Promise<void>
  /** Run periodic WAL checkpoint & binary GC every N commits (0 disables). */
  checkpointEveryCommits?: number
}

export interface DurabilityStore {
  readonly backendId: DurabilityBackendId
  readonly root: string
  readonly factory: SqliteIDBFactory
  readonly sources: readonly DurabilitySourceLike[]
  /** Monotonic durable commit sequence (starts at 0 after fresh seed). */
  sequence(): number
  /** Run WAL checkpoint + binary side-file GC immediately. */
  maintain(): MaintenanceResult[]
  /** Release Dexie handles, SQLite connections, and writer lease. */
  close(): Promise<void>
}

export async function openDurabilityStore(opts: DurabilityStoreOptions): Promise<DurabilityStore> {
  ensureNodeWindowShim()
  const root = ensureDurabilityRoot(durabilityRoot(opts.home, opts.accountId))
  const dir = sqliteDir(root)
  const file = sqliteFile(root)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  // Acquire the account's exclusive writer lease up front so a second writer
  // fails immediately with DurabilityFault("writer-busy") before touching Dexie.
  const releaseWriterLease = acquireWriterLease(root, "sqlite")

  let factory: SqliteIDBFactory | undefined
  let sources: readonly DurabilitySourceLike[] = []
  try {
    // 1. Inspect existing store format; fail closed on pre-codec-1 or corrupt stores,
    //    and auto-migrate legacy `sqlite-v5` stores losslessly via streaming.
    const format = detectStoreFormat(file)
    if (format === "legacy-pre-codec-1") {
      throw new DurabilityFault(
        "sqlite-integrity-failure",
        "sqlite store has no readable rows table: incompatible pre-codec-1 durability_rows table present; restore a compatible backup or reset the store before starting"
      )
    }
    if (format === "corrupt") {
      throw new DurabilityFault(
        "sqlite-integrity-failure",
        `sqlite store at ${file} has an unrecognized or corrupt schema`
      )
    }

    let wasBrandNew = format === "absent"
    if (format === "legacy-sqlite-v5") {
      await migrateLegacySqliteV5Store({
        root,
        getSources: opts.getSources,
        whenReady: opts.whenReady,
        prepareDynamicSchema: opts.prepareDynamicSchema
          ? (migSources, persistedVersions, persistedTables) =>
              opts.prepareDynamicSchema!(
                migSources as readonly DurabilitySourceLike[],
                persistedVersions,
                persistedTables
              )
          : undefined,
      })
      wasBrandNew = false
    }

    // 2. Peek persisted IDB schema versions & table names (<1 ms, zero row reads)
    //    so built-in plugin tables can be re-declared on reopen.
    const persistedMeta = wasBrandNew ? null : readSqliteIdbMetadata(file)

    // 3. Bind global IndexedDB (rebindable proxy) directly to on-disk SQLite WAL!
    factory = installSqliteIndexedDb({
      mode: "disk",
      sqliteDir: dir,
      binaryRoot: root,
      synchronous: "FULL",
      acquirePrimaryLease: false, // owned by releaseWriterLease above
      checkpointEveryCommits: opts.checkpointEveryCommits ?? 500,
      rebindable: true,
      force: true,
    })

    sources = await opts.getSources()

    // Refuse an already-open stale in-memory Dexie handle (callers must close/reset
    // before switching durability roots).
    for (const source of sources) {
      if (source.db.isOpen?.()) {
        throw new DurabilityFault(
          "store-corrupt",
          `database ${source.name} was already open when on-disk durability store attached`
        )
      }
    }

    await opts.whenReady?.()
    for (const source of sources) await source.db.open?.()

    if (persistedMeta && opts.prepareDynamicSchema) {
      await opts.prepareDynamicSchema(sources, persistedMeta.versions, persistedMeta.tables)
    }

    // Clear explicitly excluded high-churn tables (e.g. `scheduledTaskRuns`) on boot
    // so append-heavy run logs do not accumulate unboundedly across restarts.
    if (!wasBrandNew) {
      for (const source of sources) {
        const excluded = new Set(source.excludeTables ?? [])
        for (const table of source.db.tables) {
          if (excluded.has(table.name)) {
            await table.clear()
          }
        }
      }
    }

    // On a fresh account's first boot, reset commit sequence to 0 after initial
    // schema creation & seeding so `lastFlushAt` starts at 0 before the first user write.
    if (wasBrandNew) {
      const primaryDbName = sources[0]?.name
      const engine = primaryDbName ? factory.getEngine(primaryDbName) : undefined
      engine?.resetSequence(0)
    }
  } catch (error) {
    for (const source of sources) {
      try {
        source.db.close?.()
      } catch {
        // ignore
      }
    }
    factory?.closeAll()
    releaseWriterLease()
    // Rebind back to clean memory factory on boot failure so process state stays usable
    installSqliteIndexedDb({ mode: "memory", rebindable: true, force: true })
    if (error instanceof WriterBusyError) {
      throw new DurabilityFault("writer-busy", error.message)
    }
    throw error
  }

  const activeFactory = factory!
  let closing: Promise<void> | null = null

  function close(): Promise<void> {
    if (closing) return closing
    closing = (async () => {
      try {
        for (const source of sources) {
          const excluded = new Set(source.excludeTables ?? [])
          if (excluded.size > 0 && source.db.isOpen?.()) {
            for (const table of source.db.tables) {
              if (excluded.has(table.name)) {
                await table.clear().catch(() => {})
              }
            }
          }
          try {
            source.db.close?.()
          } catch {
            // ignore
          }
        }
        activeFactory.closeAll()
      } finally {
        releaseWriterLease()
        // Restore clean in-memory factory so subsequent tests / isolated runs start fresh
        installSqliteIndexedDb({ mode: "memory", rebindable: true, force: true })
      }
    })()
    return closing
  }

  return {
    backendId: DURABILITY_BACKEND,
    root,
    factory: activeFactory,
    sources,
    sequence: () => activeFactory.sequence(sources[0]?.name),
    maintain: () => activeFactory.maintainAll(),
    close,
  }
}
