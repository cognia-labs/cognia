import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"

import { countQueuedWork, createQueuedWorkGauge } from "./queued-work"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

it("counts messages and runs that wait, and nothing already started or finished", async () => {
  const db = getDb()
  await db.connectorInboundJobs.bulkPut(
    ["queued", "steering", "running", "completed", "history_only"].map(
      (status, index) =>
        ({
          id: `job-${index}`,
          adapterId: "bot",
          platformMessageId: `m-${index}`,
          conversationKey: "tg:bot:1",
          status,
          receivedAt: index,
        }) as never
    )
  )
  await db.executionRuns.bulkPut(
    ["queued", "running", "completed"].map(
      (status) => ({ id: `run-${status}`, kind: "job", sourceId: status, status }) as never
    )
  )
  await expect(countQueuedWork()).resolves.toBe(3)
})

it("answers with the last count and refreshes it no more often than it ages", async () => {
  let time = 0
  const count = jest.fn<Promise<number>, []>().mockResolvedValue(2)
  const read = createQueuedWorkGauge(count, () => time)
  expect(read()).toBeUndefined()
  await settle()
  expect(read()).toBe(2)
  expect(count).toHaveBeenCalledTimes(1)

  time = 5_000
  count.mockRejectedValueOnce(new Error("store closed"))
  read()
  await settle()
  expect(read()).toBe(2)

  time = 10_000
  count.mockResolvedValue(0)
  read()
  await settle()
  expect(read()).toBe(0)
})
