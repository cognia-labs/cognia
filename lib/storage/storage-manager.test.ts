/** @jest-environment jsdom */
jest.mock("@cognia/vector/embedding", () => {
  throw new Error("Measuring vector storage must not load embedding providers")
})

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import Dexie from "dexie"
import { StorageManager, __TESTING__ } from "./storage-manager"
import { appendBackupHistory } from "@/lib/db/backup-history"
import { getDb } from "@/lib/db/schema"

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  await restoreDb()
  StorageManager.invalidateCache()
  // Drain localStorage so per-test state doesn't bleed between cases.
  if (typeof localStorage !== "undefined") localStorage.clear()
})

describe("StorageManager.formatBytes", () => {
  it("returns 0 B for non-positive / non-finite input", () => {
    expect(StorageManager.formatBytes(0)).toBe("0 B")
    expect(StorageManager.formatBytes(-5)).toBe("0 B")
    expect(StorageManager.formatBytes(Number.NaN)).toBe("0 B")
  })

  it("formats bytes / KB / MB / GB", () => {
    expect(StorageManager.formatBytes(512)).toBe("512 B")
    expect(StorageManager.formatBytes(2048)).toBe("2.0 KB")
    expect(StorageManager.formatBytes(2 * 1024 * 1024)).toBe("2.0 MB")
    expect(StorageManager.formatBytes(3 * 1024 * 1024 * 1024)).toBe("3.00 GB")
  })
})

describe("StorageManager.getStats", () => {
  it("returns one bucket per category, including zero-row ones", async () => {
    // After `whenSeeded` the built-in characters/skills/teams are populated,
    // so `byCategory` contains both seeded and empty buckets. We assert the
    // shape (every category present) rather than that everything is zero.
    const stats = await StorageManager.getStats()
    const categoryKeys = stats.byCategory.map((c) => c.category)
    expect(categoryKeys).toContain("settings")
    expect(categoryKeys).toContain("character")
    expect(categoryKeys).toContain("skill")
    expect(stats.localStorage.used).toBe(0)
  })

  it("clearAllCogniaData zeroes every category", async () => {
    await StorageManager.clearAllCogniaData()
    const stats = await StorageManager.getStats()
    expect(stats.byCategory.every((cat) => cat.itemCount === 0)).toBe(true)
    expect(stats.indexedDB.used).toBe(0)
  })

  it("counts rows and bytes for tables under their mapped category", async () => {
    await appendBackupHistory({
      completedAt: 1,
      type: "manual",
      success: true,
      encryption: "none",
      filename: "x.cbk",
    })
    const stats = await StorageManager.getStats()
    const bucket = stats.byCategory.find((c) => c.category === "backupHistory")
    expect(bucket?.itemCount).toBe(1)
    expect(bucket?.totalSize).toBeGreaterThan(0)
    expect(stats.indexedDB.used).toBeGreaterThan(0)
  })

  it("aggregates localStorage size", async () => {
    localStorage.setItem("hello", "world")
    const stats = await StorageManager.getStats()
    expect(stats.localStorage.used).toBeGreaterThan(0)
  })
})

describe("StorageManager.getHealth", () => {
  it("derives health from a supplied snapshot without another database walk", async () => {
    const stats = await StorageManager.getStats()
    const read = jest
      .spyOn(StorageManager, "getStats")
      .mockRejectedValue(new Error("unexpected read"))
    try {
      await expect(StorageManager.getHealth(stats)).resolves.toEqual(
        __TESTING__.computeHealth(stats)
      )
      expect(read).not.toHaveBeenCalled()
    } finally {
      read.mockRestore()
    }
  })

  it("still reads fresh stats for standalone health calls", async () => {
    const stats = await StorageManager.getStats()
    const read = jest.spyOn(StorageManager, "getStats").mockResolvedValue(stats)
    try {
      await expect(StorageManager.getHealth()).resolves.toEqual(__TESTING__.computeHealth(stats))
      expect(read).toHaveBeenCalledTimes(1)
    } finally {
      read.mockRestore()
    }
  })

  it("returns unknown when quota is unavailable", async () => {
    const health = await StorageManager.getHealth()
    expect(health.status).toBe("unknown")
    expect(health.issues).toEqual([])
  })

  it("flags warning between 75% and 90%", () => {
    const health = __TESTING__.computeHealth({
      total: { used: 800, quota: 1000, usagePercent: 80 },
      byCategory: [],
      localStorage: { used: 0 },
      indexedDB: { used: 800 },
      generatedAt: 0,
    })
    expect(health.status).toBe("warning")
    expect(health.issues[0].severity).toBe("medium")
  })

  it("flags critical at or over 90%", () => {
    const health = __TESTING__.computeHealth({
      total: { used: 950, quota: 1000, usagePercent: 95 },
      byCategory: [],
      localStorage: { used: 0 },
      indexedDB: { used: 950 },
      generatedAt: 0,
    })
    expect(health.status).toBe("critical")
    expect(health.issues[0].severity).toBe("high")
  })

  it("recommends cleanup for non-system categories over 5MB", () => {
    const health = __TESTING__.computeHealth({
      total: { used: 0, quota: 0, usagePercent: 0 },
      byCategory: [
        {
          category: "chat",
          displayName: "Messages",
          itemCount: 100,
          totalSize: 8 * 1024 * 1024,
          sources: ["messages"],
        },
        {
          category: "settings",
          displayName: "Settings",
          itemCount: 1,
          totalSize: 10 * 1024 * 1024,
          sources: ["settings"],
        },
      ],
      localStorage: { used: 0 },
      indexedDB: { used: 0 },
      generatedAt: 0,
    })
    expect(health.recommendations).toHaveLength(1)
    expect(health.recommendations[0].category).toBe("chat")
    expect(health.recommendations[0].estimatedSavings).toBe(Math.floor(8 * 1024 * 1024 * 0.5))
  })
})

