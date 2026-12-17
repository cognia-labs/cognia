/**
 * @jest-environment jsdom
 */

import "fake-indexeddb/auto"
import { IDBFactory } from "fake-indexeddb"
import { IndexedDBTransport } from "./indexeddb-transport"
import type { StructuredLogEntry } from "../types"

function makeEntry(
  id: string,
  level: StructuredLogEntry["level"],
  overrides: Partial<StructuredLogEntry> = {}
): StructuredLogEntry {
  return {
    id,
    timestamp: overrides.timestamp ?? new Date().toISOString(),
    level,
    message: `entry ${id}`,
    module: "test",
    runtime: "browser",
    origin: "frontend",
    ...overrides,
  }
}

async function flushAndAwait(transport: IndexedDBTransport): Promise<void> {
  // Force any pending init to complete so the upcoming flush can see this.db.
  await transport.getLogs()
  await transport.flush()
}

beforeEach(() => {
  // Each test gets a fresh in-memory IDB factory so connections from the
  // previous test can't block this one and rows don't bleed across cases.
  // The transport's `init()` reads `window.indexedDB`, so we set both
  // window AND globalThis to the new factory.
  const factory = new IDBFactory()
  ;(globalThis as { indexedDB: IDBFactory }).indexedDB = factory
  ;(window as unknown as { indexedDB: IDBFactory }).indexedDB = factory
})

async function awaitInit(transport: IndexedDBTransport): Promise<void> {
  // Give the constructor's eager `init()` a chance to settle before the
  // tests start logging. The transport doesn't expose initPromise, but the
  // first `getLogs()` call awaits it internally — we piggyback on that.
  await transport.getLogs()
}

describe("IndexedDBTransport persistence", () => {
  it("flushes accepted entries when closed before IndexedDB finishes opening", async () => {
    const transport = new IndexedDBTransport()
    transport.log(makeEntry("early", "info"))
    const closing = transport.close()
    transport.log(makeEntry("late", "info"))
    await closing
    const reader = new IndexedDBTransport()
    try {
      expect((await reader.getLogs()).map((entry) => entry.id)).toEqual(["early"])
    } finally {
      await reader.close()
    }
  })

  it("buffers logs and flushes them to IndexedDB", async () => {
    const transport = new IndexedDBTransport({ bufferSize: 10, flushInterval: 60_000 })
    transport.log(makeEntry("a", "info"))
    transport.log(makeEntry("b", "warn"))
    await flushAndAwait(transport)
    const logs = await transport.getLogs()
    expect(logs.map((e) => e.id).sort()).toEqual(["a", "b"])
    await transport.close()
  })

  it("auto-flushes once the buffer hits its size threshold", async () => {
    const transport = new IndexedDBTransport({ bufferSize: 2, flushInterval: 60_000 })
    // Wait for init to settle before the first log(), otherwise the
    // synchronous auto-flush inside log() races against the open request.
    await awaitInit(transport)
    transport.log(makeEntry("a", "info"))
    transport.log(makeEntry("b", "info")) // hits bufferSize → triggers flush()
    // Let the IDB transaction created by the auto-flush settle.
    await new Promise((r) => setTimeout(r, 20))
    const logs = await transport.getLogs()
    expect(logs.length).toBe(2)
    await transport.close()
  })
})

