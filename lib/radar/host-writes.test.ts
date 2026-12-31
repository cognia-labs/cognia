import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { RadarReport } from "@cognia/plugin-contract/types/radar/index"
import { hostWriteCommands } from "./host-writes"
import { contentRev } from "./live-sources"

const mockArm = jest.fn()
jest.mock("@/lib/scheduler/task-scheduler", () => ({
  getTaskScheduler: () => ({ updateTask: (...args: unknown[]) => mockArm(...args) }),
}))
jest.mock("@/lib/scheduler/host-support", () => ({ assertTaskTypeSupportedOnHost: () => null }))

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(async () => {
  mockArm.mockReset().mockResolvedValue({ id: "task" })
  await fixture.restore()
  await getDb().memories.put({
    id: "m",
    type: "semantic",
    status: "active",
    text: "What the report read",
    tags: [],
    createdAt: 1,
    updatedAt: 1,
  } as never)
})
afterAll(fixture.dispose)

const report = (over: Partial<RadarReport> = {}): RadarReport => ({
  id: "r",
  scope: "self",
  generatedAt: 1,
  windowDays: 14,
  itemCount: 1,
  heatmap: [],
  verdict: "v",
  atAGlance: [],
  infoDiet: "",
  subconscious: "",
  graveyard: [],
  blindSpots: "",
  actions: ["Research this topic"],
  actionEvidence: [[0]],
  sources: [{ id: "m", source: "memory", at: 1, rev: contentRev("What the report read") }],
  topicCloud: [],
  ...over,
})
const id = "r:action:0"
/** As it crosses the wire. */
const ask = async (command: string, payload: Record<string, unknown> = {}) =>
  JSON.parse(JSON.stringify(await hostWriteCommands[command](payload, {} as never))) as unknown

it("tells of the suggestions that wait here, and nothing of the report", async () => {
  await getDb().radarReports.put(report({ verdict: "Private words" }))
  const answer = await ask("radar_suggestion_list")
  expect(answer).toMatchObject({
    suggestions: [
      { reportId: "r", suggestionId: id, text: "Research this topic", state: "pending" },
    ],
    more: false,
  })
  expect(JSON.stringify(answer)).not.toContain("Private words")
  expect(JSON.stringify(answer)).not.toContain("What the report read")
})

it("leaves out what was dealt with since, and says when there is more than it lists", async () => {
  await getDb().radarReports.put(
    report({ sources: [{ id: "draft:gone", source: "obligation", at: 1 }] })
  )
  expect(await ask("radar_suggestion_list")).toEqual({ suggestions: [], more: false })
  await getDb().radarReports.put(
    report({ actions: Array.from({ length: 101 }, (_, i) => `Do ${i}`), actionEvidence: [] })
  )
  const answer = (await ask("radar_suggestion_list")) as { suggestions: unknown[]; more: boolean }
  expect(answer.suggestions).toHaveLength(100)
  expect(answer.more).toBe(true)
})

it("reads what one suggestion rests on as it is now", async () => {
  await getDb().radarReports.put(report())
  const payload = { reportId: "r", suggestionId: id }
  expect(await ask("radar_suggestion_get", payload)).toEqual({
    grounds: "open",
    contents: [{ state: "found", text: "What the report read" }],
  })
  await getDb().memories.update("m", { text: "Something else", updatedAt: 2 })
  expect(await ask("radar_suggestion_get", payload)).toMatchObject({ grounds: "changed" })
  expect(await ask("radar_suggestion_get", { ...payload, reportId: "gone" })).toBeNull()
})

it("decides as here: one task, and the same again on a repeated request", async () => {
  await getDb().radarReports.put(report())
  const payload = { reportId: "r", suggestionId: id, decision: "accepted" }
  const first = await ask("radar_suggestion_decide", payload)
  expect(first).toEqual({ outcome: "done", taskId: `radar-action:${id}` })
  expect(await ask("radar_suggestion_decide", payload)).toEqual(first)
  expect(await getDb().scheduledTasks.count()).toBe(1)
})

it("answers a refusal the person can act on, and runs what they reviewed", async () => {
  await getDb().radarReports.put(report())
  await getDb().memories.update("m", { text: "Something else", updatedAt: 2 })
  const payload = { reportId: "r", suggestionId: id, decision: "accepted" }
  expect(await ask("radar_suggestion_decide", payload)).toEqual({
    outcome: "needs-review",
    grounds: "changed",
  })
  expect(await getDb().scheduledTasks.count()).toBe(0)
  await ask("radar_suggestion_decide", { ...payload, instruction: "Do it this way" })
  expect((await getDb().scheduledTasks.toArray())[0].name).toBe("Do it this way")

  await getDb().radarReports.put(
    report({ id: "s", sources: [{ id: "draft:gone", source: "obligation", at: 1 }] })
  )
  expect(
    await ask("radar_suggestion_decide", {
      reportId: "s",
      suggestionId: "s:action:0",
      decision: "accepted",
    })
  ).toEqual({ outcome: "settled" })
})

it.each([
  [{ suggestionId: id, decision: "accepted" }, "reportId"],
  [{ reportId: "r", decision: "accepted" }, "suggestionId"],
  [{ reportId: "r", suggestionId: id, decision: "maybe" }, "decision"],
  [{ reportId: "r", suggestionId: id, decision: "accepted", instruction: 5 }, "instruction"],
])("refuses %j", async (payload, named) => {
  await getDb().radarReports.put(report())
  await expect(ask("radar_suggestion_decide", payload)).rejects.toThrow(named)
  expect(await getDb().scheduledTasks.count()).toBe(0)
})
