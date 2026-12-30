/** @jest-environment jsdom */

import { setupDbTestFixture } from "@/lib/db/test-fixture"

jest.setTimeout(30_000)

import { getDb } from "@/lib/db/schema"
import { createAdapterInstance } from "@/lib/db/adapter-instances"
import { schedulerDb } from "./scheduler-db"
import type { AdapterInstanceRow } from "@/lib/db/connector-types"
import type { ScheduledTask } from "@/types/scheduler"
import {
  connectionTaskAdapterId,
  deleteConnectionTasksForAdapter,
  reapOrphanedConnectionTasks,
  ADAPTER_DISABLED_PRESENCE_TAG,
} from "./connection-task-orphans"

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(restoreDb)

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  const now = new Date()
  return {
    id: `task-${Math.random().toString(36).slice(2, 10)}`,
    name: "task",
    type: "connection:presence:refresh",
    trigger: { type: "interval", intervalMs: 60_000 },
    payload: {},
    config: { maxRetries: 3 } as ScheduledTask["config"],
    notification: {} as ScheduledTask["notification"],
    status: "active",
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

async function seedTask(task: ScheduledTask): Promise<void> {
  await schedulerDb.createTask(task)
}

async function seedAdapter(id: string): Promise<AdapterInstanceRow> {
  return createAdapterInstance({
    id,
    type: "lark",
    displayName: "Bot",
    enabled: true,
    transportMode: "gateway",
    settings: {},
    credentialsRef: { keyringService: "test", accounts: [] },
    trigger: { mode: "auto" } as unknown as AdapterInstanceRow["trigger"],
    defaultMode: "auto" as AdapterInstanceRow["defaultMode"],
  } as unknown as Parameters<typeof createAdapterInstance>[0])
}

function recordingPort() {
  const calls: string[] = []
  return {
    calls,
    pauseTask: jest.fn(async (_id: string) => true),
    updateTask: jest.fn(async (_id: string, _input: unknown) => true),
    deleteTask: jest.fn(async (id: string) => {
      calls.push(id)
      return true
    }),
  }
}

describe("connectionTaskAdapterId", () => {
  it("extracts the bound adapter id and tolerates missing payloads", () => {
    expect(connectionTaskAdapterId(makeTask({ payload: { adapterId: "ad-1" } }))).toBe("ad-1")
    expect(connectionTaskAdapterId(makeTask({ payload: {} }))).toBeUndefined()
    expect(connectionTaskAdapterId(makeTask({ payload: undefined }))).toBeUndefined()
    expect(connectionTaskAdapterId(makeTask({ payload: { adapterId: 7 } }))).toBeUndefined()
  })
})

describe("deleteConnectionTasksForAdapter", () => {
  it("checks the original binding during a removal cascade while the adapter still exists", async () => {
    await seedAdapter("owner")
    await seedTask(makeTask({ id: "moving", payload: { adapterId: "owner" } }))
    await seedTask(makeTask({ id: "owned", payload: { adapterId: "owner" } }))
    const { getTaskScheduler } = await import("./task-scheduler")
    const deleted = await deleteConnectionTasksForAdapter("owner", {
      deleteTask: async (id, options) => {
        if (id === "moving")
          await schedulerDb.mutateTask(id, () => ({ payload: { adapterId: "elsewhere" } }))
        return getTaskScheduler().deleteTask(id, options)
      },
    })
    expect(deleted).toEqual(["owned"])
    expect((await schedulerDb.getTask("moving"))?.payload).toMatchObject({ adapterId: "elsewhere" })
    expect(await schedulerDb.getTask("owned")).toBeNull()
  })

  it("deletes every connection:* task bound to the adapter and nothing else", async () => {
    await seedTask(
      makeTask({
        id: "presence",
        payload: { adapterId: "ad-gone" },
        type: "connection:presence:refresh",
      })
    )
    await seedTask(
      makeTask({
        id: "outbound",
        payload: { adapterId: "ad-gone" },
        type: "connection:outbound:send",
      })
    )
    await seedTask(
      makeTask({
        id: "other-adapter",
        payload: { adapterId: "ad-kept" },
        type: "connection:presence:refresh",
      })
    )
    await seedTask(
      makeTask({ id: "non-connection", payload: { adapterId: "ad-gone" }, type: "chat" })
    )
    await seedTask(
      makeTask({ id: "global-housekeeping", payload: {}, type: "connection:housekeeping:clock" })
    )

    const port = recordingPort()
    const deleted = await deleteConnectionTasksForAdapter("ad-gone", port)

    expect(deleted.sort()).toEqual(["outbound", "presence"])
    expect(port.calls.sort()).toEqual(["outbound", "presence"])
  })

  it("returns empty when nothing binds the adapter", async () => {
    await seedTask(makeTask({ payload: { adapterId: "ad-kept" } }))
    const port = recordingPort()
    expect(await deleteConnectionTasksForAdapter("ad-gone", port)).toEqual([])
    expect(port.calls).toEqual([])
  })
})

describe("reapOrphanedConnectionTasks", () => {
  it.each(["delete", "pause"] as const)(
    "T134 stale %s leaves a replacement made in the same millisecond intact",
    async (action) => {
      const task = makeTask({
        id: "replaced",
        definitionRevision: "old",
        payload: { adapterId: "adapter" },
      })
      if (action === "pause") {
        await seedAdapter("adapter")
        await getDb().adapterInstances.update("adapter", { enabled: false })
      }
      await seedTask(task)
      const { getTaskScheduler } = await import("./task-scheduler")
      const replace = async () => {
        await schedulerDb.deleteTask(task.id)
        await seedTask({ ...task, definitionRevision: "new", name: "replacement" })
      }
      const applied = jest.fn()
      const deleted = await reapOrphanedConnectionTasks({
        ...recordingPort(),
        async deleteTask(id, expected) {
          await replace()
          const result = await getTaskScheduler().deleteTask(id, expected)
          applied(result)
          return result
        },
        async pauseTask(id, condition) {
          await replace()
          const result = await getTaskScheduler().pauseTask(id, condition)
          applied(result)
          return result
        },
      })
      expect(applied).toHaveBeenCalledWith(false)
      expect(deleted).toEqual([])
      expect(await schedulerDb.getTask(task.id)).toMatchObject({
        name: "replacement",
        status: "active",
        definitionRevision: "new",
      })
    }
  )

  it.each(["enabled", "rebound", "edited", "manual", "removed", "disabled"])(
    "checks the adapter and the presence task together at pause time (%s)",
    async (change) => {
      const db = getDb()
      await seedAdapter("initial")
      await db.adapterInstances.update("initial", { enabled: false })
      const task = makeTask({ payload: { adapterId: "initial" }, tags: ["kept"] })
      await seedTask(task)
      const { getTaskScheduler } = await import("./task-scheduler")
      const scheduler = getTaskScheduler()
      const deleted = await reapOrphanedConnectionTasks(scheduler, {
        adapterRowsAreLocal: async () => {
          if (change === "enabled") await db.adapterInstances.update("initial", { enabled: true })
          if (change === "removed") await db.adapterInstances.delete("initial")
          if (change === "manual") await scheduler.pauseTask(task.id)
          if (change === "rebound")
            await schedulerDb.mutateTask(task.id, () => ({ payload: { adapterId: "new" } }))
          if (change === "edited")
            await schedulerDb.mutateTask(task.id, () => ({ tags: ["edited"] }))
          return true
        },
      })
      expect(deleted).toEqual([])
      expect(await schedulerDb.getTask(task.id)).toMatchObject({
        payload: { adapterId: change === "rebound" ? "new" : "initial" },
        status: change === "manual" || change === "disabled" ? "paused" : "active",
        tags:
          change === "disabled"
            ? ["kept", ADAPTER_DISABLED_PRESENCE_TAG]
            : change === "edited"
              ? ["edited"]
              : ["kept"],
      })
    }
  )

  it.each(["missing", "restored", "restored during removal"] as const)(
    "T134 conditions OS removal on current connector ownership (%s)",
    async (state) => {
      const { createTaskScheduler } = await import("./task-scheduler")
      const scheduler = createTaskScheduler()
      const remove = jest.fn(async () => {
        if (state === "restored during removal") await seedAdapter("missing")
        return true
      })
      scheduler.setSystemSchedulerPort({ deleteSystemTask: remove } as never)
      const task = makeTask({
        id: "promoted",
        status: "paused",
        payload: { adapterId: "missing" },
        promotion: { systemTaskId: "os1", token: "test", promotedAt: new Date() },
      })
      try {
        await seedTask(task)
        const deleted = await reapOrphanedConnectionTasks({
          ...recordingPort(),
          async deleteTask(id, conditions) {
            if (state === "restored") await seedAdapter("missing")
            return scheduler.deleteTask(id, conditions)
          },
        })
        const saved = await schedulerDb.getTask(task.id)
        expect(deleted).toEqual(state === "missing" ? [task.id] : [])
        expect(remove).toHaveBeenCalledTimes(state === "restored" ? 0 : 1)
        if (state === "missing") expect(saved).toBeNull()
        else {
          expect(saved?.status).toBe("paused")
          expect(saved?.promotion?.systemTaskId).toBe(state === "restored" ? "os1" : undefined)
        }
      } finally {
        scheduler.stop()
      }
    }
  )

  it.each(["restore", "rebind"])(
    "preserves the task and history after %s between selection and deletion",
    async (change) => {
      const task = makeTask({ id: "candidate", payload: { adapterId: "missing" } })
      await seedTask(task)
      await schedulerDb.createExecution({
        taskId: task.id,
        id: "receipt",
        taskName: task.name,
        taskType: task.type,
        startedAt: new Date(),
        status: "completed",
        logs: [],
        retryAttempt: 0,
      })
      const { getTaskScheduler } = await import("./task-scheduler")
      const deleted = await reapOrphanedConnectionTasks({
        ...recordingPort(),
        deleteTask: async (id, options) => {
          if (change === "restore") await seedAdapter("missing")
          else await schedulerDb.mutateTask(id, () => ({ payload: { adapterId: "rebound" } }))
          return getTaskScheduler().deleteTask(id, options)
        },
      })
      expect(deleted).toEqual([])
      expect(await schedulerDb.getTask(task.id)).not.toBeNull()
      expect(await schedulerDb.getExecution("receipt")).not.toBeNull()
    }
  )

  it("deletes only tasks whose adapter row is gone", async () => {
    await seedAdapter("ad-alive")
    await seedTask(
      makeTask({
        id: "orphan",
        payload: { adapterId: "ad-deleted" },
        type: "connection:presence:refresh",
      })
    )
    await seedTask(
      makeTask({
        id: "orphan-2",
        payload: { adapterId: "ad-deleted" },
        type: "connection:outbound:send",
      })
    )
    await seedTask(
      makeTask({
        id: "live",
        payload: { adapterId: "ad-alive" },
        type: "connection:presence:refresh",
      })
    )
    await seedTask(makeTask({ id: "unbound", payload: {}, type: "connection:housekeeping:clock" }))

    const port = recordingPort()
    const deleted = await reapOrphanedConnectionTasks(port)

    expect(deleted.sort()).toEqual(["orphan", "orphan-2"])
    expect(port.calls.sort()).toEqual(["orphan", "orphan-2"])
  })

  it("never deletes on a companion replica, where adapter rows arrive by sync", async () => {
    await seedTask(
      makeTask({
        id: "not-synced-yet",
        payload: { adapterId: "ad-pending" },
        type: "connection:presence:refresh",
      })
    )
    const port = recordingPort()
    const deleted = await reapOrphanedConnectionTasks(port, { adapterRowsAreLocal: () => false })
    expect(deleted).toEqual([])
    expect(port.calls).toEqual([])
    expect(await schedulerDb.getTask("not-synced-yet")).not.toBeNull()
  })

  it("is a no-op when every bound adapter exists", async () => {
    await seedAdapter("ad-alive")
    await seedTask(makeTask({ payload: { adapterId: "ad-alive" } }))
    const port = recordingPort()
    expect(await reapOrphanedConnectionTasks(port)).toEqual([])
    expect(port.calls).toEqual([])
  })

  it("deletes through the live scheduler so the row disappears from the store", async () => {
    await seedTask(
      makeTask({
        id: "orphan",
        payload: { adapterId: "ad-deleted" },
        type: "connection:presence:refresh",
      })
    )
    const { getTaskScheduler } = await import("./task-scheduler")
    const deleted = await reapOrphanedConnectionTasks(getTaskScheduler())
    expect(deleted).toEqual(["orphan"])
    expect(await schedulerDb.getTask("orphan")).toBeNull()
  })
})

it("pauses disabled adapters' presence schedules during boot instead of deleting them", async () => {
  await seedAdapter("disabled")
  await getDb().adapterInstances.update("disabled", { enabled: false })
  const task = makeTask({ id: "disabled-presence", payload: { adapterId: "disabled" } })
  await seedTask(task)
  const port = recordingPort()
  expect(await reapOrphanedConnectionTasks(port)).toEqual([])
  expect(port.pauseTask).toHaveBeenCalledWith("disabled-presence", {
    disabledAdapterId: "disabled",
    expectedUpdatedAt: task.updatedAt.toISOString(),
    expectedDefinitionRevision: null,
  })
  expect(port.updateTask).not.toHaveBeenCalled()
  expect(port.deleteTask).not.toHaveBeenCalled()
})

it("does not claim ownership of a user's existing pause during boot", async () => {
  await seedAdapter("disabled")
  await getDb().adapterInstances.update("disabled", { enabled: false })
  await seedTask(
    makeTask({ id: "manual-pause", status: "paused", payload: { adapterId: "disabled" } })
  )
  const port = recordingPort()
  await reapOrphanedConnectionTasks(port)
  expect(port.pauseTask).not.toHaveBeenCalled()
  expect(port.updateTask).not.toHaveBeenCalled()
})