describe("StorageManager.clearAllCogniaData", () => {
  it("empties every Dexie table", async () => {
    await appendBackupHistory({
      completedAt: 1,
      type: "manual",
      success: true,
      encryption: "none",
    })
    await StorageManager.clearAllCogniaData()
    const stats = await StorageManager.getStats()
    expect(stats.byCategory.every((c) => c.itemCount === 0)).toBe(true)
  })
})

describe("readLocalStorageBytes", () => {
  it("survives a full localStorage iteration", () => {
    expect(__TESTING__.readLocalStorageBytes()).toBe(0)
    localStorage.setItem("a", "x")
    expect(__TESTING__.readLocalStorageBytes()).toBeGreaterThan(0)
  })

  it("returns 0 when localStorage iteration throws (sandbox protection)", () => {
    const fakeStorage = {
      get length() {
        throw new Error("blocked")
      },
      key: () => null,
      getItem: () => null,
    }
    const original = globalThis.localStorage
    Object.defineProperty(globalThis, "localStorage", {
      value: fakeStorage,
      configurable: true,
      writable: true,
    })
    try {
      expect(__TESTING__.readLocalStorageBytes()).toBe(0)
    } finally {
      Object.defineProperty(globalThis, "localStorage", {
        value: original,
        configurable: true,
        writable: true,
      })
    }
  })

  it("skips entries with a null key", () => {
    const fakeStorage = {
      length: 1,
      key: () => null,
      getItem: () => "ignored",
    }
    const original = globalThis.localStorage
    Object.defineProperty(globalThis, "localStorage", {
      value: fakeStorage,
      configurable: true,
      writable: true,
    })
    try {
      expect(__TESTING__.readLocalStorageBytes()).toBe(0)
    } finally {
      Object.defineProperty(globalThis, "localStorage", {
        value: original,
        configurable: true,
        writable: true,
      })
    }
  })

  it("counts a key whose getItem returns null as zero-length value", () => {
    const fakeStorage = {
      length: 1,
      key: () => "k",
      getItem: () => null,
    }
    const original = globalThis.localStorage
    Object.defineProperty(globalThis, "localStorage", {
      value: fakeStorage,
      configurable: true,
      writable: true,
    })
    try {
      // Just the 1-char key, value defaults to "" — so total = (1 + 0) * 2 = 2.
      expect(__TESTING__.readLocalStorageBytes()).toBe(2)
    } finally {
      Object.defineProperty(globalThis, "localStorage", {
        value: original,
        configurable: true,
        writable: true,
      })
    }
  })
})