describe("IndexedDBTransport.getLogs filtering", () => {
  it("filters by level (>= filter level)", async () => {
    const transport = new IndexedDBTransport({ bufferSize: 50, flushInterval: 60_000 })
    transport.log(makeEntry("d", "debug"))
    transport.log(makeEntry("i", "info"))
    transport.log(makeEntry("w", "warn"))
    transport.log(makeEntry("e", "error"))
    await flushAndAwait(transport)
    const warnPlus = await transport.getLogs({ level: "warn" })
    expect(warnPlus.map((l) => l.id).sort()).toEqual(["e", "w"])
    await transport.close()
  })

  it("filters by module + traceId", async () => {
    const transport = new IndexedDBTransport({ bufferSize: 50, flushInterval: 60_000 })
    transport.log(makeEntry("a", "info", { module: "auth", traceId: "t1" }))
    transport.log(makeEntry("b", "info", { module: "auth", traceId: "t2" }))
    transport.log(makeEntry("c", "info", { module: "ui", traceId: "t1" }))
    await flushAndAwait(transport)
    const auth = await transport.getLogs({ module: "auth" })
    expect(auth.map((l) => l.id).sort()).toEqual(["a", "b"])
    const t1 = await transport.getLogs({ traceId: "t1" })
    expect(t1.map((l) => l.id).sort()).toEqual(["a", "c"])
    await transport.close()
  })

  it("filters by message search (case-insensitive)", async () => {
    const transport = new IndexedDBTransport({ bufferSize: 50, flushInterval: 60_000 })
    transport.log(makeEntry("a", "info", { message: "Connection established" }))
    transport.log(makeEntry("b", "info", { message: "Lost connection" }))
    transport.log(makeEntry("c", "info", { message: "Heartbeat ok" }))
    await flushAndAwait(transport)
    const result = await transport.getLogs({ search: "connection" })
    expect(result.map((l) => l.id).sort()).toEqual(["a", "b"])
    await transport.close()
  })

  it("filters by since / until window via the timestamp index", async () => {
    const transport = new IndexedDBTransport({ bufferSize: 50, flushInterval: 60_000 })
    const old = "2024-01-01T00:00:00.000Z"
    const mid = "2025-06-01T00:00:00.000Z"
    const recent = "2026-04-29T00:00:00.000Z"
    transport.log(makeEntry("old", "info", { timestamp: old }))
    transport.log(makeEntry("mid", "info", { timestamp: mid }))
    transport.log(makeEntry("new", "info", { timestamp: recent }))
    await flushAndAwait(transport)

    const since2025 = await transport.getLogs({ since: new Date("2025-01-01T00:00:00Z") })
    expect(since2025.map((l) => l.id).sort()).toEqual(["mid", "new"])

    const window = await transport.getLogs({
      since: new Date("2025-01-01T00:00:00Z"),
      until: new Date("2026-01-01T00:00:00Z"),
    })
    expect(window.map((l) => l.id)).toEqual(["mid"])
    await transport.close()
  })

  it("filters by tags (any-match semantics)", async () => {
    const transport = new IndexedDBTransport({ bufferSize: 50, flushInterval: 60_000 })
    transport.log(makeEntry("a", "info", { tags: ["native", "tauri"] }))
    transport.log(makeEntry("b", "info", { tags: ["frontend"] }))
    transport.log(makeEntry("c", "info"))
    await flushAndAwait(transport)
    const native = await transport.getLogs({ tags: ["native"] })
    expect(native.map((l) => l.id)).toEqual(["a"])
    await transport.close()
  })

  it("respects the limit argument while reading newest-first", async () => {
    const transport = new IndexedDBTransport({ bufferSize: 50, flushInterval: 60_000 })
    for (let i = 0; i < 5; i++) {
      transport.log(
        makeEntry(`e${i}`, "info", {
          timestamp: new Date(2026, 0, i + 1).toISOString(),
        })
      )
    }
    await flushAndAwait(transport)
    const top2 = await transport.getLogs({ limit: 2 })
    expect(top2.map((l) => l.id)).toEqual(["e4", "e3"])
    await transport.close()
  })
})

