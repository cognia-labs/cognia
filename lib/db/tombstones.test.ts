/**
 * @jest-environment jsdom
 */

import "fake-indexeddb/auto"

import { getDb } from "@/lib/db/schema"
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"

import {
  recordTombstones,
  readTombstonesSinceInDb,
  readTombstonesFrom,
  pruneTombstones,
  TOMBSTONE_RETENTION_MS,
} from "./tombstones"

const fixture = createRecreatedDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)
afterEach(() => jest.restoreAllMocks())

describe("tombstones", () => {
  it("aborts the source delete on a failed tombstone write", async () => {
    const db = getDb()
    await db.chatGoals.put({ id: "g" } as never)
    jest.spyOn(db.syncTombstones, "bulkPut").mockRejectedValueOnce(new Error("write failed"))
    await expect(
      db.transaction("rw", db.chatGoals, db.syncTombstones, async () => {
        await db.chatGoals.delete("g")
        await recordTombstones("goals", ["g"])
      })
    ).rejects.toThrow("write failed")
    expect(await db.chatGoals.get("g")).toBeDefined()
  })

  it("does not acknowledge a failed read as an empty deletion interval", async () => {
    jest.spyOn(getDb().syncTombstones, "where").mockImplementationOnce(() => {
      throw new Error("read failed")
    })
    await expect(readTombstonesSinceInDb(getDb(), "goals", 10)).rejects.toThrow("read failed")
  })

  it("records one row per id with a shared timestamp", async () => {
    await recordTombstones("messages", ["m1", "m2"], 1000)
    const rows = await getDb().syncTombstones.where("table").equals("messages").toArray()
    expect(rows).toHaveLength(2)
    expect(rows.every((r) => r.deletedAt === 1000)).toBe(true)
  })

  it("keeps HostState generation and sequence on ordered deletions", async () => {
    await recordTombstones("sessions", ["ordered"], 1000, {
      generation: 3,
      sequence: 42,
    })
    await expect(getDb().syncTombstones.get(["sessions", "ordered"])).resolves.toMatchObject({
      hostGeneration: 3,
      hostSeq: 42,
    })
  })

  it("no-ops on an empty id list", async () => {
    await recordTombstones("messages", [])
    expect(await getDb().syncTombstones.count()).toBe(0)
  })

  it("stamps a deletion past the table's rows and tombstones, not before (S06)", async () => {
    const db = getDb()
    const stampOf = async (id: string) => (await db.syncTombstones.get(["labels", id]))?.deletedAt
    await db.labels.put({ id: "doomed", updatedAt: 1000 } as never)
    await db.transaction("rw", db.labels, db.syncTombstones, async () => {
      await recordTombstones("labels", ["doomed"], 400)
      await db.labels.delete("doomed")
    })
    expect(await stampOf("doomed")).toBe(1001)
    await recordTombstones("labels", ["next"], 400)
    expect(await stampOf("next")).toBe(1002)
    // A clock ahead of both is used as it is, and other tables do not count.
    await recordTombstones("labels", ["later"], 5000)
    expect(await stampOf("later")).toBe(5000)
    await recordTombstones("goals", ["g"], 400)
    expect((await db.syncTombstones.get(["goals", "g"]))?.deletedAt).toBe(400)
  })

  it("stays in a transaction whose scope function is not async", async () => {
    const db = getDb()
    await db.agentPlans.put({ id: "p", updatedAt: 1000 } as never)
    await db.transaction("rw", db.agentPlans, db.syncTombstones, () =>
      Promise.all([recordTombstones("plans", ["p"], 400), db.agentPlans.delete("p")])
    )
    expect((await db.syncTombstones.get(["plans", "p"]))?.deletedAt).toBe(1001)
  })

  it("records from a transaction that does not hold the source table", async () => {
    const db = getDb()
    await db.labels.put({ id: "l", updatedAt: 1000 } as never)
    await db.transaction("rw", db.syncTombstones, async () => {
      await recordTombstones("labels", ["l"], 400)
    })
    expect((await db.syncTombstones.get(["labels", "l"]))?.deletedAt).toBe(400)
  })

  // Through the real delete paths, since the stamp only passes the deleted row
  // when they record before they delete.
  it.each([
    ["labels", "labels", async () => (await import("./labels")).deleteLabel("doomed")],
    ["plans", "agentPlans", async () => (await import("./plans")).deletePlan("doomed")],
    ["plugins", "plugins", async () => (await import("./plugins")).deletePlugin("doomed")],
    [
      "twinDrafts",
      "twinDrafts",
      async () => (await import("./twin-drafts")).deleteTwinDraft("doomed"),
    ],
  ] as const)(
    "sends a %s delete made after the clock was set back (S06)",
    async (table, store, remove) => {
      const { readDexieDelta } = await import("@/lib/sync/desktop-sync-source")
      const db = getDb()
      const T = 1_800_000_000_000
      await db.table(store).clear()
      await db.table(store).put({ id: "doomed", createdAt: T, updatedAt: T })
      const { next_since } = await readDexieDelta(table, 0)
      expect(next_since).toBe(T)
      const clock = jest.spyOn(Date, "now").mockReturnValue(T - 50_000)
      try {
        await remove()
      } finally {
        clock.mockRestore()
      }
      expect(await db.table(store).get("doomed")).toBeUndefined()
      expect((await readDexieDelta(table, next_since)).deleted_ids).toEqual(["doomed"])
    }
  )

  it("drops the tombstone recorded ahead of a delete that fails", async () => {
    const { deleteLabel } = await import("./labels")
    const db = getDb()
    await db.labels.put({ id: "kept", updatedAt: 1000 } as never)
    jest.spyOn(db.labels, "delete").mockRejectedValueOnce(new Error("delete failed"))
    await expect(deleteLabel("kept")).rejects.toThrow("delete failed")
    expect(await db.labels.get("kept")).toBeDefined()
    expect(await db.syncTombstones.get(["labels", "kept"])).toBeUndefined()
  })

  it("is idempotent on the [table+id] primary key (latest wins)", async () => {
    await recordTombstones("sessions", ["s1"], 1)
    await recordTombstones("sessions", ["s1"], 2)
    const rows = await getDb().syncTombstones.where("table").equals("sessions").toArray()
    expect(rows).toHaveLength(1)
    expect(rows[0].deletedAt).toBe(2)
  })

  it("keeps the same id distinct across tables", async () => {
    await recordTombstones("sessions", ["dup"], 1)
    await recordTombstones("messages", ["dup"], 2)
    expect(await getDb().syncTombstones.count()).toBe(2)
  })

  it("reads only tombstones newer than since, scoped to the table", async () => {
    await recordTombstones("sessions", ["a"], 10)
    await recordTombstones("sessions", ["b"], 50)
    await recordTombstones("messages", ["c"], 99)
    const res = await readTombstonesSinceInDb(getDb(), "sessions", 20)
    expect(res.ids).toEqual(["b"])
    expect(res.maxDeletedAt).toBe(50)
  })

  it("returns `since` as maxDeletedAt when nothing is newer", async () => {
    await recordTombstones("sessions", ["a"], 5)
    const res = await readTombstonesSinceInDb(getDb(), "sessions", 10)
    expect(res.ids).toEqual([])
    expect(res.maxDeletedAt).toBe(10)
  })

  it("keeps deletions past an unfinished row page available for the next pull", async () => {
    await recordTombstones("messages", ["already-applied"], 10)
    await recordTombstones("messages", ["page-boundary"], 20)
    await recordTombstones("messages", ["later-deletion"], 30)
    await recordTombstones("sessions", ["other-table"], 15)
    expect(await readTombstonesSinceInDb(getDb(), "messages", 10, 20)).toEqual({
      ids: ["page-boundary"],
      maxDeletedAt: 20,
    })
    expect(await readTombstonesSinceInDb(getDb(), "messages", 20)).toEqual({
      ids: ["later-deletion"],
      maxDeletedAt: 30,
    })
  })

  it("reads a table's tombstones from a millisecond on, the boundary included", async () => {
    await recordTombstones("messages", ["before"], 10)
    await recordTombstones("messages", ["boundary-a", "boundary-b"], 20)
    await recordTombstones("messages", ["later"], 30)
    await recordTombstones("sessions", ["other-table"], 25)
    const rows = await readTombstonesFrom(getDb(), "messages", 20)
    expect(rows.map((row) => [row.id, row.deletedAt]).sort()).toEqual([
      ["boundary-a", 20],
      ["boundary-b", 20],
      ["later", 30],
    ])
  })

  it("prunes tombstones older than the retention window", async () => {
    const now = 1_000_000_000_000
    await recordTombstones("sessions", ["old"], now - TOMBSTONE_RETENTION_MS - 1)
    await recordTombstones("sessions", ["fresh"], now - 1000)
    await pruneTombstones(TOMBSTONE_RETENTION_MS, now)
    const rows = await getDb().syncTombstones.toArray()
    expect(rows.map((r) => r.id)).toEqual(["fresh"])
  })
})

