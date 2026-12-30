/** @jest-environment jsdom */
/**
 * Tests for the TS-side attachment fetcher.
 *
 * The Rust commands are mocked so the test runs in-process; Dexie writes go
 * through fake-indexeddb against the real schema.
 *
 * The behaviours pinned here are the ones that were previously wrong: sizes
 * must come from Rust (they used to default to 0, which made the LRU cap
 * unreachable), freshness must never be decided locally, and an index row may
 * only be dropped once Rust confirms its blob is gone.
 */

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  computeCacheKey,
  enforceAttachmentBudget,
  fetchAttachment,
  pruneAttachmentsForAdapter,
  reconcileOrphanedAttachments,
  runCleanupLedger,
} from "./attachment-fetcher"
import {
  activeDatabaseName,
  activateAccountDatabase,
  clearAccountDatabaseSelection,
  getDb,
} from "@/lib/db/schema"
import {
  connectorsAttachmentDelete,
  connectorsAttachmentEnforceBudget,
  connectorsAttachmentEvictAdapter,
  connectorsAttachmentFetch,
  connectorsMatrixEncryptedMediaFetch,
  connectorsAttachmentList,
} from "@/lib/connectors/tauri/commands"
import type { AttachmentCleanupReport } from "@/lib/connectors/tauri/commands"
import type { ConnectorAttachmentRow } from "@/lib/db/connector-types"

jest.mock("@/lib/connectors/tauri/commands", () => ({
  __esModule: true,
  connectorsAttachmentFetch: jest.fn(),
  connectorsMatrixEncryptedMediaFetch: jest.fn(),
  connectorsAttachmentList: jest.fn(),
  connectorsAttachmentDelete: jest.fn(),
  connectorsAttachmentEvictAdapter: jest.fn(),
  connectorsAttachmentEnforceBudget: jest.fn(),
}))

const mockFetch = connectorsAttachmentFetch as jest.MockedFunction<typeof connectorsAttachmentFetch>
const mockList = connectorsAttachmentList as jest.MockedFunction<typeof connectorsAttachmentList>
const mockDelete = connectorsAttachmentDelete as jest.MockedFunction<
  typeof connectorsAttachmentDelete
>
const mockEvict = connectorsAttachmentEvictAdapter as jest.MockedFunction<
  typeof connectorsAttachmentEvictAdapter
>
const mockBudget = connectorsAttachmentEnforceBudget as jest.MockedFunction<
  typeof connectorsAttachmentEnforceBudget
>

const EMPTY: AttachmentCleanupReport = { deleted: [], freedBytes: 0, failed: [] }

function ok(deleted: string[], freedBytes = 0): AttachmentCleanupReport {
  return { deleted, freedBytes, failed: [] }
}

async function seedRow(
  over: Partial<ConnectorAttachmentRow> = {}
): Promise<ConnectorAttachmentRow> {
  const adapterId = over.adapterId ?? "adp_1"
  const remoteRef = over.remoteRef ?? "rref"
  const row: ConnectorAttachmentRow = {
    id: `${adapterId}:${remoteRef}`,
    adapterId,
    remoteRef,
    cacheKey: over.cacheKey ?? (await computeCacheKey(adapterId, remoteRef)),
    mimeType: "image/png",
    sizeBytes: 10,
    fetchedAt: 1000,
    lastAccessedAt: 1000,
    ...over,
  }
  await getDb().connectorAttachments.put(row)
  return row
}

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restoreDb()
  for (const m of [mockFetch, mockList, mockDelete, mockEvict, mockBudget]) m.mockReset()
  mockFetch.mockResolvedValue({
    cacheKey: "a".repeat(64),
    remoteRef: "rref",
    sizeBytes: 4096,
    createdAt: 1000,
    lastAccessedAt: 1000,
    expiresAt: 9999,
    cached: false,
  })
  mockList.mockResolvedValue([])
  mockDelete.mockResolvedValue(EMPTY)
  mockEvict.mockResolvedValue(EMPTY)
  mockBudget.mockResolvedValue(EMPTY)
})