describe("IndexedDBTransport.getStats", () => {
  it("aggregates totals, level + module breakdown, and oldest/newest timestamps", async () => {
    const transport = new IndexedDBTransport({ bufferSize: 50, flushInterval: 60_000 })
    transport.log(makeEntry("a", "info", { module: "auth", timestamp: "2026-01-01T00:00:00Z" }))
    transport.log(makeEntry("b", "warn", { module: "auth", timestamp: "2026-02-01T00:00:00Z" }))
    transport.log(makeEntry("c", "error", { module: "ui", timestamp: "2026-03-01T00:00:00Z" }))
    await flushAndAwait(transport)
    const stats = await transport.getStats()
    expect(stats.total).toBe(3)
    expect(stats.byLevel).toMatchObject({ info: 1, warn: 1, error: 1 })
    expect(stats.byModule).toEqual({ auth: 2, ui: 1 })
    expect(stats.oldestEntry?.toISOString()).toBe("2026-01-01T00:00:00.000Z")
    expect(stats.newestEntry?.toISOString()).toBe("2026-03-01T00:00:00.000Z")
    await transport.close()
  })
})

describe("IndexedDBTransport.clear / deleteEntries / export", () => {
  it("clear() removes all rows", async () => {
    const transport = new IndexedDBTransport({ bufferSize: 50, flushInterval: 60_000 })
    transport.log(makeEntry("a", "info"))
    transport.log(makeEntry("b", "info"))
    await flushAndAwait(transport)
    expect((await transport.getLogs()).length).toBe(2)
    await transport.clear()
    expect((await transport.getLogs()).length).toBe(0)
    await transport.close()
  })

  it("deleteEntries() removes only the listed ids", async () => {
    const transport = new IndexedDBTransport({ bufferSize: 50, flushInterval: 60_000 })
    transport.log(makeEntry("a", "info"))
    transport.log(makeEntry("b", "info"))
    transport.log(makeEntry("c", "info"))
    await flushAndAwait(transport)
    await transport.deleteEntries(["a", "c"])
    expect((await transport.getLogs()).map((l) => l.id)).toEqual(["b"])
    await transport.close()
  })

  it("export() returns valid JSON of the filtered rows", async () => {
    const transport = new IndexedDBTransport({ bufferSize: 50, flushInterval: 60_000 })
    transport.log(makeEntry("a", "warn"))
    transport.log(makeEntry("b", "info"))
    await flushAndAwait(transport)
    const json = await transport.export({ level: "warn" })
    const parsed = JSON.parse(json) as StructuredLogEntry[]
    expect(parsed.map((l) => l.id)).toEqual(["a"])
    await transport.close()
  })
})

describe("IndexedDBTransport.updateOptions", () => {
  it("merges updates without re-creating the DB", async () => {
    const transport = new IndexedDBTransport({ bufferSize: 50, flushInterval: 60_000 })
    transport.updateOptions({ maxEntries: 5, retentionDays: 1 })
    transport.log(makeEntry("a", "info"))
    await flushAndAwait(transport)
    const logs = await transport.getLogs()
    expect(logs.length).toBe(1)
    await transport.close()
  })
})

describe("IndexedDBTransport span support", () => {
  function indexNames(dbName: string, store: string): Promise<string[]> {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(dbName)
      req.onerror = () => reject(req.error)
      req.onsuccess = () => {
        const db = req.result
        const names = Array.from(db.transaction(store).objectStore(store).indexNames)
        db.close()
        resolve(names)
      }
    })
  }

  it("filters logs by spanId", async () => {
    const transport = new IndexedDBTransport({ bufferSize: 10, flushInterval: 60_000 })
    transport.log(makeEntry("a", "info", { spanId: "span-1" }))
    transport.log(makeEntry("b", "info", { spanId: "span-2" }))
    transport.log(makeEntry("c", "info"))
    await flushAndAwait(transport)
    const logs = await transport.getLogs({ spanId: "span-1" })
    expect(logs.map((l) => l.id)).toEqual(["a"])
    await transport.close()
  })

  it("creates the spanId index on a fresh (v2) database", async () => {
    const transport = new IndexedDBTransport({ bufferSize: 10, flushInterval: 60_000 })
    await awaitInit(transport)
    const names = await indexNames("cognia-logs", "logs")
    expect(names).toContain("spanId")
    await transport.close()
  })

  it("adds the spanId index when upgrading an existing v1 database", async () => {
    // Recreate the original v1 schema (no spanId index).
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open("cognia-logs", 1)
      req.onerror = () => reject(req.error)
      req.onupgradeneeded = () => {
        const db = req.result
        const store = db.createObjectStore("logs", { keyPath: "id" })
        store.createIndex("timestamp", "timestamp", { unique: false })
        store.createIndex("level", "level", { unique: false })
        store.createIndex("module", "module", { unique: false })
        store.createIndex("traceId", "traceId", { unique: false })
      }
      req.onsuccess = () => {
        req.result.close()
        resolve()
      }
    })

    const transport = new IndexedDBTransport({ bufferSize: 10, flushInterval: 60_000 })
    await awaitInit(transport)
    const names = await indexNames("cognia-logs", "logs")
    expect(names).toContain("spanId")
    await transport.close()
  })
})

