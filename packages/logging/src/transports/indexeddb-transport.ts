/**
 * IndexedDB Transport
 * Persists logs to IndexedDB with async batching and automatic cleanup
 */

import { getOriginalConsoleMethod } from "../console-bridge-state"
import type { StructuredLogEntry, Transport, LogFilter, LogStats, LogLevel } from "../types"
import { LEVEL_PRIORITY } from "../types"
import {
  recordDrop,
  type LogDropCounts,
  type LogDropReason,
  type TransportHealthSnapshot,
} from "../types/transport"

const DB_NAME = "cognia-logs"
// v2 adds the `spanId` index for span-chain queries.
const DB_VERSION = 2
const STORE_NAME = "logs"
const BROADCAST_CHANNEL_NAME = "cognia-logs-updates"
const consoleApi = globalThis.console

/**
 * IndexedDB transport options
 */
export interface IndexedDBTransportOptions {
  /** Maximum entries to store */
  maxEntries?: number
  /** Buffer size before flush */
  bufferSize?: number
  /** Flush interval in milliseconds */
  flushInterval?: number
  /** Days to keep logs */
  retentionDays?: number
}

const DEFAULT_OPTIONS: IndexedDBTransportOptions = {
  maxEntries: 10000,
  bufferSize: 50,
  flushInterval: 1000,
  retentionDays: 7,
}

/** How often the retention sweep re-runs while the app stays open. Cleanup
 * used to run only on init/settings-save, so a long-lived session never
 * pruned and the store could grow far past the retention policy. */
export const CLEANUP_INTERVAL_MS = 30 * 60 * 1000

/**
 * Consecutive failed write transactions a batch survives before it is dropped
 * as `ship-failed`. Re-queueing a batch forever (quota exhausted, a broken
 * store) only grew the buffer and repeated the same failure every flush.
 */
export const MAX_FLUSH_ATTEMPTS = 3

/**
 * Entries the transport holds in memory while the database is not writable
 * (still opening, unavailable, or failing). Beyond this the oldest make way.
 */
export const MAX_BUFFERED_ENTRIES = 5_000

/**
 * IndexedDB transport implementation
 */
export class IndexedDBTransport implements Transport {
  name = "indexeddb"
  private options: IndexedDBTransportOptions
  private db: IDBDatabase | null = null
  private buffer: StructuredLogEntry[] = []
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private cleanupTimer: ReturnType<typeof setInterval> | null = null
  private initPromise: Promise<void> | null = null
  private inFlightFlush: Promise<void> | null = null
  private closed = false
  private broadcastChannel: BroadcastChannel | null = null
  private consecutiveFailures = 0
  private droppedEntries = 0
  private droppedByReason: LogDropCounts = {}
  private lastSuccessAt: string | undefined
  private lastFailureAt: string | undefined
  private lastError: string | undefined

  constructor(options?: IndexedDBTransportOptions) {
    this.options = { ...DEFAULT_OPTIONS, ...options }
    // Attach a rejection handler so a broken/restricted IndexedDB store never
    // produces an unhandled Promise rejection before the first read awaits it.
    this.initPromise = this.init().catch(() => undefined)
    if (typeof window !== "undefined" && typeof BroadcastChannel !== "undefined") {
      try {
        this.broadcastChannel = new BroadcastChannel(BROADCAST_CHANNEL_NAME)
      } catch {
        // BroadcastChannel not supported
      }
    }
  }

  /**
   * Initialize IndexedDB
   */
  private async init(): Promise<void> {
    if (typeof window === "undefined" || !window.indexedDB) {
      return
    }

    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION)

      request.onerror = () => {
        const message = request.error?.message ?? String(request.error ?? "IndexedDB open failed")
        this.lastFailureAt = new Date().toISOString()
        this.lastError = message
        getOriginalConsoleMethod(consoleApi, "error")("Failed to open log database:", request.error)
        reject(request.error)
      }

