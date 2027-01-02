// Aggregates per-table row counts + bounded-sample size estimates into a
// `StorageStats` payload, and grades how full the origin is.
//
// `buildBreakdown()` counts every table first and skips empty stores without
// opening a cursor or touching WebCrypto. Media uses size index keys only. Other non-empty tables sample at most
// `STATS_SAMPLE_LIMIT` rows via bounded `table.limit(N).toArray()` (parallel
// decryption instead of serial `.each()` cursor spin) and extrapolate to the
// full row count, which is an estimate: rows between the sampled ends may be
// larger or smaller. Breakdown results are cached in memory for 60s per active
// database and invalidated on cleanup, restore, or database switch.

import Dexie from "dexie"
import { activeDatabaseName, getDb, onActiveDatabaseChange } from "@/lib/db/schema"
import { listPluginDatabaseNamesForMain } from "@/lib/db/plugin-databases"
import { getNativeVectorStoreSize } from "@cognia/vector/store"
import { categoryForTable, CATEGORY_INFO, tablesForCategory } from "./category-info"
import type {
  StorageCategory,
  StorageCategoryInfo,
  StorageHealth,
  StorageQuotaSnapshot,
  StorageStats,
} from "./types"

const HEALTH_WARNING_PERCENT = 75
const HEALTH_CRITICAL_PERCENT = 90
const STATS_SAMPLE_LIMIT = 32
const STATS_CACHE_TTL_MS = 60_000

interface BreakdownSnapshot {
  databaseName: string
  measuredAt: number
  byCategory: StorageCategoryInfo[]
  indexedDBBytes: number
}

let cachedBreakdown: BreakdownSnapshot | null = null
/** Moves on every invalidation, so a walk that started before it is not cached. */
let cacheGeneration = 0

/** Clear the cached Dexie breakdown snapshot (called after cleanup or restore). */
export function invalidateStorageStatsCache(): void {
  cachedBreakdown = null
  cacheGeneration += 1
}

onActiveDatabaseChange(() => {
  invalidateStorageStatsCache()
})

function cloneCategories(categories: readonly StorageCategoryInfo[]): StorageCategoryInfo[] {
  return categories.map((cat) => ({ ...cat, sources: [...cat.sources] }))
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B"
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

async function readQuota(): Promise<StorageQuotaSnapshot> {
  if (typeof navigator === "undefined" || !navigator.storage?.estimate) {
    return { used: 0, quota: 0, usagePercent: 0 }
  }
  try {
    const est = await navigator.storage.estimate()
    const used = est.usage ?? 0
    const quota = est.quota ?? 0
    const usagePercent = quota > 0 ? Math.max(0, Math.min(100, (used / quota) * 100)) : 0
    return { used, quota, usagePercent }
  } catch {
    return { used: 0, quota: 0, usagePercent: 0 }
  }
}

function readLocalStorageBytes(): number {
  if (typeof localStorage === "undefined") return 0
  let total = 0
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)
      if (!key) continue
      const value = localStorage.getItem(key) ?? ""
      // UTF-16: each code unit is 2 bytes — matches Cognia's estimate.
      total += (key.length + value.length) * 2
    }
  } catch {
    // Some sandboxes throw on full localStorage iteration; fall through.
  }
  return total
}

const utf8 = new TextEncoder()

/** Bytes a row takes, close enough to compare tables: its JSON as UTF-8 plus its binaries. */
export function estimateRowSize(row: unknown): number {
  // A row that declares its own footprint is telling the truth about bytes
  // JSON cannot see. `JSON.stringify` turns a Blob into `{}`, so a 25 MiB
  // sprite atlas measured this way reported about two bytes, and the largest
  // thing on disk was the one the breakdown claimed was empty.
  if (row && typeof row === "object" && "totalBytes" in row) {
    const declared = (row as { totalBytes?: unknown }).totalBytes
    if (typeof declared === "number" && Number.isFinite(declared) && declared >= 0) {
      return declared
    }
  }
  if (row && typeof row === "object" && "byteSize" in row) {
    const declared = (row as { byteSize?: unknown }).byteSize
    if (typeof declared === "number" && Number.isFinite(declared) && declared >= 0) {
      const original = (row as { originalByteSize?: unknown }).originalByteSize
      const extra =
        typeof original === "number" && Number.isFinite(original) && original >= 0 ? original : 0
      return declared + extra
    }
  }
  try {
    let binaryBytes = 0
    const json = JSON.stringify(row, (_key, value: unknown) => {
      if (typeof Blob !== "undefined" && value instanceof Blob) {
        binaryBytes += value.size
        return null
      }
      if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
        binaryBytes += value.byteLength
        return null
      }
      return value
    })
    return (json ? utf8.encode(json).length : 0) + binaryBytes
  } catch {
    return 0
  }
}

