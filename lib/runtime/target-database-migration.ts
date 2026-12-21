import Dexie, { type Table } from "dexie"

import { shouldEncryptPluginDbTable } from "@/lib/data-governance/plugin-db-catalog"
import { createEncryptedContentMiddleware } from "@/lib/db/encrypted-content-middleware"
import { createOrderedStoreRequestsMiddleware } from "@/lib/db/ordered-store-requests"
import { ensureSessionListReady } from "@/lib/db/session-list"

import { CogniaDB } from "@/lib/db/schema"
import { accountDatabaseName } from "./account-database-name"
import { pluginDatabaseName } from "./plugin-database-name"
import { encryptedRuntimeTargetDatabaseName } from "./target-registry"

export const TARGET_MIGRATION_JOURNAL_DB_NAME = "cognia-runtime-target-migration-journal"
export const DEFAULT_TARGET_MIGRATION_BATCH_SIZE = 500

export type TargetMigrationStage = "copying" | "verified" | "completed" | "failed"

export interface TargetMigrationTableSummary {
  name: string
  sourceCount: number
  verifiedCount: number
}

export interface TargetMigrationJournalRecord {
  accountId: string
  targetId: string
  sourceDbName: string
  targetDbName: string
  stage: TargetMigrationStage
  tables: TargetMigrationTableSummary[]
  updatedAt: number
  error?: string
}

class TargetMigrationJournalDB extends Dexie {
  journals!: Dexie.Table<TargetMigrationJournalRecord, [string, string]>

  constructor(name = TARGET_MIGRATION_JOURNAL_DB_NAME) {
    super(name)
    this.version(1).stores({
      journals: "&[accountId+targetId], accountId, stage, updatedAt",
    })
  }
}

export class TargetDatabaseMigrationJournal {
  constructor(private readonly db = new TargetMigrationJournalDB()) {}

  get(localAccountId: string, targetId: string): Promise<TargetMigrationJournalRecord | undefined> {
    return this.db.journals.get([localAccountId, targetId])
  }

  put(record: TargetMigrationJournalRecord): Promise<[string, string]> {
    return this.db.journals.put(record)
  }

  close(): void {
    this.db.close()
  }
}

export interface MigrateAccountDatabaseToTargetInput {
  accountId: string
  targetId: string
  sourceDbName?: string
  targetDbName?: string
  batchSize?: number
  now?: number
  journal?: TargetDatabaseMigrationJournal
}

export interface TargetDatabaseMigrationResult {
  stage: "verified"
  sourceDbName: string
  targetDbName: string
  tables: TargetMigrationTableSummary[]
}

/**
 * Copy an account database into one target database without changing either
 * account or target activation pointers. Every source primary key must be
 * present in the target before the journal reaches `verified`.
 */