describe("computeCacheKey", () => {
  it("matches the Rust cache key: hex sha256 of `adapterId:remoteRef`", async () => {
    // Cross-language fixture: SHA-256 of the literal bytes "adp_1:rref",
    // which is exactly what `compute_cache_key` hashes in
    // crates/cognia-connectors/src/attachments.rs. If these two ever diverge
    // the renderer deletes and reconciles keys that no file has.
    const key = await computeCacheKey("adp_1", "rref")
    expect(key).toBe("e89e5b68b3255334b1eb6dd2ab877cf27823a5b504c9831ae379d76b82e113b6")
    // Stable and input-sensitive.
    expect(await computeCacheKey("adp_1", "rref")).toBe(key)
    expect(await computeCacheKey("adp_2", "rref")).not.toBe(key)
    expect(await computeCacheKey("adp_1", "other")).not.toBe(key)
  })
})

describe("fetchAttachment", () => {
  it("registers a Matrix plaintext cache hit and retires a failed cleanup for the old file", async () => {
    const input = {
      adapterId: "mx",
      remoteRef: "mxc://matrix.org/file",
      sourceUrl: "https://example.com/file",
      file: {
        url: "mxc://matrix.org/file",
        key: {},
        iv: "iv",
        hashes: { sha256: "digest" },
        v: "v2",
      },
    }
    const cacheKey = await computeCacheKey(input.adapterId, input.remoteRef)
    await getDb().connectorCleanupJobs.put({
      id: cacheKey,
      reason: "orphaned",
      adapterId: "",
      attempts: 2,
      createdAt: 100,
      nextAttemptAt: 150,
    })
    jest.mocked(connectorsMatrixEncryptedMediaFetch).mockResolvedValueOnce({
      cacheKey,
      remoteRef: input.remoteRef,
      sizeBytes: 1024,
      createdAt: 50,
      lastAccessedAt: 200,
      cached: true,
    })
    await fetchAttachment(input)
    expect(connectorsMatrixEncryptedMediaFetch).toHaveBeenCalledWith(input)
    expect(mockFetch).not.toHaveBeenCalled()
    expect(await getDb().connectorCleanupJobs.count()).toBe(0)
    await runCleanupLedger(300)
    expect(mockDelete).not.toHaveBeenCalled()
    expect(await getDb().connectorAttachments.get("mx:mxc://matrix.org/file")).toMatchObject({
      cacheKey,
    })
  })
  it("does not orphan a native file while its fetch is still registering in the index", async () => {
    const original = mockFetch.getMockImplementation()!
    let downloaded!: () => void, finish!: () => void
    const available = new Promise<void>((resolve) => (downloaded = resolve))
    const registration = new Promise<void>((resolve) => (finish = resolve))
    mockFetch.mockImplementationOnce(async (...args) => {
      const result = await original(...args)
      mockList.mockResolvedValueOnce([
        { ...result, cacheScope: activeDatabaseName(), diskBytes: 5000 },
      ])
      downloaded()
      await registration
      return result
    })
    const pending = fetchAttachment({
      adapterId: "local",
      remoteRef: "rref",
      sourceUrl: "https://example.com/file",
    })
    await available
    const sweep = reconcileOrphanedAttachments()
    try {
      await getDb().connectorAttachments.count()
    } finally {
      finish()
      await Promise.all([pending, sweep])
    }
    expect(mockDelete).not.toHaveBeenCalled()
  })
  it("supersedes a queued removal even when a fetch reused the same bytes", async () => {
    const key = "a".repeat(64)
    await getDb().connectorCleanupJobs.put({
      id: key,
      reason: "adapter_removed",
      adapterId: "adp",
      attempts: 2,
      createdAt: 10000,
      nextAttemptAt: 10001,
    })
    await fetchAttachment({
      adapterId: "adp",
      remoteRef: "rref",
      sourceUrl: "https://example.com/file",
    })
    await runCleanupLedger(10002)
    expect(mockDelete).not.toHaveBeenCalled()
    expect(await getDb().connectorCleanupJobs.count()).toBe(0)
  })
  it("persists the size, stamps and cache key Rust reported", async () => {
    const result = await fetchAttachment({
      adapterId: "adp_1",
      remoteRef: "tg_file_xyz",
      sourceUrl: "https://t.me/files/xyz",
      mimeType: "image/png",
    })

    expect(result.cached).toBe(false)
    const row = await getDb().connectorAttachments.get("adp_1:tg_file_xyz")
    expect(row?.mimeType).toBe("image/png")
    // The real byte count, not a caller hint and not a zero placeholder.
    expect(row?.sizeBytes).toBe(4096)
    expect(row?.cacheKey).toBe("a".repeat(64))
    expect(row?.fetchedAt).toBe(1000)
    expect(row?.lastAccessedAt).toBe(1000)
    expect(row?.expiresAt).toBe(9999)
  })

  it("always asks Rust, even when a live row exists — Rust owns freshness", async () => {
    await seedRow({ adapterId: "adp_1", remoteRef: "rref", expiresAt: Date.now() + 60_000 })
    mockFetch.mockResolvedValue({
      cacheKey: "b".repeat(64),
      remoteRef: "rref",
      sizeBytes: 8,
      createdAt: 2000,
      lastAccessedAt: 2500,
      expiresAt: undefined,
      cached: true,
    })

    const result = await fetchAttachment({
      adapterId: "adp_1",
      remoteRef: "rref",
      sourceUrl: "https://example.test/x",
    })

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(result.cached).toBe(true)
    const row = await getDb().connectorAttachments.get("adp_1:rref")
    expect(row?.lastAccessedAt).toBe(2500)
    expect(row?.expiresAt).toBeUndefined()
  })

  it("forwards headers and the TTL override to Rust", async () => {
    await fetchAttachment({
      adapterId: "mx-1",
      remoteRef: "mxc://matrix.org/abc",
      sourceUrl: "https://matrix.org/download/abc",
      headers: { Authorization: "Bearer tok" },
      ttlMs: 0,
    })
    expect(mockFetch).toHaveBeenCalledWith(
      "mx-1",
      "mxc://matrix.org/abc",
      "https://matrix.org/download/abc",
      { Authorization: "Bearer tok" },
      0
    )
  })

  it("still stores the row when the budget sweep fails", async () => {
    mockBudget.mockRejectedValue(new Error("rust unavailable"))
    await expect(
      fetchAttachment({ adapterId: "adp_1", remoteRef: "r", sourceUrl: "https://x.test/a" })
    ).resolves.toBeDefined()
    expect(await getDb().connectorAttachments.get("adp_1:r")).toBeDefined()
  })
})