interface TableFootprint {
  count: number
  bytes: number
  /** Extrapolated from a sample. */
  estimated?: boolean
  /** Part of the table could not be measured. */
  incomplete?: boolean
}

async function estimateTableFootprint(
  table: ReturnType<typeof getDb>["tables"][number]
): Promise<TableFootprint> {
  if (table.name === "messageMedia") {
    // IndexedDB maintains these indexes, so measuring large attachments never
    // deserializes their blobs. Original bytes are optional.
    return table.db.transaction("r", table, async () => {
      const count = await table.count()
      if (!count) return { count, bytes: 0 }
      let bytes = 0
      let measured = 0
      await table.orderBy("byteSize").eachKey((key) => {
        bytes += Number(key)
        measured++
      })
      await table.orderBy("originalByteSize").eachKey((key) => {
        bytes += Number(key)
      })
      // Rows stored before thumbnails were sized take the average of the others.
      let thumbBytes = 0
      let thumbsMeasured = 0
      await table.orderBy("thumbByteSize").eachKey((key) => {
        thumbBytes += Number(key)
        thumbsMeasured++
      })
      const unsized = count - thumbsMeasured
      bytes += thumbBytes
      if (unsized && thumbsMeasured) bytes += Math.round((thumbBytes / thumbsMeasured) * unsized)
      return { count, bytes, incomplete: measured !== count, estimated: unsized > 0 }
    })
  }
  const count = await table.count()
  if (count <= 0) return { count: 0, bytes: 0 }
  // The parent pack already counts every frame, including split directories.
  if (table.name === "petMediaPackFiles") return { count, bytes: 0 }
  if (table.name === "petMediaPacks" || table.name === "petSpritePacks") {
    const index =
      table.name === "petMediaPacks"
        ? "[createdAt+id+displayName+totalBytes]"
        : "[createdAt+id+displayName+totalBytes+description+spriteVersionNumber]"
    let bytes = 0
    let measured = 0
    await table.orderBy(index).eachKey((key) => {
      bytes += (key as [number, string, string, number])[3]
      measured++
    })
    // Older atlases without all catalog fields are absent from the compound index.
    if (measured === count) return { count, bytes }
  }
  const half = STATS_SAMPLE_LIMIT / 2
  const sample =
    count <= STATS_SAMPLE_LIMIT
      ? await table.limit(STATS_SAMPLE_LIMIT).toArray()
      : (
          await Promise.all([table.limit(half).toArray(), table.reverse().limit(half).toArray()])
        ).flat()
  if (sample.length === 0) return { count, bytes: 0 }
  let sampleBytes = 0
  for (const row of sample) {
    sampleBytes += estimateRowSize(row)
  }
  if (count <= sample.length) return { count, bytes: sampleBytes }
  return {
    count,
    bytes: Math.round((sampleBytes / sample.length) * count),
    estimated: true,
  }
}

function addFootprint(bucket: StorageCategoryInfo, table: string, footprint: TableFootprint) {
  bucket.itemCount += footprint.count
  bucket.totalSize += footprint.bytes
  if (footprint.estimated) bucket.estimated = true
  if (footprint.incomplete) bucket.incomplete = true
  if (!bucket.sources.includes(table)) bucket.sources.push(table)
}