export async function migrateAccountDatabaseToTarget(
  input: MigrateAccountDatabaseToTargetInput
): Promise<TargetDatabaseMigrationResult> {
  const sourceDbName = input.sourceDbName ?? accountDatabaseName(input.accountId)
  const targetDbName =
    input.targetDbName ?? encryptedRuntimeTargetDatabaseName(input.accountId, input.targetId)
  const now = input.now ?? Date.now()
  const journal = input.journal ?? new TargetDatabaseMigrationJournal()
  const ownsJournal = input.journal === undefined

  const baseRecord: TargetMigrationJournalRecord = {
    accountId: input.accountId,
    targetId: input.targetId,
    sourceDbName,
    targetDbName,
    stage: "copying",
    tables: [],
    updatedAt: now,
  }

  try {
    await journal.put(baseRecord)
    const batchSize = normalizeBatchSize(input.batchSize)
    if (sourceDbName === targetDbName) {
      throw new Error("Runtime target migration source and destination must differ.")
    }

    if (!(await Dexie.exists(sourceDbName))) {
      const result: TargetDatabaseMigrationResult = {
        stage: "verified",
        sourceDbName,
        targetDbName,
        tables: [],
      }
      await journal.put({ ...baseRecord, ...result, updatedAt: now })
      return result
    }

    // Schema-discovery mode intentionally bypasses the account middleware: an
    // old database is plaintext by definition and must remain readable only by
    // this locked migration path. The destination is a CogniaDB and therefore
    // encrypts every classified payload before persistence.
    const source = new Dexie(sourceDbName)
    const target = new CogniaDB(targetDbName, "target-migration:target")
    try {
      await source.open()
      await target.open()
      const targetTables = new Set(target.tables.map((table) => table.name))
      const tables: TargetMigrationTableSummary[] = []
      const existingProgress = await target.accountContentMigrations.get("singleton")
      const completedTables =
        existingProgress?.accountId === input.accountId &&
        ["migrating", "failed", "verified"].includes(existingProgress.status)
          ? [...existingProgress.completedTables]
          : []
      await target.accountContentMigrations.put({
        id: "singleton",
        accountId: input.accountId,
        status: "migrating",
        completedTables,
        updatedAt: now,
      })

      const legacyPluginTablesByPlugin = new Map<string, Table[]>()

      for (const sourceTable of source.tables) {
        if (["accountContentMigrations", "sessionList"].includes(sourceTable.name)) continue
        if (!targetTables.has(sourceTable.name)) {
          if (sourceTable.name.includes(":")) {
            const pluginId = sourceTable.name.slice(0, sourceTable.name.indexOf(":"))
            const list = legacyPluginTablesByPlugin.get(pluginId) ?? []
            list.push(sourceTable)
            legacyPluginTablesByPlugin.set(pluginId, list)
            continue
          }
          if ((await copyableRows(sourceTable).count()) > 0) {
            throw new Error(
              `Account content migration cannot copy unknown table ${sourceTable.name}.`
            )
          }
          continue
        }
        const targetTable = target.table(sourceTable.name)
        if (completedTables.includes(sourceTable.name)) {
          const sourceCount = await copyableRows(sourceTable).count()
          const verifiedCount = await verifyRows(sourceTable, targetTable, batchSize)
          tables.push({ name: sourceTable.name, sourceCount, verifiedCount })
          continue
        }
        const sourceCount = await copyRows(sourceTable, targetTable, batchSize)
        const verifiedCount = await verifyRows(sourceTable, targetTable, batchSize)
        tables.push({ name: sourceTable.name, sourceCount, verifiedCount })
        completedTables.push(sourceTable.name)
        await target.accountContentMigrations.put({
          id: "singleton",
          accountId: input.accountId,
          status: "migrating",
          completedTables: [...completedTables],
          updatedAt: Date.now(),
        })
      }

      // Route legacy plaintext `<pluginId>:<table>` stores into encrypted
      // per-plugin sibling databases using foundation-only primitives (G2).
      for (const [pluginId, pluginSourceTables] of legacyPluginTablesByPlugin) {
        const nonEmptyTables: Table[] = []
        for (const sourceTable of pluginSourceTables) {
          if ((await copyableRows(sourceTable).count()) > 0) nonEmptyTables.push(sourceTable)
        }
        if (nonEmptyTables.length === 0) continue

        const siblingName = pluginDatabaseName(targetDbName, pluginId)
        const schemas: Record<string, string> = {
          pluginDexieMeta: "&pluginId, appliedAt",
          pluginDataSnapshots: "&id, pluginId",
          pluginDataSnapshotRows: "[snapshotId+table+chunk], snapshotId",
        }
        for (const sourceTable of nonEmptyTables) {
          const { primKey, indexes } = sourceTable.schema
          schemas[sourceTable.name] = [primKey.src, ...indexes.map((index) => index.src)].join(", ")
        }

        const siblingDb = new Dexie(siblingName)
        if (targetDbName.startsWith("cognia-account-")) {
          siblingDb.use(
            createEncryptedContentMiddleware(siblingName, {
              shouldEncryptTable: shouldEncryptPluginDbTable,
            })
          )
          siblingDb.use(createOrderedStoreRequestsMiddleware(shouldEncryptPluginDbTable))
        }
        siblingDb.version(1).stores(schemas)
        try {
          await siblingDb.open()
          for (const sourceTable of nonEmptyTables) {
            const siblingTable = siblingDb.table(sourceTable.name)
            const sourceCount = completedTables.includes(sourceTable.name)
              ? await copyableRows(sourceTable).count()
              : await copyRows(sourceTable, siblingTable, batchSize)
            const verifiedCount = await verifyRows(sourceTable, siblingTable, batchSize)
            tables.push({ name: sourceTable.name, sourceCount, verifiedCount })
            if (!completedTables.includes(sourceTable.name)) {
              completedTables.push(sourceTable.name)
              await target.accountContentMigrations.put({
                id: "singleton",
                accountId: input.accountId,
                status: "migrating",
                completedTables: [...completedTables],
                updatedAt: Date.now(),
              })
            }
          }
          // Migrate this plugin's ADR-0258 snapshots & chunks into siblingDb so
          // rollback remains atomic and snapshots are not stranded in CogniaDB.
          if (source.tables.some((t) => t.name === "pluginDataSnapshots")) {
            const pluginSnaps = (await source
              .table("pluginDataSnapshots")
              .where("pluginId")
              .equals(pluginId)
              .toArray()) as Array<{ id: string }>
            if (pluginSnaps.length > 0) {
              await siblingDb.table("pluginDataSnapshots").bulkPut(pluginSnaps)
              const snapIds = pluginSnaps.map((s) => s.id)
              if (source.tables.some((t) => t.name === "pluginDataSnapshotRows")) {
                const chunks = await source
                  .table("pluginDataSnapshotRows")
                  .where("snapshotId")
                  .anyOf(snapIds)
                  .toArray()
                if (chunks.length > 0) {
                  await siblingDb.table("pluginDataSnapshotRows").bulkPut(chunks)
                }
                await target.pluginDataSnapshotRows.where("snapshotId").anyOf(snapIds).delete()
              }
              await target.pluginDataSnapshots.bulkDelete(snapIds)
            }
          }
          const legacyDirRow = (await target.pluginDexieMeta.get(pluginId)) as
            Record<string, unknown> | undefined
          const tableSchemas = Object.fromEntries(
            nonEmptyTables.map((t) => [t.name, schemas[t.name]])
          )
          const completedAt = Date.now()
          await siblingDb.table("pluginDexieMeta").put({
            ...(legacyDirRow ?? {}),
            pluginId,
            tableNames: nonEmptyTables.map((t) => t.name),
            tableSchemas,
            dexieVersion: 1,
            appliedAt: (legacyDirRow?.appliedAt as number | undefined) ?? completedAt,
            cutoverState: "completed",
            cutoverCompletedAt: completedAt,
          })
          await target.pluginDexieMeta.put({
            ...(legacyDirRow ?? {}),
            pluginId,
            tableNames: nonEmptyTables.map((t) => t.name),
            dexieVersion: 1,
            appliedAt: (legacyDirRow?.appliedAt as number | undefined) ?? completedAt,
            storageBackend: "dedicated-v1",
            dbName: siblingName,
            cutoverCompletedAt: completedAt,
          } as never)
        } finally {
          siblingDb.close()
        }
      }

      await ensureSessionListReady(target)

      await target.accountContentMigrations.put({
        id: "singleton",
        accountId: input.accountId,
        status: "verified",
        completedTables,
        updatedAt: Date.now(),
      })

      const result: TargetDatabaseMigrationResult = {
        stage: "verified",
        sourceDbName,
        targetDbName,
        tables,
      }
      await journal.put({ ...baseRecord, ...result, updatedAt: now })
      return result
    } finally {
      source.close()
      target.close()
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    await journal.put({
      ...baseRecord,
      stage: "failed",
      error: message,
      updatedAt: Date.now(),
    })
    throw error
  } finally {
    if (ownsJournal) journal.close()
  }
}

export async function markTargetDatabaseMigrationCompleted(
  localAccountId: string,
  targetId: string,
  now = Date.now(),
  journal = new TargetDatabaseMigrationJournal()
): Promise<void> {
  try {
    const existing = await journal.get(localAccountId, targetId)
    if (!existing || existing.stage !== "verified") {
      throw new Error("Runtime target migration cannot complete before verification.")
    }
    await journal.put({
      ...existing,
      stage: "completed",
      updatedAt: now,
      error: undefined,
    })
  } finally {
    journal.close()
  }
}

function normalizeBatchSize(batchSize: number | undefined): number {
  if (batchSize === undefined) return DEFAULT_TARGET_MIGRATION_BATCH_SIZE
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new Error("Runtime target migration batch size must be a positive integer.")
  }
  return batchSize
}