describe("readQuota fallbacks (storage-manager.ts:36-44)", () => {
  it("returns zeroes when navigator is undefined", async () => {
    const originalNav = globalThis.navigator
    Object.defineProperty(globalThis, "navigator", {
      value: undefined,
      configurable: true,
      writable: true,
    })
    try {
      // getStats reads quota internally; assert the snapshot is zeroed.
      const stats = await StorageManager.getStats()
      expect(stats.total).toEqual({ used: 0, quota: 0, usagePercent: 0 })
    } finally {
      Object.defineProperty(globalThis, "navigator", {
        value: originalNav,
        configurable: true,
        writable: true,
      })
    }
  })

  it("returns zeroes when navigator.storage.estimate throws", async () => {
    const originalNav = globalThis.navigator
    Object.defineProperty(globalThis, "navigator", {
      value: {
        storage: {
          estimate: jest.fn(() => Promise.reject(new Error("estimate blocked"))),
        },
      },
      configurable: true,
      writable: true,
    })
    try {
      const stats = await StorageManager.getStats()
      expect(stats.total).toEqual({ used: 0, quota: 0, usagePercent: 0 })
    } finally {
      Object.defineProperty(globalThis, "navigator", {
        value: originalNav,
        configurable: true,
        writable: true,
      })
    }
  })

  it("computes usagePercent when estimate returns numeric usage + quota", async () => {
    const originalNav = globalThis.navigator
    Object.defineProperty(globalThis, "navigator", {
      value: {
        storage: {
          estimate: jest.fn(() => Promise.resolve({ usage: 250, quota: 1000 })),
        },
      },
      configurable: true,
      writable: true,
    })
    try {
      const stats = await StorageManager.getStats()
      expect(stats.total.used).toBe(250)
      expect(stats.total.quota).toBe(1000)
      expect(stats.total.usagePercent).toBeCloseTo(25)
    } finally {
      Object.defineProperty(globalThis, "navigator", {
        value: originalNav,
        configurable: true,
        writable: true,
      })
    }
  })

  it.each([
    [250, 1000, 25],
    [5000, 100, 100],
    [0, 100, 0],
    [50, 0, 0],
    [-50, 100, 0],
  ])("computes bounded quota percentage for usage=%s quota=%s", async (usage, quota, expected) => {
    const originalNav = globalThis.navigator
    Object.defineProperty(globalThis, "navigator", {
      value: {
        storage: {
          estimate: jest.fn(() => Promise.resolve({ usage, quota })),
        },
      },
      configurable: true,
      writable: true,
    })
    try {
      const stats = await StorageManager.getStats()
      expect(stats.total.usagePercent).toBe(expected)
    } finally {
      Object.defineProperty(globalThis, "navigator", {
        value: originalNav,
        configurable: true,
        writable: true,
      })
    }
  })
})

describe("buildBreakdown table-read errors", () => {
  it("skips a table whose count/sample read rejects without crashing the breakdown", async () => {
    await appendBackupHistory({
      completedAt: 1,
      type: "manual",
      success: true,
      encryption: "none",
    })
    const db = getDb()
    const table = db.tables.find((t) => t.name === "backupHistory")
    if (!table) throw new Error("backupHistory table missing")
    const spy = jest
      .spyOn(table, "count")
      .mockRejectedValueOnce(new Error("simulated read failure"))

    const stats = await StorageManager.getStats({ force: true })
    const bucket = stats.byCategory.find((c) => c.category === "backupHistory")
    expect(bucket?.incomplete).toBe(true)
    expect(bucket?.itemCount).toBe(0)
    spy.mockRestore()
  })

  it("estimateRowSize returns 0 for a circular row that JSON.stringify rejects", async () => {
    const db = getDb()
    const table = db.tables.find((t) => t.name === "backupHistory")
    if (!table) throw new Error("backupHistory table missing")
    const cyclic: Record<string, unknown> = { id: "c1", completedAt: 1 }
    cyclic.self = cyclic
    const countSpy = jest.spyOn(table, "count").mockResolvedValueOnce(1)
    const limitSpy = jest.spyOn(table, "limit").mockReturnValueOnce({
      toArray: () => Dexie.Promise.resolve([cyclic]),
    } as never)
    const stats = await StorageManager.getStats({ force: true })
    const bucket = stats.byCategory.find((c) => c.category === "backupHistory")
    // 1 row counted, but bytes==0 because JSON.stringify threw on the cycle.
    expect(bucket?.itemCount).toBe(1)
    expect(bucket?.totalSize).toBe(0)
    countSpy.mockRestore()
    limitSpy.mockRestore()
  })
})

