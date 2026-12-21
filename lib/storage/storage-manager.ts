// Aggregates per-table row counts + bounded-sample size estimates into a
// `StorageStats` payload, surfaces health rules ("you're over 90% — clean up"),
// and provides a cross-table wipe used by the Maintenance tab's "Delete all
// data" button.
//
// `buildBreakdown()` counts every table first and skips empty stores without
// opening a cursor or touching WebCrypto. Media uses size index keys only. Other non-empty tables sample at most
// `STATS_SAMPLE_LIMIT` rows via bounded `table.limit(N).toArray()` (parallel
// decryption instead of serial `.each()` cursor spin) and extrapolate to the
// full row count. Breakdown results are cached in memory for 60s per active
// database and invalidated on cleanup, wipe, restore, or database switch.

import Dexie from "dexie"
import { activeDatabaseName, getDb, onActiveDatabaseChange } from "@/lib/db/schema"
import {
  deletePluginDatabasesForMain,
  listPluginDatabaseNamesForMain,
} from "@/lib/db/plugin-databases"
import { invalidateBuiltInSeedState } from "@/lib/db/seed"
import { getNativeVectorStoreSize } from "@cognia/vector/store"
import {
  categoryForTable,
  CATEGORY_INFO,
  defaultDisplayName,
  tablesForCategory,
} from "./category-info"
import type {
  StorageCategory,
  StorageCategoryInfo,
  StorageHealth,
  StorageIssue,
  StorageQuotaSnapshot,
  StorageRecommendation,
  StorageStats,
} from "./types"

const HEALTH_WARNING_PERCENT = 75
const HEALTH_CRITICAL_PERCENT = 90
const STATS_SAMPLE_LIMIT = 32
const STATS_CACHE_TTL_MS = 60_000

interface CachedBreakdownSnapshot {
  databaseName: string
  expiresAt: number
  byCategory: StorageCategoryInfo[]
  indexedDBBytes: number
  vectorBytes: number
}

let cachedBreakdown: CachedBreakdownSnapshot | null = null

/** Clear the cached Dexie breakdown snapshot (called after cleanup, wipe, or restore). */
export function invalidateStorageStatsCache(): void {
  cachedBreakdown = null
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
    return (json?.length ?? 0) + binaryBytes
  } catch {
    return 0
  }
}

async function estimateTableFootprint(
  table: ReturnType<typeof getDb>["tables"][number]
): Promise<{ count: number; bytes: number; incomplete?: boolean }> {
  if (table.name === "messageMedia") {
    // Original bytes are optional. Both indexes are maintained by IndexedDB,
    // so measuring large attachments never deserializes their blobs.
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
      return { count, bytes, incomplete: measured !== count }
    })
  }
  const count = await table.count()
  if (count <= 0) return { count: 0, bytes: 0 }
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
  const bytes =
    count <= sample.length ? sampleBytes : Math.round((sampleBytes / sample.length) * count)
  return { count, bytes }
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
      const footprint = await estimateTableFootprint(table)
      if (footprint.incomplete) bucket.incomplete = true
      bucket.itemCount += footprint.count
      bucket.totalSize += footprint.bytes
    } catch {
      bucket.incomplete = true
    }
    if (!bucket.sources.includes(table.name)) {
      bucket.sources.push(table.name)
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
          const footprint = await estimateTableFootprint(table)
          if (footprint.incomplete) otherBucket.incomplete = true
          otherBucket.itemCount += footprint.count
          otherBucket.totalSize += footprint.bytes
          if (!otherBucket.sources.includes(table.name)) {
            otherBucket.sources.push(table.name)
          }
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

  return Array.from(buckets.values()).sort((a, b) => b.totalSize - a.totalSize)
}

