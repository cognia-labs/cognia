/** @jest-environment jsdom */
jest.mock("@cognia/vector/embedding", () => {
  throw new Error("Measuring vector storage must not load embedding providers")
})

const vectorSize = jest.fn(async (): Promise<number | null> => null)
jest.mock("@cognia/vector/store", () => ({ getNativeVectorStoreSize: () => vectorSize() }))

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import Dexie from "dexie"
import {
  StorageManager,
  __TESTING__,
  gradeStorageHealth,
  invalidateStorageStatsCache,
} from "./storage-manager"
import { appendBackupHistory } from "@/lib/db/backup-history"
import { getPetMediaPackInfo } from "@/lib/db/pet-media-packs"
import { addPetSpritePack } from "@/lib/db/pet-sprite-packs"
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
  it("grades the quota without walking the database", async () => {
    const count = jest.spyOn(getDb().tables[0]!, "count")
    try {
      expect(await StorageManager.getHealth()).toEqual({ status: "unknown", usagePercent: 0 })
      expect(count).not.toHaveBeenCalled()
    } finally {
      count.mockRestore()
    }
  })

  it.each([
    [0, 0, "unknown"],
    [1000, 74.9, "healthy"],
    [1000, 75, "warning"],
    [1000, 90, "critical"],
  ] as const)("quota %s at %s%% is %s", (quota, usagePercent, status) => {
    expect(gradeStorageHealth({ used: 1, quota, usagePercent })).toEqual({ status, usagePercent })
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
        thumbByteSize: i % 2 ? 300 : 0,
      })) as never
    )
    const stats = await StorageManager.getStats({ force: true })
    const chat = stats.byCategory.find((c) => c.category === "chat")
    expect(chat?.totalSize).toBe(32 * (1024 + 1048576) + 123456 + 32 * 300)
    expect(chat?.estimated).toBeFalsy()
  })

  it("estimates the thumbnails of media stored before they were sized", async () => {
    await getDb().messageMedia.bulkPut([
      { hash: "a", createdAt: 1, byteSize: 1000, thumbByteSize: 400 },
      { hash: "b", createdAt: 2, byteSize: 1000, thumbByteSize: 200 },
      { hash: "c", createdAt: 3, byteSize: 1000 },
    ] as never)
    const stats = await StorageManager.getStats({ force: true })
    expect(stats.byCategory.find((c) => c.category === "chat")).toMatchObject({
      totalSize: 3000 + 600 + 300,
      estimated: true,
    })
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
    expect(chatBucket?.estimated).toBe(true)
    // Read in full, so its size is not an extrapolation.
    expect(stats.byCategory.find((c) => c.category === "backupHistory")?.estimated).toBeUndefined()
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

describe("snapshot freshness", () => {
  const backups = async (options?: { force?: boolean }) => {
    const stats = await StorageManager.getStats(options)
    return {
      count: stats.byCategory.find((c) => c.category === "backupHistory")!.itemCount,
      generatedAt: stats.generatedAt,
    }
  }
  const addBackup = () =>
    appendBackupHistory({ completedAt: 1, type: "manual", success: true, encryption: "none" })

  it("dates a cached answer by when it was measured, and a forced one by now", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000)
    try {
      expect(await backups()).toEqual({ count: 0, generatedAt: 1_000 })
      await addBackup()
      now.mockReturnValue(2_000)
      expect(await backups()).toEqual({ count: 0, generatedAt: 1_000 })
      expect(await backups({ force: true })).toEqual({ count: 1, generatedAt: 2_000 })
    } finally {
      now.mockRestore()
    }
  })

  it("does not cache a walk that a cleanup overtook", async () => {
    const table = getDb().tables.find((entry) => entry.name === "backupHistory")!
    const count = table.count.bind(table)
    const spy = jest.spyOn(table, "count").mockImplementationOnce((async () => {
      const before = await count()
      await addBackup()
      invalidateStorageStatsCache()
      return before
    }) as never)
    try {
      expect((await backups()).count).toBe(0)
      expect((await backups()).count).toBe(1)
    } finally {
      spy.mockRestore()
    }
  })

  it("answers from the snapshot it started with when the cache is dropped meanwhile", async () => {
    await backups()
    const pending = backups()
    invalidateStorageStatsCache()
    await expect(pending).resolves.toMatchObject({ count: 0 })
  })
})

describe("the native vector store", () => {
  const vector = async () =>
    (await StorageManager.getStats({ force: true })).byCategory.find(
      (c) => c.category === "vector"
    )!

  it("adds its file size outside the IndexedDB total", async () => {
    vectorSize.mockResolvedValueOnce(4096)
    const stats = await StorageManager.getStats({ force: true })
    const bucket = stats.byCategory.find((c) => c.category === "vector")!
    expect(bucket).toMatchObject({ totalSize: 4096, sources: ["vectors.sqlite"] })
    expect(stats.indexedDB.used).toBe(
      stats.byCategory.reduce((sum, c) => sum + c.totalSize, 0) - 4096
    )
  })

  it("tells an unreadable store from one that is not there", async () => {
    vectorSize.mockRejectedValueOnce(new Error("store failed to open"))
    expect((await vector()).incomplete).toBe(true)
    expect((await vector()).incomplete).toBeUndefined()
  })
})

describe("row size estimation", () => {
  it("counts pet bytes once before and after splitting a pack without loading the artwork", async () => {
    const db = getDb()
    const petStats = async () =>
      (await StorageManager.getStats({ force: true })).byCategory.find(
        (bucket) => bucket.category === "pet"
      )!
    const before = await petStats()
    const paths = ["idle/1.webp", "wave/1.webp"]
    await db.petMediaPacks.add({
      id: "mp_measure",
      displayName: "Test",
      createdAt: 1,
      totalBytes: 256,
      entries: paths.map((path) => ({ path, blob: new Blob([new Uint8Array(128)]) })),
      manifest: {
        version: 1,
        displayName: "Test",
        source: "dsh-frames",
        width: 64,
        height: 64,
        clips: { idle: { kind: "frames", frames: paths, frameMs: 42, loop: true } },
        states: { idle: ["idle"] },
        ambient: [],
      },
    })
    await addPetSpritePack({
      id: "atlas",
      displayName: "Atlas",
      description: "Test",
      spriteVersionNumber: 2,
      spritesheet: new Blob([new Uint8Array(512)], { type: "image/webp" }),
    })
    const artworkRead = jest.fn((value) => value)
    const tables = [db.petMediaPacks, db.petMediaPackFiles, db.petSpritePacks]
    const measure = async () => {
      tables.forEach((table) => table.hook("reading", artworkRead))
      try {
        return await petStats()
      } finally {
        tables.forEach((table) => table.hook("reading").unsubscribe(artworkRead))
      }
    }
    const inline = await measure()
    expect(inline.totalSize - before.totalSize).toBe(768)
    await getPetMediaPackInfo("mp_measure")
    const split = await measure()
    expect(split.itemCount - inline.itemCount).toBe(2)
    expect(split.totalSize).toBe(inline.totalSize)
    expect(artworkRead).not.toHaveBeenCalled()
  })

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

it("measures text in UTF-8, not in UTF-16 code units", () => {
  expect(__TESTING__.estimateRowSize({ t: "中文" })).toBe('{"t":""}'.length + 6)
})