async function buildBreakdown(): Promise<StorageCategoryInfo[]> {
  const db = getDb()
  const buckets = new Map<StorageCategory, StorageCategoryInfo>()
  const runtimeTableNames = db.tables.map((table) => table.name)

  // Seed every known category so the breakdown lists zero-row buckets too.
  for (const [key, descriptor] of Object.entries(CATEGORY_INFO)) {
    const category = key as StorageCategory
    buckets.set(category, {
      category,
      displayName: descriptor.defaultName,
      itemCount: 0,
      totalSize: 0,
      sources: tablesForCategory(category, runtimeTableNames),
    })
  }

  for (const table of db.tables) {
    const category = categoryForTable(table.name)
    const bucket = buckets.get(category)
    if (!bucket) continue

    try {
      addFootprint(bucket, table.name, await estimateTableFootprint(table))
    } catch {
      addFootprint(bucket, table.name, { count: 0, bytes: 0, incomplete: true })
    }
  }

  // Include per-plugin sibling IndexedDB footprints in the "other" bucket so
  // Settings → Storage stays accurate after plugin tables move out of CogniaDB.
  const otherBucket = buckets.get("other")
  if (otherBucket) {
    const pluginDbNames = await listPluginDatabaseNamesForMain(db.name)
    for (const pluginDbName of pluginDbNames) {
      if (!(await Dexie.exists(pluginDbName))) continue
      const probe = new Dexie(pluginDbName)
      probe.on("versionchange", () => probe.close())
      try {
        await probe.open()
        for (const table of probe.tables) {
          if (
            !table.name.includes(":") &&
            table.name !== "pluginDataSnapshots" &&
            table.name !== "pluginDataSnapshotRows"
          )
            continue
          addFootprint(otherBucket, table.name, await estimateTableFootprint(table))
        }
      } catch {
        otherBucket.incomplete = true
      } finally {
        try {
          probe.close()
        } catch {
          // ignore
        }
      }
    }
  }

  await measureVectorStore(buckets.get("vector"))
  return Array.from(buckets.values()).sort((a, b) => b.totalSize - a.totalSize)
}

/** The native vector store is a sqlite file in the app data directory, not in IndexedDB. */
async function measureVectorStore(bucket: StorageCategoryInfo | undefined): Promise<void> {
  if (!bucket) return
  try {
    const bytes = await getNativeVectorStoreSize()
    if (!bytes) return
    bucket.totalSize = bytes
    bucket.itemCount = 1
    bucket.sources = ["vectors.sqlite"]
  } catch {
    bucket.incomplete = true
  }
}

/** Grade how full the origin is. Wording and next steps are the UI's. */
export function gradeStorageHealth({ quota, usagePercent }: StorageQuotaSnapshot): StorageHealth {
  if (quota <= 0) return { status: "unknown", usagePercent }
  if (usagePercent >= HEALTH_CRITICAL_PERCENT) return { status: "critical", usagePercent }
  if (usagePercent >= HEALTH_WARNING_PERCENT) return { status: "warning", usagePercent }
  return { status: "healthy", usagePercent }
}

export interface StorageStatsOptions {
  /** Bypass the 60s in-memory Dexie breakdown cache. */
  force?: boolean
}

async function measureBreakdown(databaseName: string): Promise<BreakdownSnapshot> {
  const generation = cacheGeneration
  const measuredAt = Date.now()
  const byCategory = await buildBreakdown()
  const snapshot: BreakdownSnapshot = {
    databaseName,
    measuredAt,
    byCategory,
    indexedDBBytes: byCategory.reduce(
      (sum, bucket) => (bucket.category === "vector" ? sum : sum + bucket.totalSize),
      0
    ),
  }
  // A cleanup or a database switch during the walk already made it stale.
  if (generation === cacheGeneration && activeDatabaseName() === databaseName)
    cachedBreakdown = snapshot
  return snapshot
}

export class StorageManagerImpl {
  formatBytes = formatBytes

  invalidateCache(): void {
    invalidateStorageStatsCache()
  }

  async getStats(options: StorageStatsOptions = {}): Promise<StorageStats> {
    const databaseName = activeDatabaseName()
    const cached = cachedBreakdown
    const fresh =
      !options.force &&
      cached !== null &&
      cached.databaseName === databaseName &&
      Date.now() < cached.measuredAt + STATS_CACHE_TTL_MS
    const [total, snapshot] = await Promise.all([
      readQuota(),
      fresh ? cached : measureBreakdown(databaseName),
    ])
    return {
      total,
      byCategory: cloneCategories(snapshot.byCategory),
      localStorage: { used: readLocalStorageBytes() },
      indexedDB: { used: snapshot.indexedDBBytes },
      generatedAt: snapshot.measuredAt,
    }
  }

  /** Reads the quota only, so it is cheap enough for startup. */
  async getHealth(): Promise<StorageHealth> {
    return gradeStorageHealth(await readQuota())
  }
}

export const StorageManager = new StorageManagerImpl()

export const __TESTING__ = {
  HEALTH_WARNING_PERCENT,
  HEALTH_CRITICAL_PERCENT,
  STATS_SAMPLE_LIMIT,
  STATS_CACHE_TTL_MS,
  formatBytes,
  readLocalStorageBytes,
  estimateRowSize,
  invalidateStorageStatsCache,
}
