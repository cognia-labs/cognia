/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { CONNECTION_REMOVED_ERROR } from "./attention"
import { pauseImPushTasksOf } from "./im-push-orphans"
import { SchedulerDatabase, schedulerDb } from "./scheduler-db"
import { getTaskScheduler } from "./task-scheduler"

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
  const pause = jest.fn(
    async (...args: Parameters<ReturnType<typeof getTaskScheduler>["pauseTask"]>) =>
      args[0] === "refused" ? false : getTaskScheduler().pauseTask(...args)
  )
  const port = { pauseTask: pause }

  expect(await pauseImPushTasksOf("telegram:tg:", port)).toEqual(["a"])

  expect(pause.mock.calls.map(([id]) => id).sort()).toEqual(["a", "refused"])
  expect((await schedulerDb.getTask("a"))?.lastError).toBe(CONNECTION_REMOVED_ERROR)
  expect((await schedulerDb.getTask("refused"))?.lastError).toBeUndefined()
})

it.each(["reassigned", "replaced", "disabled"] as const)(
  "T134 preserves a message %s between the connection scan and pause",
  async (change) => {
    const id = "affected"
    await task(id, { conversationKey: "telegram:tg:1" })
    const port = {
      pauseTask: async (...args: Parameters<ReturnType<typeof getTaskScheduler>["pauseTask"]>) => {
        if (change === "reassigned") {
          await schedulerDb.mutateTask(id, () => ({
            payload: { conversationKey: "telegram:other:2" },
          }))
        } else {
          await schedulerDb.deleteTask(id)
          await task(
            id,
            { conversationKey: "telegram:tg:1" },
            change === "disabled" ? "im-push" : "agent"
          )
          if (change === "disabled")
            await schedulerDb.mutateTask(id, () => ({ status: "disabled" }))
        }
        return getTaskScheduler().pauseTask(...args)
      },
    }
    expect(await pauseImPushTasksOf("telegram:tg:", port)).toEqual([])
    const saved = await schedulerDb.getTask(id)
    expect(saved?.status).toBe(change === "disabled" ? "disabled" : "active")
    expect(saved?.lastError).toBeUndefined()
  }
)

it("T134 rejects a scan returned after the account epoch changed", async () => {
  const { activateAccountDatabase, clearAccountDatabaseSelection } = await import("@/lib/db/schema")
  await task("before-switch", { conversationKey: "telegram:tg:1" })
  const db = SchedulerDatabase.prototype
  const read = db.getTasksByType
  const snapshot = jest.spyOn(db, "getTasksByType").mockImplementationOnce(async function (
    this: SchedulerDatabase,
    ...args
  ) {
    const rows = await read.apply(this, args)
    activateAccountDatabase("after-im-scan")
    return rows
  })
  const pauseTask = jest.fn(async () => false)
  try {
    await expect(pauseImPushTasksOf("telegram:tg:", { pauseTask })).rejects.toMatchObject({
      code: "database_scope_changed",
    })
    expect(pauseTask).not.toHaveBeenCalled()
  } finally {
    snapshot.mockRestore()
    clearAccountDatabaseSelection()
  }
})

it("T134 records the reason with the pause and preserves a later error", async () => {
  await task("error", { conversationKey: "telegram:tg:1" })
  let reason: string | undefined
  const port = {
    pauseTask: async (...args: Parameters<ReturnType<typeof getTaskScheduler>["pauseTask"]>) => {
      const paused = await getTaskScheduler().pauseTask(...args)
      reason = (await schedulerDb.getTask(args[0]))?.lastError
      await schedulerDb.mutateTask(args[0], () => ({ lastError: "later failure" }))
      return paused
    },
  }
  expect(await pauseImPushTasksOf("telegram:tg:", port)).toEqual(["error"])
  expect(reason).toBe(CONNECTION_REMOVED_ERROR)
  expect((await schedulerDb.getTask("error"))?.lastError).toBe("later failure")
})