describe("T005 attachment cleanup stays in the original activation", () => {
  function reactivate() {
    activateAccountDatabase("another-attachment-owner")
    clearAccountDatabaseSelection()
  }

  it("does not launch a budget sweep for a previous activation's completed fetch", async () => {
    const original = mockFetch.getMockImplementation()!
    mockFetch.mockImplementationOnce(async (...args) => {
      const result = await original(...args)
      reactivate()
      return result
    })
    await expect(
      fetchAttachment({ adapterId: "adp_1", remoteRef: "old", sourceUrl: "https://a.test" })
    ).rejects.toMatchObject({ code: "database_scope_changed" })
    expect(mockBudget).not.toHaveBeenCalled()
    expect(await getDb().connectorAttachments.count()).toBe(0)
  })

  it("does not apply previous budget results to the re-opened index and ledger", async () => {
    const row = await seedRow()
    mockBudget.mockImplementationOnce(async () => {
      reactivate()
      return { ...ok([row.cacheKey]), failed: [{ cacheKey: "other", error: "busy" }] }
    })
    await expect(enforceAttachmentBudget()).rejects.toMatchObject({
      code: "database_scope_changed",
    })
    expect(await getDb().connectorAttachments.get(row.id)).toBeDefined()
    expect(await getDb().connectorCleanupJobs.count()).toBe(0)
  })

  it("does not delete orphan candidates after changing the database during a native listing", async () => {
    let finish!: (entries: Awaited<ReturnType<typeof connectorsAttachmentList>>) => void
    mockList.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
    const sweep = reconcileOrphanedAttachments()
    await getDb().connectorAttachments.count()
    reactivate()
    finish([
      {
        cacheScope: activeDatabaseName(),
        cacheKey: "old",
        sizeBytes: 8,
        createdAt: 1,
        lastAccessedAt: 1,
        diskBytes: 8,
      },
    ])
    await expect(sweep).rejects.toMatchObject({ code: "database_scope_changed" })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it("does not resolve a new owner's cleanup job with the previous delete receipt", async () => {
    const row = await seedRow()
    const job = {
      id: row.cacheKey,
      adapterId: row.adapterId,
      reason: "evicted" as const,
      attempts: 1,
      nextAttemptAt: 1,
      createdAt: 1,
    }
    await getDb().connectorCleanupJobs.put(job)
    mockDelete.mockImplementationOnce(async () => {
      reactivate()
      return ok([row.cacheKey])
    })
    await expect(runCleanupLedger()).rejects.toMatchObject({ code: "database_scope_changed" })
    expect(await getDb().connectorCleanupJobs.get(job.id)).toEqual(job)
    expect(await getDb().connectorAttachments.get(row.id)).toBeDefined()
  })
})

describe("enforceAttachmentBudget", () => {
  it("drops only the confirmed legacy key when Rust evicts an unindexed attachment", async () => {
    const kept = await seedRow({ remoteRef: "keep", cacheKey: "" })
    const evicted = await seedRow({ remoteRef: "drop", cacheKey: "" })
    mockBudget.mockResolvedValue(ok([await computeCacheKey(evicted.adapterId, evicted.remoteRef)]))
    await enforceAttachmentBudget()
    expect(await getDb().connectorAttachments.get(evicted.id)).toBeUndefined()
    expect(await getDb().connectorAttachments.get(kept.id)).toEqual(kept)
  })

  it("drops the rows whose blobs Rust evicted", async () => {
    const kept = await seedRow({ adapterId: "adp_1", remoteRef: "keep" })
    const evicted = await seedRow({ adapterId: "adp_1", remoteRef: "drop" })
    mockBudget.mockResolvedValue(ok([evicted.cacheKey], 4096))

    const report = await enforceAttachmentBudget(1024)
    expect(mockBudget).toHaveBeenCalledWith(1024)
    expect(report.freedBytes).toBe(4096)
    expect(await getDb().connectorAttachments.get(evicted.id)).toBeUndefined()
    expect(await getDb().connectorAttachments.get(kept.id)).toBeDefined()
  })

  it("ledgers a blob Rust could not delete instead of dropping its row", async () => {
    const stuck = await seedRow({ adapterId: "adp_1", remoteRef: "stuck" })
    mockBudget.mockResolvedValue({
      deleted: [],
      freedBytes: 0,
      failed: [{ cacheKey: stuck.cacheKey, error: "permission denied" }],
    })

    await enforceAttachmentBudget()

    // The row survives — dropping it is what orphaned ciphertext before.
    expect(await getDb().connectorAttachments.get(stuck.id)).toBeDefined()
    const job = await getDb().connectorCleanupJobs.get(stuck.cacheKey)
    expect(job?.lastError).toBe("permission denied")
    expect(job?.attempts).toBe(0)
  })
})

describe("pruneAttachmentsForAdapter", () => {
  it("does not evict legacy keys or transfer cleanup work across an account switch", async () => {
    const row = await seedRow()
    mockEvict.mockImplementationOnce(async () => {
      activateAccountDatabase("adapter-attachment-test")
      clearAccountDatabaseSelection()
      return { ...EMPTY, failed: [{ cacheKey: row.cacheKey, error: "file locked" }] }
    })
    await expect(pruneAttachmentsForAdapter(row.adapterId)).rejects.toMatchObject({
      code: "database_scope_changed",
    })
    expect(mockDelete).not.toHaveBeenCalled()
    expect(await getDb().connectorCleanupJobs.get(row.cacheKey)).toBeUndefined()
    expect(await getDb().connectorAttachments.get(row.id)).toBeDefined()
  })

  it("deletes blobs first and drops only the confirmed rows", async () => {
    const a = await seedRow({ adapterId: "adp_1", remoteRef: "a" })
    const b = await seedRow({ adapterId: "adp_1", remoteRef: "b" })
    await seedRow({ adapterId: "adp_2", remoteRef: "c" })
    mockEvict.mockResolvedValue(ok([a.cacheKey, b.cacheKey], 20))

    const pruned = await pruneAttachmentsForAdapter("adp_1")

    expect(mockEvict).toHaveBeenCalledWith("adp_1")
    expect(pruned).toBe(2)
    expect(await getDb().connectorAttachments.get(a.id)).toBeUndefined()
    expect(await getDb().connectorAttachments.get(b.id)).toBeUndefined()
    expect(await getDb().connectorAttachments.get("adp_2:c")).toBeDefined()
  })

  it("falls back to a key-driven delete for blobs the adapter sweep missed", async () => {
    // Migrated legacy blobs carry no adapter provenance, so the hash-driven
    // eviction cannot find them.
    const legacy = await seedRow({ adapterId: "adp_1", remoteRef: "legacy" })
    mockEvict.mockResolvedValue(EMPTY)
    mockDelete.mockResolvedValue(ok([legacy.cacheKey], 10))

    const pruned = await pruneAttachmentsForAdapter("adp_1")

    expect(mockDelete).toHaveBeenCalledWith([legacy.cacheKey])
    expect(pruned).toBe(1)
    expect(await getDb().connectorAttachments.get(legacy.id)).toBeUndefined()
  })

  it("keeps the row and ledgers the job when neither pass confirms the delete", async () => {
    const stuck = await seedRow({ adapterId: "adp_1", remoteRef: "stuck" })
    mockEvict.mockResolvedValue(EMPTY)
    mockDelete.mockResolvedValue({
      deleted: [],
      freedBytes: 0,
      failed: [{ cacheKey: stuck.cacheKey, error: "file locked" }],
    })

    expect(await pruneAttachmentsForAdapter("adp_1")).toBe(0)
    expect(await getDb().connectorAttachments.get(stuck.id)).toBeDefined()
    const job = await getDb().connectorCleanupJobs.get(stuck.cacheKey)
    expect(job?.adapterId).toBe("adp_1")
    expect(job?.reason).toBe("adapter_removed")
  })

  it("derives the cache key for rows migrated without one", async () => {
    const row = await seedRow({ adapterId: "adp_1", remoteRef: "old", cacheKey: "" })
    const derived = await computeCacheKey("adp_1", "old")
    mockEvict.mockResolvedValue(EMPTY)
    mockDelete.mockResolvedValue(ok([derived]))

    expect(await pruneAttachmentsForAdapter("adp_1")).toBe(1)
    expect(mockDelete).toHaveBeenCalledWith([derived])
    expect(await getDb().connectorAttachments.get(row.id)).toBeUndefined()
  })
})

describe("reconcileOrphanedAttachments", () => {
  it("T005 rechecks attachment ownership against the finished native listing", async () => {
    const key = "a".repeat(64)
    mockList.mockImplementationOnce(async () => {
      await getDb().connectorAttachments.count()
      await seedRow({ cacheKey: key })
      return [
        {
          cacheScope: activeDatabaseName(),
          cacheKey: key,
          sizeBytes: 8,
          createdAt: 1,
          lastAccessedAt: 1,
          diskBytes: 8,
        },
      ]
    })
    await reconcileOrphanedAttachments()
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it("deletes blobs no row claims and leaves claimed ones alone", async () => {
    const claimed = await seedRow({ adapterId: "adp_1", remoteRef: "claimed" })
    const orphan = "f".repeat(64)
    mockList.mockResolvedValue([
      {
        cacheScope: activeDatabaseName(),
        cacheKey: claimed.cacheKey,
        sizeBytes: 10,
        createdAt: 1,
        lastAccessedAt: 1,
        diskBytes: 200,
      },
      {
        cacheScope: activeDatabaseName(),
        cacheKey: orphan,
        sizeBytes: 99,
        createdAt: 1,
        lastAccessedAt: 1,
        diskBytes: 300,
      },
    ])
    mockDelete.mockResolvedValue(ok([orphan], 99))

    const report = await reconcileOrphanedAttachments()
    expect(mockDelete).toHaveBeenCalledWith([orphan])
    expect(report.freedBytes).toBe(99)
    expect(await getDb().connectorAttachments.get(claimed.id)).toBeDefined()
  })

  it("recognises a row whose cache key was never backfilled", async () => {
    await seedRow({ adapterId: "adp_1", remoteRef: "old", cacheKey: "" })
    const derived = await computeCacheKey("adp_1", "old")
    mockList.mockResolvedValue([
      {
        cacheScope: activeDatabaseName(),
        cacheKey: derived,
        sizeBytes: 10,
        createdAt: 1,
        lastAccessedAt: 1,
        diskBytes: 200,
      },
    ])

    await reconcileOrphanedAttachments()
    // The blob is claimed by the un-backfilled row — deleting it would lose
    // an attachment the index still points at.
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it("skips the Rust call when there is nothing to delete", async () => {
    mockList.mockResolvedValue([])
    const report = await reconcileOrphanedAttachments()
    expect(mockDelete).not.toHaveBeenCalled()
    expect(report.deleted).toEqual([])
  })
})

describe("runCleanupLedger", () => {
  it.each([false, true])(
    "retires orphan retries claimed by the index (legacy key=%s)",
    async (legacy) => {
      const row = await seedRow(legacy ? { cacheKey: "" } : {})
      await getDb().connectorCleanupJobs.put({
        id: await computeCacheKey(row.adapterId, row.remoteRef),
        adapterId: "",
        reason: "orphaned",
        attempts: 1,
        createdAt: 900,
        nextAttemptAt: 1000,
      })
      expect(await runCleanupLedger(1200)).toEqual({ resolved: 1, stillFailing: 0 })
      expect(mockDelete).not.toHaveBeenCalled()
      expect(await getDb().connectorAttachments.get(row.id)).toEqual(row)
      expect(await getDb().connectorCleanupJobs.count()).toBe(0)
    }
  )
  it("resolves jobs whose blob is finally gone and drops their rows", async () => {
    const row = await seedRow({ adapterId: "adp_1", remoteRef: "retry" })
    await getDb().connectorCleanupJobs.put({
      id: row.cacheKey,
      adapterId: "adp_1",
      reason: "adapter_removed",
      attempts: 2,
      nextAttemptAt: 500,
      createdAt: 1,
    })
    mockDelete.mockResolvedValue(ok([row.cacheKey], 10))

    const result = await runCleanupLedger(1000)
    expect(result).toEqual({ resolved: 1, stillFailing: 0 })
    expect(await getDb().connectorCleanupJobs.get(row.cacheKey)).toBeUndefined()
    expect(await getDb().connectorAttachments.get(row.id)).toBeUndefined()
  })

  it.each([false, true])(
    "retries explicit legacy deletions independently of orphan claims (mixed=%s)",
    async (mixed) => {
      const kept = await seedRow({ remoteRef: "claimed", cacheKey: "" })
      const removed = await seedRow({ remoteRef: "removed", cacheKey: "" })
      const locked = await seedRow({ remoteRef: "locked", cacheKey: "" })
      const keptKey = await computeCacheKey(kept.adapterId, kept.remoteRef)
      const removedKey = await computeCacheKey(removed.adapterId, removed.remoteRef)
      const lockedKey = await computeCacheKey(locked.adapterId, locked.remoteRef)
      const ledger = getDb().connectorCleanupJobs
      const job = { adapterId: "adp_1", attempts: 1, nextAttemptAt: 100, createdAt: 1 }
      await ledger.bulkPut([
        { ...job, id: removedKey, reason: "adapter_removed" },
        { ...job, id: lockedKey, reason: "evicted" },
      ])
      if (mixed) await ledger.put({ ...job, id: keptKey, adapterId: "", reason: "orphaned" })
      mockDelete.mockResolvedValue({
        ...ok([removedKey]),
        failed: [{ cacheKey: lockedKey, error: "locked" }],
      })

      const result = await runCleanupLedger(1000)
      expect(mockDelete).toHaveBeenCalledTimes(1)
      expect(mockDelete.mock.calls[0][0].slice().sort()).toEqual([removedKey, lockedKey].sort())
      expect(result).toEqual({ resolved: mixed ? 2 : 1, stillFailing: 1 })
      expect(await getDb().connectorAttachments.get(removed.id)).toBeUndefined()
      expect(await getDb().connectorAttachments.get(locked.id)).toEqual(locked)
      expect(await getDb().connectorAttachments.get(kept.id)).toEqual(kept)
      expect(await ledger.count()).toBe(1)
      expect(await ledger.get(lockedKey)).toMatchObject({ attempts: 2, lastError: "locked" })
    }
  )

  it("backs a still-failing job off instead of forgetting it", async () => {
    const key = "c".repeat(64)
    await getDb().connectorCleanupJobs.put({
      id: key,
      adapterId: "adp_1",
      reason: "evicted",
      attempts: 0,
      nextAttemptAt: 500,
      createdAt: 1,
    })
    mockDelete.mockResolvedValue({
      deleted: [],
      freedBytes: 0,
      failed: [{ cacheKey: key, error: "still locked" }],
    })

    const result = await runCleanupLedger(1000)
    expect(result).toEqual({ resolved: 0, stillFailing: 1 })
    const job = await getDb().connectorCleanupJobs.get(key)
    expect(job?.attempts).toBe(1)
    expect(job?.nextAttemptAt).toBeGreaterThan(1000)
    expect(job?.lastError).toBe("still locked")
  })

  it("does not touch jobs whose backoff has not elapsed", async () => {
    await getDb().connectorCleanupJobs.put({
      id: "d".repeat(64),
      adapterId: "adp_1",
      reason: "evicted",
      attempts: 1,
      nextAttemptAt: 5_000,
      createdAt: 1,
    })
    const result = await runCleanupLedger(1000)
    expect(result).toEqual({ resolved: 0, stillFailing: 0 })
    expect(mockDelete).not.toHaveBeenCalled()
  })
})
