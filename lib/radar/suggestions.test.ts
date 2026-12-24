/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { getDb } from "@/lib/db/schema"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import {
  askedBefore,
  decideRadarSuggestion,
  dropSettledSuggestions,
  listOpenRadarSuggestions,
  radarSuggestions,
  RadarSuggestionNeedsReviewError,
  RadarSuggestionSettledError,
  suggestionKey,
} from "./suggestions"
import type { RadarReport } from "@cognia/plugin-contract/types/radar/index"

const mockArm = jest.fn()
jest.mock("@/lib/scheduler/task-scheduler", () => ({
  getTaskScheduler: () => ({ updateTask: (...args: unknown[]) => mockArm(...args) }),
}))
jest.mock("@/lib/scheduler/host-support", () => ({ assertTaskTypeSupportedOnHost: () => null }))
const report: RadarReport = {
  id: "r",
  scope: "self",
  generatedAt: 1,
  windowDays: 14,
  itemCount: 5,
  heatmap: [],
  verdict: "v",
  atAGlance: [],
  infoDiet: "",
  subconscious: "",
  graveyard: [],
  blindSpots: "",
  actions: ["Research this topic"],
  actionEvidence: [[0]],
  sources: [{ id: "m", source: "memory", at: 1 }],
  topicCloud: [],
}
const fromDraft = (over: Partial<RadarReport> = {}): RadarReport => ({
  ...report,
  sources: [{ id: "draft:d", source: "obligation", at: 1 }],
  ...over,
})

beforeEach(async () => {
  mockArm.mockReset().mockResolvedValue({ id: "task" })
  await getDb().radarReports.clear()
  await getDb().scheduledTasks.clear()
  await getDb().connectorDrafts.clear()
  await getDb().radarReports.put(report)
})

it("atomically persists one decision and one task under concurrent retries", async () => {
  const id = radarSuggestions(report)[0].id
  const results = await Promise.all([
    decideRadarSuggestion("r", id, "accepted"),
    decideRadarSuggestion("r", id, "accepted"),
  ])
  expect(results[0].taskId).toBe(results[1].taskId)
  expect(await getDb().scheduledTasks.count()).toBe(1)
  const task = await schedulerDb.getTask(results[0].taskId!)
  expect(task?.config).toMatchObject({ maxRuns: 1, runMissedOnStartup: true, maxRetries: 0 })
  expect(task).toMatchObject({ type: "goal", payload: { config: { requireAcceptance: true } } })
  expect((await getDb().radarReports.get("r"))?.suggestions?.[0].status).toBe("accepted")
})

it("retains a durable task after dispatch failure and retries arming without replacing it", async () => {
  mockArm.mockRejectedValueOnce(new Error("host unavailable"))
  await expect(decideRadarSuggestion("r", "r:action:0", "accepted")).rejects.toThrow(
    "host unavailable"
  )
  expect((await getDb().radarReports.get("r"))?.suggestions?.[0].dispatchError).toContain(
    "host unavailable"
  )
  await decideRadarSuggestion("r", "r:action:0", "accepted")
  expect(await getDb().scheduledTasks.count()).toBe(1)
  expect((await getDb().radarReports.get("r"))?.suggestions?.[0].dispatchError).toBeUndefined()
})

it("dismisses without execution and refuses an incompatible replay", async () => {
  await decideRadarSuggestion("r", "r:action:0", "dismissed")
  await expect(decideRadarSuggestion("r", "r:action:0", "accepted")).rejects.toThrow(
    "already decided"
  )
  expect(await getDb().scheduledTasks.count()).toBe(0)
  expect(mockArm).not.toHaveBeenCalled()
})

it("lists only pending Radar suggestions newest-first and drops decided ones (F10)", async () => {
  await getDb().radarReports.put({
    ...report,
    id: "r2",
    generatedAt: 200,
    verdict: "Fresh verdict",
    sources: [{ id: "m2", source: "memory", at: 1 }],
    actions: ["Follow up design doc", "Already dismissed"],
    suggestions: [
      { id: "r2:action:0", actionIndex: 0, status: "pending" },
      { id: "r2:action:1", actionIndex: 1, status: "dismissed", decidedAt: 210 },
    ],
  })
  const open = await listOpenRadarSuggestions()
  expect(open.map((item) => item.suggestionId)).toEqual(["r2:action:0", "r:action:0"])
  expect(open[0]).toMatchObject({ text: "Follow up design doc", state: "pending" })
  expect(open[1]?.sources).toEqual(report.sources)
})

// N07: the list used to stop at the tenth report and the 25th suggestion.
it("lists what is undecided in every report, however old", async () => {
  await getDb().radarReports.bulkPut(
    Array.from({ length: 30 }, (_, i) => ({
      ...report,
      id: `x${i}`,
      generatedAt: 10 + i,
      sources: [{ id: `m${i}`, source: "memory" as const, at: 1 }],
    }))
  )
  const open = await listOpenRadarSuggestions()
  expect(open).toHaveLength(31)
  expect(open.at(-1)?.reportId).toBe("r")
})

