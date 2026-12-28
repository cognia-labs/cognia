/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { CONNECTION_REMOVED_ERROR } from "./attention"
import { pauseImPushTasksOf } from "./im-push-orphans"
import { schedulerDb } from "./scheduler-db"

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(restoreDb)

const now = new Date()
const task = (id: string, payload: Record<string, unknown>, type = "im-push") =>
  schedulerDb.createTask({
    id,
    name: id,
    type: type as "im-push",
    trigger: { type: "interval", intervalMs: 60_000 },
    payload,
    config: { maxRetries: 3 } as never,
    notification: {} as never,
    status: "active",
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    createdAt: now,
    updatedAt: now,
  })

it("pauses only messages to that connection, and only claims what was paused", async () => {
  await task("a", { conversationKey: " telegram:tg:1 ", text: "hi" })
  await task("refused", { conversationKey: "telegram:tg:2", text: "hi" })
  await task("other", { conversationKey: "telegram:tg2:1", text: "hi" })
  await task("broken", {})
  await task("chat", { conversationKey: "telegram:tg:1" }, "agent")
  const port = {
    pauseTask: jest.fn(async (id: string) => {
      if (id === "refused") return false
      return Boolean(await schedulerDb.mutateTask(id, () => ({ status: "paused" })))
    }),
  }

  expect(await pauseImPushTasksOf("telegram:tg:", port)).toEqual(["a"])

  expect(port.pauseTask.mock.calls.flat().sort()).toEqual(["a", "refused"])
  expect((await schedulerDb.getTask("a"))?.lastError).toBe(CONNECTION_REMOVED_ERROR)
  expect((await schedulerDb.getTask("refused"))?.lastError).toBeUndefined()
})
