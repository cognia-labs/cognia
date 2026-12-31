/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import {
  saveRadarReport,
  getRadarReport,
  getLatestRadarReport,
  listRadarReportHistory,
  markRadarReportTold,
  pruneRadarReports,
  RadarAccountChangedError,
} from "./radar-reports"
import {
  decideRadarSuggestion,
  listOpenRadarSuggestions,
  suggestionKey,
} from "@/lib/radar/suggestions"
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
    await pruneRadarReports(suggestionKey, 1)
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

    const pruned = await pruneRadarReports(suggestionKey, 2)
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
      pruneRadarReports(suggestionKey, 1),
      decideRadarSuggestion("legacy", "legacy:action:0", "accepted", {
        instruction: "Review the Juniper launch",
      }),
    ])
    expect(pruned).toBe(0)
    expect(accepted.status).toBe("accepted")
    expect(await getRadarReport("legacy")).toBeDefined()
    expect(await getDb().scheduledTasks.get(accepted.taskId!)).toBeDefined()
  })

  // E05: a suggestion made anew each day kept every report that ever made it.
  it("lets a report go once a newer one makes all its open suggestions again", async () => {
    const suggesting = (id: string, generatedAt: number, sources: string[], toldAt?: number) => ({
      ...report(id, generatedAt),
      actions: sources.map((source) => `Look into ${source}`),
      actionEvidence: sources.map((_, index) => [index]),
      sources: sources.map((source) => ({ id: source, source: "memory" as const, at: 1 })),
      ...(toldAt ? { toldAt } : {}),
    })
    for (let day = 1; day <= 60; day++) await saveRadarReport(suggesting(`d${day}`, day, ["a"]))
    await saveRadarReport(suggesting("own", 0, ["a", "b"]))
    await saveRadarReport(suggesting("told", 0.5, ["a"], 7))
    const open = await listOpenRadarSuggestions()
    // 20 newest, the one with a suggestion of its own, and the one that knows it was told.
    expect(await pruneRadarReports(suggestionKey)).toBe(40)
    expect(await getRadarReport("own")).toBeDefined()
    expect(await getRadarReport("told")).toBeDefined()
    expect(await listOpenRadarSuggestions()).toEqual(open)

    await markRadarReportTold("d60")
    expect(await pruneRadarReports(suggestionKey)).toBe(1)
    expect(await getRadarReport("told")).toBeUndefined()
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
      await expect(pruneRadarReports(suggestionKey, 5, guard)).rejects.toBeInstanceOf(
        RadarAccountChangedError
      )
      expect(await getDb().radarReports.count()).toBe(0)
    } finally {
      await getDb().delete()
      clearAccountDatabaseSelection()
    }
  })

  // B02, C06
  it("stores a report only when what it was written from still holds", async () => {
    const save = (id: string, holds: boolean) =>
      saveRadarReport(report(id, 1), {
        stillHolds: {
          tables: [getDb().settings],
          check: async () => {
            await getDb().settings.count()
            return holds
          },
        },
      })
    expect(await save("refused", false)).toBeNull()
    expect(await getRadarReport("refused")).toBeUndefined()
    expect(await save("kept", true)).toMatchObject({ id: "kept" })
    expect(await getRadarReport("kept")).toBeDefined()
  })

  // C08
  it("notes when the person came to know of a report, once", async () => {
    await saveRadarReport(report("r", 1))
    await markRadarReportTold("r", 5)
    await markRadarReportTold("r", 9)
    await markRadarReportTold("gone", 9)
    expect((await getRadarReport("r"))?.toldAt).toBe(5)
    expect(await getDb().radarReports.count()).toBe(1)
  })
})

// C02: a dismissal used to go with the twentieth report after it.
describe("a dismissal whose report is trimmed", () => {
  const DAY = 86_400_000
  const now = Date.now()
  const dismissed = (id: string, generatedAt: number, key: string, decidedAt: number) => ({
    ...report(id, generatedAt),
    actions: ["x"],
    suggestions: [{ id: `${id}:0`, actionIndex: 0, status: "dismissed" as const, key, decidedAt }],
  })

  it("moves to the newest report, and from there on to the next", async () => {
    await saveRadarReport(dismissed("a", now - 3 * DAY, "one", now - 3 * DAY))
    await saveRadarReport(dismissed("b", now - 2 * DAY, "two", now - 2 * DAY))
    expect(await pruneRadarReports(suggestionKey, 1)).toBe(1)
    expect((await getRadarReport("b"))?.dismissals).toEqual([{ key: "one", at: now - 3 * DAY }])
    await saveRadarReport(report("c", now - DAY))
    expect(await pruneRadarReports(suggestionKey, 1)).toBe(1)
    expect((await getRadarReport("c"))?.dismissals).toEqual([
      { key: "one", at: now - 3 * DAY },
      { key: "two", at: now - 2 * DAY },
    ])
  })

  it("is forgotten in the end, and the newest report always stays", async () => {
    await saveRadarReport(dismissed("old", 1, "one", now - 200 * DAY))
    await saveRadarReport(report("newest", now))
    expect(await pruneRadarReports(suggestionKey, 0)).toBe(1)
    expect(await getRadarReport("newest")).toEqual(report("newest", now))
  })
})