describe("IndexedDBTransport periodic retention sweep", () => {
  it("re-runs cleanup on the interval while the transport stays open", async () => {
    const transport = new IndexedDBTransport({ bufferSize: 10, flushInterval: 60_000 })
    await awaitInit(transport)

    const cleanupSpy = jest
      .spyOn(transport as unknown as { cleanup: () => Promise<void> }, "cleanup")
      .mockResolvedValue(undefined)

    jest.useFakeTimers()
    try {
      const { CLEANUP_INTERVAL_MS } = await import("./indexeddb-transport")
      // The timer was installed with real timers at init; reinstall it under
      // fake timers via updateOptions → startFlushTimer path is flush-only, so
      // exercise the private starter directly.
      ;(transport as unknown as { startCleanupTimer: () => void }).startCleanupTimer()

      jest.advanceTimersByTime(CLEANUP_INTERVAL_MS)
      expect(cleanupSpy).toHaveBeenCalledTimes(1)
      jest.advanceTimersByTime(CLEANUP_INTERVAL_MS)
      expect(cleanupSpy).toHaveBeenCalledTimes(2)
    } finally {
      jest.useRealTimers()
    }
    cleanupSpy.mockRestore()
    await transport.close()
  })

  it("close() stops the retention sweep", async () => {
    const transport = new IndexedDBTransport({ bufferSize: 10, flushInterval: 60_000 })
    await awaitInit(transport)
    const cleanupSpy = jest
      .spyOn(transport as unknown as { cleanup: () => Promise<void> }, "cleanup")
      .mockResolvedValue(undefined)

    jest.useFakeTimers()
    try {
      const { CLEANUP_INTERVAL_MS } = await import("./indexeddb-transport")
      ;(transport as unknown as { startCleanupTimer: () => void }).startCleanupTimer()
      await transport.close()
      jest.advanceTimersByTime(CLEANUP_INTERVAL_MS * 3)
      expect(cleanupSpy).not.toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
    cleanupSpy.mockRestore()
  })
})

// Audit A09: the store is keyed by entry id. A replayed id used to fail the
// request, abort the whole transaction, and re-queue the batch unchanged, so
// every later flush failed on the same duplicate and no new log was written.
describe("IndexedDBTransport write failures", () => {
  it("stores the new entries of a batch that replays an already stored id", async () => {
    const transport = new IndexedDBTransport({ bufferSize: 100, flushInterval: 60_000 })
    await awaitInit(transport)
    transport.log(makeEntry("old", "info", { message: "first write" }))
    await transport.flush()

    transport.log(makeEntry("old", "info", { message: "replayed copy" }))
    transport.log(makeEntry("new", "warn"))
    await transport.flush()
    await transport.flush()

    const logs = await transport.getLogs()
    expect(logs.map((entry) => entry.id).sort()).toEqual(["new", "old"])
    // The first write wins: a replay never rewrites the stored record.
    expect(logs.find((entry) => entry.id === "old")?.message).toBe("first write")
    expect(transport.getPendingCount()).toBe(0)
    expect(transport.getHealth()).toMatchObject({ status: "healthy", droppedEntries: 0 })
    await transport.close()
  })

  it("drops only an entry that cannot be stored, not the batch beside it", async () => {
    const transport = new IndexedDBTransport({ bufferSize: 100, flushInterval: 60_000 })
    await awaitInit(transport)
    // No key for the `id` keyPath: `add` throws DataError synchronously.
    transport.log({ ...makeEntry("bad", "info"), id: undefined as unknown as string })
    transport.log(makeEntry("good", "info"))
    await transport.flush()

    expect((await transport.getLogs()).map((entry) => entry.id)).toEqual(["good"])
    expect(transport.getHealth()).toMatchObject({
      droppedEntries: 1,
      droppedByReason: { "entry-rejected": 1 },
    })
    await transport.close()
  })

  it("gives up on a batch the database keeps refusing, then writes the next one", async () => {
    const transport = new IndexedDBTransport({ bufferSize: 100, flushInterval: 60_000 })
    await awaitInit(transport)
    const db = (transport as unknown as { db: IDBDatabase }).db
    const realTransaction = db.transaction.bind(db)
    let failing = true
    const spy = jest.spyOn(db, "transaction").mockImplementation(((
      ...args: Parameters<IDBDatabase["transaction"]>
    ) => {
      if (failing) throw new DOMException("quota", "QuotaExceededError")
      return realTransaction(...args)
    }) as IDBDatabase["transaction"])
    try {
      transport.log(makeEntry("doomed", "info"))
      for (let attempt = 1; attempt < 3; attempt += 1) {
        await transport.flush()
        expect(transport.getPendingCount()).toBe(1)
      }
      await transport.flush()
      expect(transport.getPendingCount()).toBe(0)
      expect(transport.getHealth()).toMatchObject({
        status: "degraded",
        droppedByReason: { "ship-failed": 1 },
      })

      failing = false
      transport.log(makeEntry("next", "info"))
      await transport.flush()
      expect((await transport.getLogs()).map((entry) => entry.id)).toEqual(["next"])
      expect(transport.getHealth().status).toBe("healthy")
    } finally {
      spy.mockRestore()
      await transport.close()
    }
  })

  it("bounds the in-memory buffer while the database is unavailable", async () => {
    ;(window as unknown as { indexedDB?: IDBFactory }).indexedDB = undefined
    const { MAX_BUFFERED_ENTRIES } = await import("./indexeddb-transport")
    const transport = new IndexedDBTransport({ bufferSize: Number.MAX_SAFE_INTEGER })
    for (let index = 0; index < MAX_BUFFERED_ENTRIES + 3; index += 1) {
      transport.log(makeEntry(`e${index}`, "info"))
    }
    expect(transport.getPendingCount()).toBe(MAX_BUFFERED_ENTRIES)
    expect(transport.getHealth()).toMatchObject({
      droppedEntries: 3,
      droppedByReason: { "overflow-evicted": 3 },
    })
    await transport.close()
  })

  it("flushes error and fatal entries immediately even before bufferSize is reached", async () => {
    const transport = new IndexedDBTransport({ bufferSize: 50, flushInterval: 60_000 })
    await awaitInit(transport)
    transport.log(makeEntry("err-1", "error", { code: "sync.failed", stack: "Error: boom" }))
    await new Promise((r) => setTimeout(r, 20))
    const byCode = await transport.getLogs({ search: "sync.failed" })
    expect(byCode.map((e) => e.id)).toEqual(["err-1"])
    const byStack = await transport.getLogs({ search: "boom" })
    expect(byStack.map((e) => e.id)).toEqual(["err-1"])
    await transport.close()
  })

  it("reports degraded health without unhandled rejection when IndexedDB fails to open", async () => {
    const originalOpen = globalThis.indexedDB.open.bind(globalThis.indexedDB)
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    jest.spyOn(globalThis.indexedDB, "open").mockImplementationOnce(() => {
      const req = {
        error: new DOMException("blocked", "SecurityError"),
        onerror: null as null | (() => void),
        onsuccess: null as null | (() => void),
        onupgradeneeded: null as null | (() => void),
      }
      queueMicrotask(() => req.onerror?.())
      return req as unknown as IDBOpenDBRequest
    })
    const transport = new IndexedDBTransport({ bufferSize: 10, flushInterval: 60_000 })
    try {
      await new Promise((r) => setTimeout(r, 20))
      expect(transport.getHealth().status).toBe("degraded")
      expect(transport.getHealth().lastError).toContain("blocked")
    } finally {
      errSpy.mockRestore()
      ;(globalThis.indexedDB as { open: typeof originalOpen }).open = originalOpen
      await transport.close()
    }
  })

  it("cleanup() counts remaining entries only after age-pruning so fresh logs are not evicted", async () => {
    const transport = new IndexedDBTransport({
      bufferSize: 50,
      flushInterval: 60_000,
      retentionDays: 7,
      maxEntries: 5,
    })
    await awaitInit(transport)

    const expiredTs = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString()
    const freshBase = Date.now() - 60_000
    for (let i = 0; i < 3; i++) {
      transport.log(makeEntry(`expired-${i}`, "info", { timestamp: expiredTs }))
    }
    for (let i = 0; i < 4; i++) {
      transport.log(
        makeEntry(`fresh-${i}`, "info", { timestamp: new Date(freshBase + i * 1000).toISOString() })
      )
    }
    await transport.flush()
    // 3 expired + 4 fresh = 7 total (> maxEntries=5), but after age-pruning only 4 remain (<= 5).
    await (transport as unknown as { cleanup: () => Promise<void> }).cleanup()

    const remaining = await transport.getLogs()
    expect(remaining.map((e) => e.id).sort()).toEqual(["fresh-0", "fresh-1", "fresh-2", "fresh-3"])
    await transport.close()
  })

  it("serializes concurrent error flushes so one outage does not trip MAX_FLUSH_ATTEMPTS immediately", async () => {
    const transport = new IndexedDBTransport({ bufferSize: 100, flushInterval: 60_000 })
    await awaitInit(transport)
    const db = (transport as unknown as { db: IDBDatabase }).db
    const spy = jest.spyOn(db, "transaction").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError")
    })
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    try {
      // Three error logs in the same tick trigger three flush() calls; they
      // must share one inFlightFlush attempt rather than tripping attempt 3.
      transport.log(makeEntry("e1", "error"))
      transport.log(makeEntry("e2", "error"))
      transport.log(makeEntry("e3", "error"))
      await transport.flush()

      expect(transport.getHealth().retryCount).toBe(1)
      expect(transport.getHealth().droppedEntries).toBe(0)
      expect(transport.getPendingCount()).toBe(3)
    } finally {
      spy.mockRestore()
      errSpy.mockRestore()
      await transport.close()
    }
  })

  it("closes cleanly when close() runs before indexedDB.open() resolves and flushes boot errors on open", async () => {
    // 1. Boot-buffered error flushes immediately on open (no 60s wait).
    const bootTransport = new IndexedDBTransport({ bufferSize: 100, flushInterval: 60_000 })
    bootTransport.log(makeEntry("boot-err", "error"))
    await new Promise((r) => setTimeout(r, 30))
    const persisted = await bootTransport.getLogs()
    expect(persisted.map((e) => e.id)).toEqual(["boot-err"])
    await bootTransport.close()

    // 2. close() while open() is still pending closes the DB and leaves no active timers.
    const racing = new IndexedDBTransport({ bufferSize: 100, flushInterval: 60_000 })
    await racing.close()
    expect((racing as unknown as { db: IDBDatabase | null }).db).toBeNull()
    expect((racing as unknown as { flushTimer: unknown }).flushTimer).toBeNull()
    expect((racing as unknown as { cleanupTimer: unknown }).cleanupTimer).toBeNull()
  })
})