// G03: a daily report on the same draft used to add the same suggestion each day.
describe("a suggestion a newer report made again", () => {
  const again = (id: string, generatedAt: number, over: Partial<RadarReport> = {}) =>
    getDb().radarReports.put({ ...report, id, generatedAt, actions: ["Say it anew"], ...over })

  it("is listed once, in the newest report", async () => {
    await again("r2", 2)
    expect((await listOpenRadarSuggestions()).map((row) => row.reportId)).toEqual(["r2"])
    await decideRadarSuggestion("r2", "r2:action:0", "dismissed")
    expect(await listOpenRadarSuggestions()).toEqual([])
  })

  it("is another one when what it rests on changed, or when it rests on nothing", async () => {
    await again("r2", 2, { sources: [{ id: "m", source: "memory", at: 2 }] })
    await again("r3", 3, { actionEvidence: [[]] })
    await again("r4", 4, { actionEvidence: [[]] })
    expect((await listOpenRadarSuggestions()).map((row) => row.reportId)).toEqual([
      "r4",
      "r3",
      "r2",
      "r",
    ])
  })

  it("counts as asked, as the newest report before that time left it", async () => {
    const key = suggestionKey(report, 0)!
    expect(await askedBefore(1)).toEqual(new Map())
    expect(await askedBefore(2)).toEqual(new Map([[key, "open"]]))
    await again("r2", 2)
    await decideRadarSuggestion("r2", "r2:action:0", "accepted")
    expect(await askedBefore(3)).toEqual(new Map([[key, "decided"]]))
    expect(await askedBefore(2)).toEqual(new Map([[key, "open"]]))
  })
})

// N10: an accepted suggestion whose task never started still needs the person.
it("keeps an accepted suggestion listed until its task has started", async () => {
  mockArm.mockRejectedValueOnce(new Error("host unavailable"))
  await expect(decideRadarSuggestion("r", "r:action:0", "accepted")).rejects.toThrow()
  const open = await listOpenRadarSuggestions()
  expect(open).toEqual([
    expect.objectContaining({ suggestionId: "r:action:0", state: "dispatch-failed" }),
  ])
  expect(await dropSettledSuggestions(open)).toEqual(open)
  // The next start of the scheduler finds the task on its own.
  await getDb().scheduledTasks.update("radar-action:r:action:0", { runCount: 1 })
  expect(await dropSettledSuggestions(open)).toEqual([])
})

describe("a suggestion about something the person owes (R09)", () => {
  const putDraft = (status: string) =>
    getDb().connectorDrafts.put({ id: "d", status, segments: [], createdAt: 1 } as never)

  it("goes away, and cannot be run, once that is settled", async () => {
    await getDb().radarReports.put(fromDraft())
    await putDraft("pending")
    const open = await listOpenRadarSuggestions()
    expect(await dropSettledSuggestions(open)).toHaveLength(1)

    await putDraft("rejected")
    expect(await dropSettledSuggestions(open)).toEqual([])
    await expect(decideRadarSuggestion("r", "r:action:0", "accepted")).rejects.toBeInstanceOf(
      RadarSuggestionSettledError
    )
    expect(await getDb().scheduledTasks.count()).toBe(0)
    // Saying no to it needs no such check.
    await decideRadarSuggestion("r", "r:action:0", "dismissed")
    expect(await listOpenRadarSuggestions()).toEqual([])
  })

  it("stays when it also rests on something else, or when nobody can tell", async () => {
    await getDb().radarReports.put(
      fromDraft({
        actionEvidence: [[0, 1]],
        sources: [
          { id: "draft:d", source: "obligation", at: 1 },
          { id: "m", source: "memory", at: 1 },
        ],
      })
    )
    expect(await dropSettledSuggestions(await listOpenRadarSuggestions())).toHaveLength(1)

    await getDb().radarReports.put(fromDraft())
    const get = jest
      .spyOn(getDb().connectorDrafts, "get")
      .mockRejectedValue(new Error("x") as never)
    expect(await dropSettledSuggestions(await listOpenRadarSuggestions())).toHaveLength(1)
    get.mockRestore()
  })
})

// R10: an action the model could not back with a source is its own guess.
it("runs a suggestion without a source only as the person reviewed it", async () => {
  await getDb().radarReports.put({ ...report, actionEvidence: undefined })
  await expect(decideRadarSuggestion("r", "r:action:0", "accepted")).rejects.toBeInstanceOf(
    RadarSuggestionNeedsReviewError
  )
  await decideRadarSuggestion("r", "r:action:0", "accepted", { instruction: " Read chapter 3 " })
  const task = await schedulerDb.getTask("radar-action:r:action:0")
  expect(task?.name).toBe("Read chapter 3")
  expect((task?.payload as { objective: string }).objective).toMatch(/^Read chapter 3\n/)
})