      request.onsuccess = () => {
        // close() awaits init and needs this connection to flush accepted logs.
        this.db = request.result
        if (this.closed) {
          resolve()
          return
        }
        this.startFlushTimer()
        void this.cleanup()
        this.startCleanupTimer()
        if (this.buffer.length > 0) {
          void this.flush()
        }
        resolve()
      }

      request.onupgradeneeded = (event) => {
        const target = event.target as IDBOpenDBRequest
        const db = target.result

        let store: IDBObjectStore
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          store = db.createObjectStore(STORE_NAME, { keyPath: "id" })
          store.createIndex("timestamp", "timestamp", { unique: false })
          store.createIndex("level", "level", { unique: false })
          store.createIndex("module", "module", { unique: false })
          store.createIndex("traceId", "traceId", { unique: false })
        } else {
          // Upgrading an existing store: reuse the version-change transaction.
          store = target.transaction!.objectStore(STORE_NAME)
        }

        // v2: span-chain index (guard so re-runs / fresh creates are idempotent).
        if (!store.indexNames.contains("spanId")) {
          store.createIndex("spanId", "spanId", { unique: false })
        }
      }
    })
  }

  /**
   * Start flush timer
   */
  private startFlushTimer(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer)
    }
    this.flushTimer = setInterval(() => {
      this.flush()
    }, this.options.flushInterval)
  }

  /**
   * Start the periodic retention sweep so a long-running session keeps
   * honoring retentionDays / maxEntries (init-only cleanup never re-fires).
   */
  private startCleanupTimer(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer)
    }
    this.cleanupTimer = setInterval(() => {
      this.cleanup()
    }, CLEANUP_INTERVAL_MS)
  }

  /**
   * Update transport options (e.g. retention settings) at runtime
   */
  updateOptions(options: Partial<IndexedDBTransportOptions>): void {
    this.options = { ...this.options, ...options }
    if (this.closed) return
    if (options.flushInterval) {
      this.startFlushTimer()
    }
    if (options.retentionDays || options.maxEntries) {
      void this.cleanup()
    }
  }

  /**
   * Log entry to buffer
   */
  log(entry: StructuredLogEntry): void {
    if (this.closed) return
    if (this.buffer.length >= MAX_BUFFERED_ENTRIES) {
      this.buffer.shift()
      this.recordDropped("overflow-evicted", 1)
    }
    this.buffer.push(entry)

    if (
      this.buffer.length >= (this.options.bufferSize || 50) ||
      entry.level === "error" ||
      entry.level === "fatal"
    ) {
      void this.flush()
    }
  }

  /**
   * Flush buffer to IndexedDB.
   *
   * Serialized through `inFlightFlush` so overlapping `error`/`fatal` writes
   * cannot race transactions or multiply `consecutiveFailures`.
   *
   * The store is keyed by entry `id`, and a log entry is immutable, so a write
   * of an id that is already stored (a replayed span, a re-sent spool row) is
   * an idempotent no-op: the first write wins. It used to fail the request,
   * abort the whole transaction, and put the batch back in front of the
   * buffer, so every later flush failed on the same duplicate and no new log
   * was ever written again (audit A09). One entry that cannot be stored at all
   * (not structured-cloneable, no key) is dropped on its own instead of taking
   * its batch down with it.
   */
  flush(): Promise<void> {
    if (this.inFlightFlush) {
      return this.inFlightFlush
    }
    if (!this.db || this.buffer.length === 0) {
      return Promise.resolve()
    }
    const run = this.drainFlush().finally(() => {
      if (this.inFlightFlush === run) {
        this.inFlightFlush = null
      }
    })
    this.inFlightFlush = run
    return run
  }

  private async drainFlush(): Promise<void> {
    while (this.db && this.buffer.length > 0) {
      const entries = [...this.buffer]
      this.buffer = []
      let rejected = 0

      try {
        const transaction = this.db.transaction(STORE_NAME, "readwrite")
        const store = transaction.objectStore(STORE_NAME)
        const settled = new Promise<void>((resolve, reject) => {
          transaction.oncomplete = () => resolve()
          transaction.onerror = () => reject(transaction.error)
          transaction.onabort = () => reject(transaction.error ?? new Error("log write aborted"))
        })

        for (const entry of entries) {
          let request: IDBRequest
          try {
            request = store.add(entry)
          } catch {
            // DataCloneError / DataError: this entry can never be stored.
            rejected += 1
            continue
          }
          request.onerror = (event) => {
            if (request.error?.name !== "ConstraintError") return
            // Already stored under this id: keep the stored record, and stop
            // the error from aborting the transaction for its neighbours.
            event.preventDefault()
            event.stopPropagation()
          }
        }

        await settled

        this.recordDropped("entry-rejected", rejected)
        this.consecutiveFailures = 0
        this.lastSuccessAt = new Date().toISOString()
        this.lastError = undefined

        // Notify listeners about new logs
        if (this.broadcastChannel) {
          try {
            this.broadcastChannel.postMessage({ type: "logs-flushed", count: entries.length })
          } catch {
            // Ignore broadcast errors
          }
        }
      } catch (error) {
        getOriginalConsoleMethod(consoleApi, "error")("Failed to flush logs:", error)
        this.consecutiveFailures += 1
        this.lastFailureAt = new Date().toISOString()
        this.lastError = error instanceof Error ? error.message : String(error)
        if (this.consecutiveFailures >= MAX_FLUSH_ATTEMPTS) {
          // The database keeps refusing the batch; holding it only repeats the
          // failure and grows memory. It is lost, and said so.
          this.consecutiveFailures = 0
          this.recordDropped("ship-failed", entries.length)
          return
        }
        // Re-add to buffer on failure, within the in-memory bound.
        this.buffer.unshift(...entries)
        const overflow = this.buffer.length - MAX_BUFFERED_ENTRIES
        if (overflow > 0) {
          this.buffer.splice(0, overflow)
          this.recordDropped("overflow-evicted", overflow)
        }
        return
      }
    }
  }

  getPendingCount(): number {
    return this.buffer.length
  }

  getHealth(): TransportHealthSnapshot {
    return {
      transport: this.name,
      status: this.lastError ? "degraded" : "healthy",
      queueDepth: this.buffer.length,
      retryCount: this.consecutiveFailures,
      droppedEntries: this.droppedEntries,
      droppedByReason: { ...this.droppedByReason },
      lastSuccessAt: this.lastSuccessAt,
      lastFailureAt: this.lastFailureAt,
      lastError: this.lastError,
      updatedAt: new Date().toISOString(),
    }
  }

  /** The only way this transport loses entries, so total and reasons agree. */
  private recordDropped(reason: LogDropReason, count: number): void {
    if (!Number.isFinite(count) || count <= 0) return
    this.droppedEntries += count
    recordDrop(this.droppedByReason, reason, count)
  }

  /**
   * Cleanup old entries
   */
  private async cleanup(): Promise<void> {
    if (!this.db) return

    const cutoff = Date.now() - (this.options.retentionDays || 7) * 24 * 60 * 60 * 1000
    const cutoffDate = new Date(cutoff).toISOString()
    const maxEntries = this.options.maxEntries || 10000

    try {
      const transaction = this.db.transaction(STORE_NAME, "readwrite")
      const store = transaction.objectStore(STORE_NAME)
      const index = store.index("timestamp")
      const range = IDBKeyRange.upperBound(cutoffDate)
      const settled = new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve()
        transaction.onerror = () => reject(transaction.error)
        transaction.onabort = () => reject(transaction.error ?? new Error("log cleanup aborted"))
      })

      const request = index.openCursor(range)
      request.onsuccess = (event) => {
        const cursor = (event.target as IDBRequest<IDBCursorWithValue | null>).result
        if (cursor) {
          cursor.delete()
          cursor.continue()
          return
        }

        // Count only after age-pruning finishes so expired entries never push
        // the pre-deletion count over `maxEntries` and evict fresh logs.
        const countRequest = store.count()
        countRequest.onsuccess = () => {
          const count = countRequest.result
          if (count > maxEntries) {
            const deleteCount = count - maxEntries
            const oldestRequest = index.openCursor()
            let deleted = 0

            oldestRequest.onsuccess = (oldestEvent) => {
              const oldestCursor = (oldestEvent.target as IDBRequest<IDBCursorWithValue | null>)
                .result
              if (oldestCursor && deleted < deleteCount) {
                oldestCursor.delete()
                deleted++
                oldestCursor.continue()
              }
            }
          }
        }
      }

      await settled
    } catch (error) {
      getOriginalConsoleMethod(consoleApi, "error")("Failed to cleanup logs:", error)
    }
  }

  /**
   * Get logs with filtering
   */
  async getLogs(filter?: LogFilter): Promise<StructuredLogEntry[]> {
    await this.initPromise
    if (!this.db) return []

    return new Promise((resolve, reject) => {
      try {
        const transaction = this.db!.transaction(STORE_NAME, "readonly")
        const store = transaction.objectStore(STORE_NAME)
        const logs: StructuredLogEntry[] = []

        // Use index-based range query when time filters are provided
        const timestampIndex = store.index("timestamp")
        let range: IDBKeyRange | null = null

        if (filter?.since && filter?.until) {
          range = IDBKeyRange.bound(filter.since.toISOString(), filter.until.toISOString())
        } else if (filter?.since) {
          range = IDBKeyRange.lowerBound(filter.since.toISOString())
        } else if (filter?.until) {
          range = IDBKeyRange.upperBound(filter.until.toISOString())
        }

        const request = timestampIndex.openCursor(range, "prev")

        request.onsuccess = (event) => {
          const cursor = (event.target as IDBRequest).result
          if (cursor) {
            const entry = cursor.value as StructuredLogEntry

            // Apply remaining filters (level, module, traceId, search, tags)
            if (this.matchesFilter(entry, filter)) {
              logs.push(entry)
            }

            // Check limit
            if (filter?.limit && logs.length >= filter.limit) {
              resolve(logs)
              return
            }

            cursor.continue()
          } else {
            resolve(logs)
          }
        }

        request.onerror = () => reject(request.error)
      } catch (error) {
        reject(error)
      }
    })
  }

  /**
   * Check if entry matches filter
   */
  private matchesFilter(entry: StructuredLogEntry, filter?: LogFilter): boolean {
    if (!filter) return true

    if (filter.level && LEVEL_PRIORITY[entry.level] < LEVEL_PRIORITY[filter.level]) {
      return false
    }

    if (filter.module && entry.module !== filter.module) {
      return false
    }

    if (filter.traceId && entry.traceId !== filter.traceId) {
      return false
    }

    if (filter.spanId && entry.spanId !== filter.spanId) {
      return false
    }

    if (filter.since && new Date(entry.timestamp) < filter.since) {
      return false
    }

    if (filter.until && new Date(entry.timestamp) > filter.until) {
      return false
    }

    if (filter.search) {
      const searchLower = filter.search.toLowerCase()
      const matchesMessage = entry.message.toLowerCase().includes(searchLower)
      const matchesModule = entry.module.toLowerCase().includes(searchLower)
      const matchesCode = Boolean(entry.code?.toLowerCase().includes(searchLower))
      const matchesTrace = Boolean(entry.traceId?.toLowerCase().includes(searchLower))
      const matchesStack = Boolean(entry.stack?.toLowerCase().includes(searchLower))
      if (!matchesMessage && !matchesModule && !matchesCode && !matchesTrace && !matchesStack) {
        return false
      }
    }

    if (filter.tags && filter.tags.length > 0) {
      if (!entry.tags || !filter.tags.some((tag) => entry.tags!.includes(tag))) {
        return false
      }
    }

    return true
  }

  /**
   * Get log statistics
   */
  async getStats(): Promise<LogStats> {
    await this.initPromise
    if (!this.db) {
      return { total: 0, byLevel: {} as Record<LogLevel, number>, byModule: {} }
    }

    return new Promise((resolve, reject) => {
      try {
        const transaction = this.db!.transaction(STORE_NAME, "readonly")
        const store = transaction.objectStore(STORE_NAME)

        const stats: LogStats = {
          total: 0,
          byLevel: {} as Record<LogLevel, number>,
          byModule: {},
        }

        const request = store.openCursor()

        request.onsuccess = (event) => {
          const cursor = (event.target as IDBRequest).result
          if (cursor) {
            const entry = cursor.value as StructuredLogEntry
            stats.total++

            stats.byLevel[entry.level] = (stats.byLevel[entry.level] || 0) + 1
            stats.byModule[entry.module] = (stats.byModule[entry.module] || 0) + 1

            const entryDate = new Date(entry.timestamp)
            if (!stats.oldestEntry || entryDate < stats.oldestEntry) {
              stats.oldestEntry = entryDate
            }
            if (!stats.newestEntry || entryDate > stats.newestEntry) {
              stats.newestEntry = entryDate
            }

            cursor.continue()
          } else {
            resolve(stats)
          }
        }

        request.onerror = () => reject(request.error)
      } catch (error) {
        reject(error)
      }
    })
  }

  /**
   * Clear all logs
   */
  async clear(): Promise<void> {
    await this.initPromise
    if (!this.db) return

    return new Promise((resolve, reject) => {
      try {
        const transaction = this.db!.transaction(STORE_NAME, "readwrite")
        const store = transaction.objectStore(STORE_NAME)
        const request = store.clear()

        request.onsuccess = () => resolve()
        request.onerror = () => reject(request.error)
      } catch (error) {
        reject(error)
      }
    })
  }

  async deleteEntries(ids: string[]): Promise<void> {
    await this.initPromise
    if (!this.db || ids.length === 0) return

    return new Promise((resolve, reject) => {
      try {
        const transaction = this.db!.transaction(STORE_NAME, "readwrite")
        const store = transaction.objectStore(STORE_NAME)

        for (const id of ids) {
          store.delete(id)
        }

        transaction.oncomplete = () => resolve()
        transaction.onerror = () => reject(transaction.error)
      } catch (error) {
        reject(error)
      }
    })
  }

  /**
   * Export logs as JSON
   */
  async export(filter?: LogFilter): Promise<string> {
    const logs = await this.getLogs(filter)
    return JSON.stringify(logs, null, 2)
  }

  /**
   * Close transport
   */
  async close(): Promise<void> {
    this.closed = true

    if (this.flushTimer) {
      clearInterval(this.flushTimer)
      this.flushTimer = null
    }

    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = null
    }

    if (this.initPromise) {
      await this.initPromise
    }

    if (this.inFlightFlush) {
      await this.inFlightFlush
    }

    await this.flush()

    if (this.broadcastChannel) {
      this.broadcastChannel.close()
      this.broadcastChannel = null
    }

    if (this.db) {
      this.db.close()
      this.db = null
    }
  }

  /**
   * Subscribe to log update notifications via BroadcastChannel.
   * Returns an unsubscribe function.
   */
  static onLogsUpdated(callback: (count: number) => void): () => void {
    if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") {
      return () => {}
    }
    try {
      const channel = new BroadcastChannel(BROADCAST_CHANNEL_NAME)
      const handler = (event: MessageEvent) => {
        if (event.data?.type === "logs-flushed") {
          callback(event.data.count)
        }
      }
      channel.addEventListener("message", handler)
      return () => {
        channel.removeEventListener("message", handler)
        channel.close()
      }
    } catch {
      return () => {}
    }
  }
}

/**
 * Create IndexedDB transport
 */
export function createIndexedDBTransport(options?: IndexedDBTransportOptions): IndexedDBTransport {
  return new IndexedDBTransport(options)
}