describe("sampling and TTL cache", () => {
  it("sums indexed media sizes including a large original in the middle", async () => {
    const db = getDb()
    await db.messageMedia.bulkPut(
      Array.from({ length: 64 }, (_, i) => ({
        hash: String(100 + i),
        createdAt: i,
        byteSize: i < 32 ? 1024 : 1048576,
        originalByteSize: i === 29 ? 123456 : undefined,
      })) as never
    )
    const stats = await StorageManager.getStats({ force: true })
    expect(stats.byCategory.find((c) => c.category === "chat")?.totalSize).toBe(
      32 * (1024 + 1048576) + 123456
    )
  })

  it("retains item counts for media missing declared sizes", async () => {
    await getDb().messageMedia.put({ hash: "legacy", createdAt: 1 } as never)
    const stats = await StorageManager.getStats({ force: true })
    expect(stats.byCategory.find((c) => c.category === "chat")).toMatchObject({
      incomplete: true,
      itemCount: 1,
    })
  })

  it("samples at most STATS_SAMPLE_LIMIT rows and scales bytes to total count", async () => {
    const db = getDb()
    const rows = Array.from({ length: 60 }, (_, i) => ({
      id: `m-${i}`,
      sessionId: "s1",
      role: "user",
      parts: [{ type: "text", text: "hello world ".repeat(20) }],
      createdAt: i + 1,
    }))
    await db.messages.bulkPut(rows as never)
    const table = db.tables.find((t) => t.name === "messages")!
    const limitSpy = jest.spyOn(table, "limit")
    const toArraySpy = jest.spyOn(table, "toArray")

    const stats = await StorageManager.getStats({ force: true })
    const chatBucket = stats.byCategory.find((c) => c.category === "chat")
    expect(chatBucket?.itemCount).toBeGreaterThanOrEqual(60)
    expect(chatBucket?.totalSize).toBeGreaterThanOrEqual(60 * 200)
    expect(limitSpy).toHaveBeenCalledWith(__TESTING__.STATS_SAMPLE_LIMIT / 2)
    expect(toArraySpy).not.toHaveBeenCalled()
    limitSpy.mockRestore()
    toArraySpy.mockRestore()
  })

  it("caches breakdown across repeated calls within TTL and invalidates on demand", async () => {
    const db = getDb()
    const table = db.tables.find((t) => t.name === "backupHistory")!
    const countSpy = jest.spyOn(table, "count")

    await StorageManager.getStats()
    expect(countSpy).toHaveBeenCalledTimes(1)

    await StorageManager.getStats()
    expect(countSpy).toHaveBeenCalledTimes(1)

    StorageManager.invalidateCache()
    await StorageManager.getStats()
    expect(countSpy).toHaveBeenCalledTimes(2)

    await StorageManager.getStats({ force: true })
    expect(countSpy).toHaveBeenCalledTimes(3)
    countSpy.mockRestore()
  })
})

describe("clearAllCogniaData table-clear failures (storage-manager.ts:180-181)", () => {
  it("continues when one table.clear() rejects mid-transaction", async () => {
    const db = getDb()
    const table = db.tables.find((t) => t.name === "backupHistory")
    if (!table) throw new Error("backupHistory table missing")
    const spy = jest
      .spyOn(table, "clear")
      .mockRejectedValueOnce(new Error("simulated clear failure"))

    // Should swallow the per-table failure and still resolve.
    await expect(StorageManager.clearAllCogniaData()).resolves.toBeUndefined()
    spy.mockRestore()
  })
})

describe("row size estimation", () => {
  it("believes a row that declares its own byte count", async () => {
    // JSON.stringify turns a Blob into `{}`, so a 25 MiB sprite atlas measured
    // that way reported about two bytes: the largest thing on disk was the one
    // the breakdown claimed was empty. The rows carrying binaries are exactly
    // the ones that record `totalBytes`, and that number is the honest one.
    const db = getDb()
    await db.petSpritePacks.put({
      id: "sp_1",
      displayName: "Blobby",
      createdAt: 1,
      totalBytes: 25 * 1024 * 1024,
      spritesheet: new Blob([new Uint8Array(8)]),
    } as never)

    const stats = await StorageManager.getStats()
    const pet = stats.byCategory.find((row) => row.category === "pet")
    expect(pet).toBeDefined()
    expect(pet!.totalSize).toBeGreaterThanOrEqual(25 * 1024 * 1024)
  })

  it("still falls back to serialization for a row with no declared size", async () => {
    await getDb().petCharacterBindings.put({ characterId: "c1", updatedAt: 1 } as never)
    const stats = await StorageManager.getStats()
    const pet = stats.byCategory.find((row) => row.category === "pet")
    expect(pet!.totalSize).toBeGreaterThan(0)
  })
})

it("walks tables with cursors rather than materializing arrays", async () => {
  const table = getDb().tables.find((entry) => entry.name === "backupHistory")!
  const spy = jest.spyOn(table, "toArray").mockRejectedValue(new Error("unbounded read"))
  await getDb().backupHistory.put({ id: "cursor-row", completedAt: 1 } as never)
  try {
    const stats = await StorageManager.getStats()
    expect(stats.byCategory.find((bucket) => bucket.category === "backupHistory")?.itemCount).toBe(
      1
    )
    expect(spy).not.toHaveBeenCalled()
  } finally {
    spy.mockRestore()
  }
})

it("counts nested Blob, ArrayBuffer and typed-array bytes", () => {
  expect(
    __TESTING__.estimateRowSize({
      nested: [new Blob([new Uint8Array(4096)]), new ArrayBuffer(2048), new Uint16Array(512)],
    })
  ).toBeGreaterThanOrEqual(7168)
})
