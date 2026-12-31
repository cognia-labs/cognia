const waiting = jest.fn()
const live = jest.fn()
jest.mock("@/lib/scheduler/scheduler-db", () => ({
  schedulerDb: {
    getWaitingStarts: (ids: string[]) => waiting(ids),
    listLiveTaskExecutionIds: (id: string) => live(id),
  },
}))

import { hasOutstandingStart } from "./outstanding-start"

beforeEach(() => {
  waiting.mockReset().mockResolvedValue(new Map())
  live.mockReset().mockResolvedValue([])
})

it.each([
  ["waits for a slot", new Map([["schedule", "run"]]), [], true],
  ["runs", new Map(), ["run"], true],
  ["was dropped or never made", new Map(), [], false],
])("tells whether a start %s", async (_name, queued, running, expected) => {
  waiting.mockResolvedValue(queued)
  live.mockResolvedValue(running)
  await expect(hasOutstandingStart({ scheduledTaskId: "schedule" })).resolves.toBe(expected)
})

it("reads the queue first, because a start leaves it in the write that makes it live", async () => {
  const order: string[] = []
  waiting.mockImplementation(async () => (order.push("queue"), new Map()))
  live.mockImplementation(async () => (order.push("live"), []))
  await hasOutstandingStart({ scheduledTaskId: "schedule" })
  expect(order).toEqual(["queue", "live"])
})

it("has no start for a task without a schedule", async () => {
  await expect(hasOutstandingStart({})).resolves.toBe(false)
  expect(waiting).not.toHaveBeenCalled()
})