async function copyRows(source: Table, target: Table, batchSize: number): Promise<number> {
  let copied = 0
  let afterKey: unknown = undefined
  const isStorageLayout = source.name === "storageLayout"
  while (true) {
    const base =
      afterKey === undefined ? source.orderBy(":id") : source.where(":id").above(afterKey)
    const keys = await base.limit(batchSize).primaryKeys()
    if (keys.length === 0) return copied
    afterKey = keys[keys.length - 1]
    const filteredKeys = isStorageLayout ? keys.filter((k) => k !== "session-list-v241") : keys
    if (filteredKeys.length > 0) {
      const fetched = await source.bulkGet(filteredKeys)
      const outbound = !source.schema.primKey.keyPath
      const rows: unknown[] = []
      const rowKeys: unknown[] = []
      for (let i = 0; i < fetched.length; i += 1) {
        if (fetched[i] === undefined) continue
        rows.push(fetched[i])
        if (outbound) rowKeys.push(filteredKeys[i])
      }
      if (rows.length > 0) {
        if (outbound) {
          await target.bulkPut(rows, rowKeys as never)
        } else {
          await target.bulkPut(rows)
        }
        copied += rows.length
      }
    }
    if (keys.length < batchSize) return copied
  }
}

async function verifyRows(source: Table, target: Table, batchSize: number): Promise<number> {
  let verified = 0
  let afterKey: unknown = undefined
  const isStorageLayout = source.name === "storageLayout"
  while (true) {
    const base =
      afterKey === undefined ? source.orderBy(":id") : source.where(":id").above(afterKey)
    const keys = await base.limit(batchSize).primaryKeys()
    if (keys.length === 0) return verified
    afterKey = keys[keys.length - 1]
    const filteredKeys = isStorageLayout ? keys.filter((k) => k !== "session-list-v241") : keys
    if (filteredKeys.length > 0) {
      const rows = await target.bulkGet(filteredKeys)
      const missingIndex = rows.findIndex((row) => row === undefined)
      if (missingIndex >= 0) {
        throw new Error(
          `Runtime target migration verification failed for table ${source.name}; missing primary key ${String(filteredKeys[missingIndex])}.`
        )
      }
      verified += filteredKeys.length
    }
    if (keys.length < batchSize) return verified
  }
}

/** Rebuild target-local session projections rather than trusting copied readiness. */
function copyableRows(table: Table) {
  return table.name === "storageLayout"
    ? table.filter((row) => row.id !== "session-list-v241")
    : table.toCollection()
}