function computeHealth(stats: StorageStats): StorageHealth {
  const issues: StorageIssue[] = []
  const recommendations: StorageRecommendation[] = []
  const usagePercent = stats.total.usagePercent

  let status: StorageHealth["status"] = stats.total.quota > 0 ? "healthy" : "unknown"
  if (status !== "unknown" && usagePercent >= HEALTH_CRITICAL_PERCENT) {
    status = "critical"
    issues.push({
      severity: "high",
      message: `Storage is ${usagePercent.toFixed(1)}% full`,
      suggestedAction: "Clear unused data or export and remove old conversations.",
    })
  } else if (status !== "unknown" && usagePercent >= HEALTH_WARNING_PERCENT) {
    status = "warning"
    issues.push({
      severity: "medium",
      message: `Storage is ${usagePercent.toFixed(1)}% full`,
      suggestedAction: "Consider cleaning up older items soon.",
    })
  }

  // Recommend cleanup for the top non-system category over 5 MB.
  for (const cat of stats.byCategory) {
    if (cat.category === "settings" || cat.category === "system") continue
    if (cat.totalSize < 5 * 1024 * 1024) continue
    recommendations.push({
      action: `Clean up ${defaultDisplayName(cat.category).toLowerCase()}`,
      description: `${cat.itemCount} rows, ${formatBytes(cat.totalSize)}.`,
      category: cat.category,
      estimatedSavings: Math.floor(cat.totalSize * 0.5),
    })
    if (recommendations.length >= 3) break
  }

  return { status, usagePercent, issues, recommendations }
}

export interface StorageStatsOptions {
  /** Bypass the 60s in-memory Dexie breakdown cache. */
  force?: boolean
}

export class StorageManagerImpl {
  formatBytes = formatBytes

  invalidateCache(): void {
    invalidateStorageStatsCache()
  }

  async getStats(options: StorageStatsOptions = {}): Promise<StorageStats> {
    const now = Date.now()
    const dbName = activeDatabaseName()
    const useCache =
      !options.force &&
      cachedBreakdown !== null &&
      cachedBreakdown.databaseName === dbName &&
      now < cachedBreakdown.expiresAt

    let byCategory: StorageCategoryInfo[]
    let indexedDBBytes: number
    let total: StorageQuotaSnapshot

    if (useCache && cachedBreakdown) {
      total = await readQuota()
      byCategory = cloneCategories(cachedBreakdown.byCategory)
      indexedDBBytes = cachedBreakdown.indexedDBBytes
    } else {
      let vectorBytes: number
      ;[total, byCategory, vectorBytes] = await Promise.all([
        readQuota(),
        buildBreakdown(),
        getNativeVectorStoreSize(),
      ])
      // IDB usage excludes the native vector store — it lives in a separate
      // sqlite file in the Tauri data dir, not inside IndexedDB.
      indexedDBBytes = byCategory.reduce<number>((sum, cat) => sum + cat.totalSize, 0)

      if (vectorBytes > 0) {
        const vectorBucket = byCategory.find((c) => c.category === "vector")
        if (vectorBucket) {
          vectorBucket.totalSize = vectorBytes
          vectorBucket.itemCount = 1
          vectorBucket.sources = ["vectors.sqlite"]
        } else {
          byCategory.push({
            category: "vector",
            displayName: defaultDisplayName("vector"),
            itemCount: 1,
            totalSize: vectorBytes,
            sources: ["vectors.sqlite"],
          })
        }
        byCategory.sort((a, b) => b.totalSize - a.totalSize)
      }

      if (activeDatabaseName() === dbName) {
        cachedBreakdown = {
          databaseName: dbName,
          expiresAt: Date.now() + STATS_CACHE_TTL_MS,
          byCategory: cloneCategories(byCategory),
          indexedDBBytes,
          vectorBytes,
        }
      }
    }

    const localStorageBytes = readLocalStorageBytes()

    return {
      total,
      byCategory,
      localStorage: { used: localStorageBytes },
      indexedDB: { used: indexedDBBytes },
      generatedAt: Date.now(),
    }
  }

  async getHealth(stats?: StorageStats): Promise<StorageHealth> {
    return computeHealth(stats ?? (await this.getStats()))
  }

  async clearAllCogniaData(): Promise<void> {
    const db = getDb()
    await db.transaction("rw", db.tables, async () => {
      for (const table of db.tables) {
        try {
          await table.clear()
        } catch {
          // Continue with the remaining tables.
        }
      }
    })
    await deletePluginDatabasesForMain(db.name)
    invalidateStorageStatsCache()
    await invalidateBuiltInSeedState(db)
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
  computeHealth,
  estimateRowSize,
  invalidateStorageStatsCache,
}
