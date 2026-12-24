/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import {
  saveRadarReport,
  getRadarReport,
  getLatestRadarReport,
  listRadarReportHistory,
  pruneRadarReports,
  RadarAccountChangedError,
} from "./radar-reports"
import { decideRadarSuggestion } from "@/lib/radar/suggestions"
import type { RadarReport } from "@cognia/plugin-contract/types/radar/index"
import {
  activateAccountDatabase,
  activeDatabaseEpoch,
  activeDatabaseName,
  clearAccountDatabaseSelection,
  getDb,
} from "./schema"

jest.mock("@/lib/scheduler/host-support", () => ({ assertTaskTypeSupportedOnHost: () => null }))
jest.mock("@/lib/scheduler/task-scheduler", () => ({
  getTaskScheduler: () => ({ updateTask: jest.fn(async (id: string) => ({ id })) }),
}))

beforeEach(async () => {
  await getDb().radarReports.clear()
}, 30_000)

function report(id: string, generatedAt: number): RadarReport {
  return {
    id,
    scope: "self",
    generatedAt,
    windowDays: 14,
    itemCount: 5,
    heatmap: [],
    verdict: "v",
    atAGlance: [],
    infoDiet: "",
    subconscious: "",
    graveyard: [],
    blindSpots: "",
    actions: [],
    topicCloud: [],
  }
}