describe("deleted session reconciliation before tombstone expiry", () => {
  async function seedChild(sessionId: string, hash = sessionId) {
    const db = getDb()
    await db.chatDrafts.put({ sessionId, text: "stale", updatedAt: 1, revision: 1 } as never)
    await db.sessionState.put({ sessionId, lastReadAt: 1, unreadCount: 0 })
    await db.chatInputHistory.put({
      id: sessionId,
      sessionId,
      text: "stale",
      createdAt: 1,
    } as never)
    await db.chatTurnSummaries.put({ sessionId, itemKey: "item", turnKey: "turn" } as never)
    await db.chatTranscriptIndexState.put({ sessionId } as never)
    await db.mediaGenerationJobs.put({
      id: `vjob_${sessionId}`,
      sessionId,
      status: "succeeded",
    } as never)
    await db.messageMediaRefs.put({ sessionId, messageId: sessionId, hash })
    await db.messageMedia.put({
      hash,
      createdAt: 1,
      blob: new Blob([hash]),
      byteSize: hash.length,
    } as never)
  }

  it("reclaims only explicitly deleted missing sessions, retaining live, optimistic and still-referenced data", async () => {
    const db = getDb()
    for (const id of ["deleted", "live", "optimistic", "pending-history", "shared-deleted"])
      await seedChild(id)
    await db.sessions.put({ id: "live", createdAt: 1, updatedAt: 1, title: "keep" } as never)
    await db.messages.put({
      id: "pending-history",
      sessionId: "pending-history",
      parts: [],
      createdAt: 1,
    } as never)
    await db.messageMediaRefs.put({
      sessionId: "elsewhere",
      messageId: "elsewhere",
      hash: "shared-deleted",
    })
    await recordTombstones("sessions", ["deleted", "live", "pending-history", "shared-deleted"], 1)
    const bulkBlobs = jest.spyOn(db.messageMedia, "bulkGet")
    await pruneTombstones(1000, 100000)
    expect(bulkBlobs).not.toHaveBeenCalled()
    for (const id of ["deleted", "shared-deleted"]) {
      expect(await db.chatDrafts.get(id)).toBeUndefined()
      expect(await db.sessionState.get(id)).toBeUndefined()
      expect(await db.chatInputHistory.where("sessionId").equals(id).count()).toBe(0)
      expect(await db.chatTurnSummaries.where("sessionId").equals(id).count()).toBe(0)
      expect(await db.chatTranscriptIndexState.get(id)).toBeUndefined()
      expect(await db.messageMediaRefs.where("sessionId").equals(id).count()).toBe(0)
      expect(await db.mediaGenerationJobs.get(`vjob_${id}`)).toBeUndefined()
    }
    for (const id of ["live", "optimistic", "pending-history"]) {
      expect(await db.chatDrafts.get(id)).toBeDefined()
      expect(await db.mediaGenerationJobs.get(`vjob_${id}`)).toBeDefined()
    }
    expect(await db.messageMedia.get("deleted")).toBeUndefined()
    expect(await db.messageMedia.get("shared-deleted")).toBeDefined()
  })

  it("leaves a generated video kept in Files with what its job recorded", async () => {
    const db = getDb()
    await db.messageMediaRefs.put({
      sessionId: "gone",
      messageId: "session-asset:gone:video-vjob_v",
      hash: "original:sha",
      sessionAsset: { sessionId: "gone", assetId: "video-vjob_v", contentHash: "sha" } as never,
    })
    await db.mediaGenerationJobs.put({
      id: "vjob_v",
      sessionId: "gone",
      status: "succeeded",
      request: { prompt: "waves" },
      provider: { providerId: "google", modelId: "veo" },
      result: { content: { kind: "session-asset", sessionId: "gone", assetId: "video-vjob_v" } },
    } as never)
    await db.libraryItems.put({
      key: "session-upload:sha",
      kind: "session-upload",
      sourceId: "sha",
      favoritedAt: 1,
      snapshot: { title: "waves.mp4" },
      createdAt: 1,
      updatedAt: 1,
    })
    await recordTombstones("sessions", ["gone"], 1)
    await pruneTombstones(1000, 100000)
    expect(await db.mediaGenerationJobs.get("vjob_v")).toBeUndefined()
    expect((await db.libraryItems.get("session-upload:sha"))?.snapshot).toEqual({
      title: "waves.mp4",
      generated: { jobId: "vjob_v", prompt: "waves", providerId: "google", modelId: "veo" },
    })
  })

  it("keeps the deletion evidence and rows together on failure so the next sweep retries", async () => {
    const db = getDb()
    await seedChild("retry")
    await recordTombstones("sessions", ["retry"], 1)
    const fail = jest
      .spyOn(db.chatTranscriptIndexState, "bulkDelete")
      .mockRejectedValueOnce(new Error("injected cleanup failure"))
    await pruneTombstones(1000, 100000)
    expect(await db.syncTombstones.get(["sessions", "retry"])).toBeDefined()
    expect(await db.chatDrafts.get("retry")).toBeDefined()
    expect(await db.messageMediaRefs.where("sessionId").equals("retry").count()).toBe(1)
    expect(await db.messageMedia.get("retry")).toBeDefined()
    fail.mockRestore()
    await pruneTombstones(1000, 100000)
    expect(await db.chatDrafts.get("retry")).toBeUndefined()
    expect(await db.syncTombstones.get(["sessions", "retry"])).toBeUndefined()
  })

  it("processes more than one page and keeps recent media through the existing grace window", async () => {
    const db = getDb()
    const ids = Array.from(
      { length: 251 },
      (_, index) => `deleted-${String(index).padStart(3, "0")}`
    )
    await db.chatDrafts.bulkPut(
      ids.map((sessionId) => ({ sessionId, text: "old", updatedAt: 1, revision: 1 })) as never
    )
    await recordTombstones("sessions", ids, 1)
    await db.messageMediaRefs.put({ sessionId: ids[250], messageId: "recent", hash: "recent" })
    await db.messageMedia.put({
      hash: "recent",
      createdAt: 99999,
      blob: new Blob(["new"]),
    } as never)
    await pruneTombstones(1000, 100000)
    expect(await db.chatDrafts.count()).toBe(0)
    expect(await db.messageMedia.get("recent")).toBeDefined()
    expect(await db.syncTombstones.count()).toBe(1)
    await pruneTombstones(1000, 200000)
    expect(await db.messageMedia.get("recent")).toBeUndefined()
    expect(await db.syncTombstones.count()).toBe(0)
  })
})