describe("radar-reports CRUD", () => {
  it("preserves unresolved and accepted suggestions beyond the history retention window", async () => {
    await saveRadarReport({
      ...report("old", 1),
      suggestions: [{ id: "s", actionIndex: 0, status: "accepted", taskId: "t" }],
    })
    await saveRadarReport(report("new", 2))
    await pruneRadarReports(1)
    expect(await getRadarReport("old")).toBeDefined()
  })
  it("saves, reads by id, and returns the latest for a scope", async () => {
    await saveRadarReport(report("r1", 1000))
    await saveRadarReport(report("r2", 2000))
    expect((await getRadarReport("r1"))?.generatedAt).toBe(1000)
    expect((await getLatestRadarReport("self"))?.id).toBe("r2")
  })

  it("lists newest-first and prunes to the newest N", async () => {
    for (let i = 0; i < 5; i++) await saveRadarReport(report(`p${i}`, i * 1000))
    const { rows } = await listRadarReportHistory(3)
    expect(rows.map((r) => r.id)).toEqual(["p4", "p3", "p2"])

    const pruned = await pruneRadarReports(2)
    expect(pruned).toBeGreaterThanOrEqual(1)
    expect((await listRadarReportHistory(50)).total).toBe(2)
  })

  // B08: reports with a decision on them are kept for good.
  it("reads the history a page at a time, without the reports themselves", async () => {
    await getDb().radarReports.bulkPut(
      Array.from({ length: 1_000 }, (_, i) => ({
        ...report(`a${i}`, i),
        infoDiet: "long text",
      }))
    )
    const first = await listRadarReportHistory(20)
    expect(first.total).toBe(1_000)
    expect(first.rows).toHaveLength(20)
    expect(first.rows[0]).toEqual({ id: "a999", generatedAt: 999, verdict: "v" })
    // The oldest is still within reach.
    expect((await listRadarReportHistory(1_000)).rows.at(-1)?.id).toBe("a0")
  })

  it("retains legacy reports with undecided actions and never deletes one concurrently accepted into a Goal (F23)", async () => {
    const legacy: RadarReport = {
      ...report("legacy", 1),
      actions: ["Review the Juniper launch"],
    }
    await getDb().radarReports.bulkPut([legacy, report("new", 2)])

    const [pruned, accepted] = await Promise.all([
      pruneRadarReports(1),
      decideRadarSuggestion("legacy", "legacy:action:0", "accepted", {
        instruction: "Review the Juniper launch",
      }),
    ])
    expect(pruned).toBe(0)
    expect(accepted.status).toBe("accepted")
    expect(await getRadarReport("legacy")).toBeDefined()
    expect(await getDb().scheduledTasks.get(accepted.taskId!)).toBeDefined()
  })

  it("refuses save and prune when the active database partition changes (F11)", async () => {
    const guard = {
      expectDatabase: activeDatabaseName(),
      expectEpoch: activeDatabaseEpoch(),
    }
    try {
      activateAccountDatabase("acct_radar_guard_b")
      await expect(saveRadarReport(report("leaked", 10), guard)).rejects.toBeInstanceOf(
        RadarAccountChangedError
      )
      await expect(pruneRadarReports(5, guard)).rejects.toBeInstanceOf(RadarAccountChangedError)
      expect(await getDb().radarReports.count()).toBe(0)
    } finally {
      await getDb().delete()
      clearAccountDatabaseSelection()
    }
  })

  it("refuses to persist derived conclusions or proposals when any verified source is deleted or tombstoned before commit (B1)", async () => {
    const db = getDb()
    await db.memories.clear()
    await db.syncTombstones.clear()
    await db.memories.bulkPut([
      {
        id: "m-deleted-tombstone",
        scope: "global",
        type: "semantic",
        text: "tombstoned",
        tags: [],
        importance: 5,
        createdAt: 100,
        updatedAt: 100,
        lastAccessedAt: 100,
        accessCount: 0,
        version: 1,
        status: "active",
        pinned: false,
        provenance: "distilled",
      } as never,
      {
        id: "m-live",
        scope: "global",
        type: "semantic",
        text: "still active",
        tags: [],
        importance: 5,
        createdAt: 100,
        updatedAt: 100,
        lastAccessedAt: 100,
        accessCount: 0,
        version: 1,
        status: "active",
        pinned: false,
        provenance: "distilled",
      } as never,
    ])
    await db.syncTombstones.put({ table: "memories", id: "m-deleted-tombstone", deletedAt: 150 })

    // Report 1: partial deletion (m-missing deleted + m-deleted-tombstone tombstoned, m-live survives)
    // must discard the tainted report completely instead of persisting derived verdict/actions.
    const partial = await saveRadarReport(
      {
        ...report("partial", 200),
        verdict: "Derived detail from deleted source",
        itemCount: 3,
        sources: [
          { id: "m-missing", source: "memory", at: 100 },
          { id: "m-deleted-tombstone", source: "memory", at: 100 },
          { id: "m-live", source: "memory", at: 100 },
        ],
        graveyard: [
          { index: 0, reason: "gone" },
          { index: 2, reason: "revisit live" },
        ],
        actions: ["Follow up deleted source", "Act on live"],
        actionEvidence: [[0], [2]],
      },
      { verifyLiveSources: true, now: 200 }
    )
    expect(partial).toBeNull()
    expect(await getRadarReport("partial")).toBeUndefined()

    // Report 2: all sources deleted before commit → discarded (`null`) and never persisted.
    const empty = await saveRadarReport(
      {
        ...report("all-gone", 300),
        itemCount: 2,
        sources: [
          { id: "m-missing", source: "memory", at: 100 },
          { id: "m-deleted-tombstone", source: "memory", at: 100 },
        ],
      },
      { verifyLiveSources: true, now: 300 }
    )
    expect(empty).toBeNull()
    expect(await getRadarReport("all-gone")).toBeUndefined()

    // Report 3: all referenced sources still live → persisted intact.
    const intact = await saveRadarReport(
      {
        ...report("all-live", 400),
        verdict: "Only live sources",
        itemCount: 1,
        sources: [{ id: "m-live", source: "memory", at: 100 }],
        actions: ["Act on live"],
        actionEvidence: [[0]],
      },
      { verifyLiveSources: true, now: 400 }
    )
    expect(intact?.id).toBe("all-live")
    expect(await getRadarReport("all-live")).toEqual(intact)
  })
})
