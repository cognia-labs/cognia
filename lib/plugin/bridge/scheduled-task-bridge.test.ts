/** @jest-environment jsdom */
// The bridge must never consult the write gate: the user consented to these
// tasks by enabling the plugin, and a quota refusal would half-register it.
const assertTaskWriteAllowed = jest.fn()
jest.mock("@/lib/scheduler/write-authority", () => ({
  ...jest.requireActual("@/lib/scheduler/write-authority"),
  assertTaskWriteAllowed: (...args: unknown[]) => assertTaskWriteAllowed(...args),
  authorizeTaskWrite: (...args: unknown[]) => assertTaskWriteAllowed(...args),
}))

import {
  registerScheduledTasksForPlugin,
  commitScheduledTasksForPlugin,
  unregisterScheduledTasksForPlugin,
  toTaskTrigger,
  type ScheduledTaskSchedulerPort,
} from "./scheduled-task-bridge"
import {
  listScheduledTaskDefs,
  __resetScheduledTaskRegistryForTesting,
} from "@/lib/plugin/scheduler/scheduled-task-registry"
import type {
  PluginManifest,
  PluginScheduledTaskDef,
} from "@cognia/plugin-contract/types/plugin/plugin"
import type { ScheduleActivation, SuspendedSchedules } from "@/lib/plugin/core/lifecycle-state"
import { taskPrecondition, type TaskPrecondition } from "@/lib/scheduler/lifecycle-plan"
import { SchedulerError } from "@/lib/scheduler/errors"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import type { CreateScheduledTaskInput, ScheduledTask } from "@/types/scheduler"

function makeManifest(scheduledTasks: PluginScheduledTaskDef[]): PluginManifest {
  return {
    id: "sched-plugin",
    name: "Sched Plugin",
    version: "0.0.0",
    description: "test",
    type: "frontend",
    permissions: [],
    capabilities: ["scheduler"],
    scheduledTasks,
  } as PluginManifest
}

/** Minimal in-memory fake of the scheduler port. */
function makeFakeScheduler(seed: ScheduledTask[] = []) {
  const tasks: ScheduledTask[] = [...seed]
  for (const task of tasks) task.updatedAt ??= new Date(0)
  let counter = 0
  const port: ScheduledTaskSchedulerPort & { tasks: ScheduledTask[] } = {
    tasks,
    getAllTasks: jest.fn(async () => tasks),
    setPluginScheduleRegistration: jest.fn(async () => {}),
    createTask: jest.fn(async (input: CreateScheduledTaskInput) => {
      const task = {
        ...input,
        id: input.id ?? `t${++counter}`,
        status: input.status ?? "active",
        updatedAt: new Date(),
      } as unknown as ScheduledTask
      tasks.push(task)
      return task
    }),
    updateTask: jest.fn(async (id, input, condition) => {
      const task = tasks.find((candidate) => candidate.id === id)
      if (!task || (condition && condition.expectedUpdatedAt !== task.updatedAt.toISOString()))
        return null
      Object.assign(task, input)
      task.updatedAt = new Date(task.updatedAt.getTime() + 1)
      task.definitionRevision = task.updatedAt.toISOString()
      if (input.trigger?.type === "interval") {
        task.nextRunAt = new Date(input.trigger.intervalMs ?? 0)
      }
      return task
    }),
    deleteTask: jest.fn(async (id: string) => {
      const i = tasks.findIndex((t) => t.id === id)
      if (i === -1) return false
      tasks.splice(i, 1)
      return true
    }),
    pauseTask: jest.fn(
      async (
        id: string,
        condition?: { expectedUpdatedAt: string; onPaused?: (at: string) => void }
      ) => {
        const task = tasks.find((row) => row.id === id)
        if (!task || condition?.expectedUpdatedAt !== task.updatedAt.toISOString()) return false
        task.status = "paused"
        task.updatedAt = new Date(task.updatedAt.getTime() + 1)
        task.definitionRevision = task.updatedAt.toISOString()
        condition?.onPaused?.(task.definitionRevision)
        return true
      }
    ),
    resumeTask: jest.fn(
      async (
        id: string,
        condition: {
          expectedDefinitionRevision: string
          onResumed?: (stamp: TaskPrecondition) => void
        }
      ) => {
        const task = tasks.find((row) => row.id === id)
        if (
          !task ||
          task.status !== "paused" ||
          condition.expectedDefinitionRevision !== task.definitionRevision
        )
          return false
        task.status = "active"
        task.updatedAt = new Date(task.updatedAt.getTime() + 1)
        task.definitionRevision = task.updatedAt.toISOString()
        condition.onResumed?.(taskPrecondition(task))
        return true
      }
    ),
  }
  return port
}

afterEach(() => {
  __resetScheduledTaskRegistryForTesting()
})

describe("toTaskTrigger", () => {
  const trig = (t: PluginScheduledTaskDef["trigger"]): PluginScheduledTaskDef => ({
    name: "x",
    handler: "h",
    trigger: t,
  })

  it("maps cron", () => {
    expect(toTaskTrigger(trig({ type: "cron", expression: "0 9 * * *", timezone: "UTC" }))).toEqual(
      {
        type: "cron",
        cronExpression: "0 9 * * *",
        timezone: "UTC",
      }
    )
  })
  it("maps interval seconds → ms", () => {
    expect(toTaskTrigger(trig({ type: "interval", seconds: 30 }))).toEqual({
      type: "interval",
      intervalMs: 30000,
    })
  })
  it("maps once", () => {
    const result = toTaskTrigger(trig({ type: "once", runAt: "2030-01-01T00:00:00Z" }))
    expect(result.type).toBe("once")
    expect(result.runAt).toBeInstanceOf(Date)
  })
  it("maps event", () => {
    expect(toTaskTrigger(trig({ type: "event", eventType: "thing", eventSource: "src" }))).toEqual({
      type: "event",
      eventType: "thing",
      eventSource: "src",
    })
  })
})

describe("registerScheduledTasksForPlugin", () => {
  const daily: PluginScheduledTaskDef = {
    name: "daily",
    handler: "doDaily",
    trigger: { type: "interval", seconds: 60 },
  }

  it.each([true, false])(
    "T120 retries incomplete activation cleanup only until a newer registration adopts the row (%p)",
    async (adopted) => {
      const { captureDatabaseScope } = await import("@/lib/db/schema")
      const scheduler = makeFakeScheduler()
      const activation: ScheduleActivation = {
        databaseName: captureDatabaseScope().databaseName,
        created: [],
        undo: [],
        suspended: [],
      }
      const create = scheduler.createTask
      scheduler.createTask = async (input) => {
        if (input.name === "later") throw new Error("save unavailable")
        return create(input)
      }
      jest.mocked(scheduler.deleteTask).mockRejectedValueOnce(new Error("cleanup unavailable"))
      const failed = await registerScheduledTasksForPlugin(
        makeManifest([daily, { ...daily, name: "later" }]),
        { scheduler, activation }
      )
      expect(failed.errors).toHaveLength(2)
      expect(activation.undo).toHaveLength(1)
      expect(scheduler.tasks).toHaveLength(1)
      const retry = structuredClone(activation)
      if (adopted) {
        const result = await registerScheduledTasksForPlugin(makeManifest([daily]), { scheduler })
        expect(result.skipped).toBe(1)
      }
      await unregisterScheduledTasksForPlugin("sched-plugin", { scheduler, activation: retry })
      expect(scheduler.tasks).toHaveLength(adopted ? 1 : 0)
      expect(listScheduledTaskDefs().map(({ def }) => def)).toEqual(adopted ? [daily] : [])
    }
  )

  it.each([60, 180])(
    "T120 a replay of the same activation keeps its original rollback ownership (%i s)",
    async (seconds) => {
      const { captureDatabaseScope } = await import("@/lib/db/schema")
      const scheduler = makeFakeScheduler()
      const activation: ScheduleActivation = {
        databaseName: captureDatabaseScope().databaseName,
        created: [],
        undo: [],
        suspended: [],
      }
      const manifest = makeManifest([daily])
      const options = { scheduler, activation }
      expect((await registerScheduledTasksForPlugin(manifest, options)).created).toBe(1)
      const replay = makeManifest([{ ...daily, trigger: { type: "interval", seconds } }])
      const result = await registerScheduledTasksForPlugin(replay, options)
      expect(result.errors).toEqual([])
      expect(seconds === 60 ? result.skipped : result.updated).toBe(1)
      await unregisterScheduledTasksForPlugin(manifest.id, options)
      expect(scheduler.tasks).toEqual([])
      expect(listScheduledTaskDefs()).toEqual([])
    }
  )

  it.each(["omitted", "empty"])(
    "pauses only its own runtime tasks when a replacement removes scheduling (%s)",
    async (mode) => {
      const scheduler = makeFakeScheduler()
      for (const pluginId of ["sched-plugin", "other-plugin"]) {
        await scheduler.createTask({
          name: "maintenance",
          type: "plugin",
          trigger: { type: "interval", intervalMs: 60000 },
          payload: { pluginId, handler: "run", args: {} },
          createdBy: { kind: "plugin", pluginId },
        })
      }
      const next = makeManifest([])
      next.capabilities = []
      if (mode === "omitted") delete next.scheduledTasks
      const result = await registerScheduledTasksForPlugin(next, { scheduler })
      expect(result).toMatchObject({ errors: [], updated: 1 })
      expect(scheduler.tasks.map((task) => task.status)).toEqual(["paused", "active"])
      expect(scheduler.deleteTask).not.toHaveBeenCalled()
    }
  )

  it("leaves a runtime task with the same name, handler and tags untouched", async () => {
    const runtime = {
      id: "runtime",
      name: daily.name,
      type: "plugin",
      tags: ["plugin:sched-plugin"],
      trigger: { type: "interval", intervalMs: 3600000 },
      payload: { pluginId: "sched-plugin", handler: daily.handler, args: { target: "runtime" } },
    } as unknown as ScheduledTask
    const scheduler = makeFakeScheduler([runtime])
    await registerScheduledTasksForPlugin(makeManifest([daily]), { scheduler })
    expect(scheduler.tasks).toHaveLength(2)
    expect(scheduler.updateTask).not.toHaveBeenCalled()
    expect(runtime.trigger.intervalMs).toBe(3600000)
    expect(scheduler.tasks[1].payload).toMatchObject({ manifestTaskId: "daily" })
  })

  it("adopts only a tagged legacy manifest row, then reconciles explicit IDs across renames", async () => {
    const scheduler = makeFakeScheduler([
      {
        id: "legacy",
        name: daily.name,
        type: "plugin",
        status: "paused",
        tags: ["plugin:sched-plugin"],
        trigger: { type: "interval", intervalMs: 60000 },
        payload: { pluginId: "sched-plugin", handler: daily.handler },
      } as unknown as ScheduledTask,
    ])
    await registerScheduledTasksForPlugin(makeManifest([{ ...daily, id: "digest" }]), { scheduler })
    await registerScheduledTasksForPlugin(
      makeManifest([{ ...daily, id: "digest", name: "renamed", handler: "v2" }]),
      { scheduler }
    )
    expect(scheduler.tasks).toHaveLength(1)
    expect(scheduler.tasks[0]).toMatchObject({
      id: "legacy",
      name: "renamed",
      status: "paused",
      payload: { manifestTaskId: "digest", handler: "v2" },
    })
  })

  it("rejects duplicate source IDs before creating any tasks or replacing definitions", async () => {
    const scheduler = makeFakeScheduler()
    const outcome = await registerScheduledTasksForPlugin(
      makeManifest([daily, { ...daily, name: "other", id: " daily " }]),
      { scheduler }
    )
    expect(outcome.errors[0]?.message).toMatch(/duplicate/i)
    expect(scheduler.createTask).not.toHaveBeenCalled()
    expect(listScheduledTaskDefs()).toHaveLength(0)
  })

  it("retires duplicate legacy clocks without changing runtime, user or ambiguous tasks", async () => {
    const legacy = {
      name: daily.name,
      type: "plugin",
      status: "active",
      updatedAt: new Date(),
      createdBy: { kind: "plugin", pluginId: "sched-plugin" },
      tags: ["plugin:sched-plugin"],
      trigger: { type: "interval", intervalMs: 60000 },
      payload: { pluginId: "sched-plugin", handler: daily.handler },
    }
    const scheduler = makeFakeScheduler([
      { ...legacy, id: "one" },
      { ...legacy, id: "two" },
      { ...legacy, id: "runtime", payload: { ...legacy.payload, args: {} } },
      { ...legacy, id: "manual", createdBy: { kind: "user" } },
      { ...legacy, id: "ambiguous", name: "special", createdBy: undefined },
    ] as unknown as ScheduledTask[])
    const result = await registerScheduledTasksForPlugin(makeManifest([daily]), { scheduler })
    expect(result.errors).toEqual([])
    expect(scheduler.tasks.slice(0, 2).filter((t) => t.status === "active")).toHaveLength(1)
    expect(scheduler.tasks.slice(2).map((t) => t.status)).toEqual(["active", "active", "active"])
    for (const task of scheduler.tasks.slice(2))
      expect(task.payload).not.toHaveProperty("manifestTaskId")
    expect(scheduler.pauseTask).toHaveBeenCalledTimes(1)
    expect(scheduler.deleteTask).not.toHaveBeenCalled()
  })

  it("retires duplicate source IDs and removed definitions even after a cold start", async () => {
    const scheduler = makeFakeScheduler()
    await registerScheduledTasksForPlugin(makeManifest([daily]), { scheduler })
    const original = scheduler.tasks[0]
    scheduler.tasks.push({ ...original, id: "duplicate", runCount: 15 })
    await registerScheduledTasksForPlugin(makeManifest([daily]), { scheduler })
    expect(original.status).toBe("active")
    expect(scheduler.tasks[1]).toMatchObject({ status: "paused", runCount: 15 })
    await registerScheduledTasksForPlugin(makeManifest([{ ...daily, id: "replace" }]), {
      scheduler,
    })
    expect(scheduler.tasks.map((t) => t.status)).toEqual(["paused", "paused", "active"])
    __resetScheduledTaskRegistryForTesting()
    await registerScheduledTasksForPlugin(makeManifest([]), { scheduler })
    expect(scheduler.tasks.map((t) => t.status)).toEqual(["paused", "paused", "paused"])
    expect(scheduler.pauseTask).toHaveBeenCalledTimes(3)
    expect(scheduler.deleteTask).not.toHaveBeenCalled()
  })

  it("keeps the old clock and registry when activation or retirement fails", async () => {
    const scheduler = makeFakeScheduler()
    await registerScheduledTasksForPlugin(makeManifest([daily]), { scheduler })
    jest.mocked(scheduler.createTask).mockRejectedValueOnce(new Error("storage unavailable"))
    const failed = await registerScheduledTasksForPlugin(
      makeManifest([{ ...daily, id: "replacement" }]),
      { scheduler }
    )
    expect(failed.errors).toHaveLength(1)
    expect(scheduler.pauseTask).not.toHaveBeenCalled()
    expect(listScheduledTaskDefs().map(({ def }) => def)).toEqual([daily])
    jest.mocked(scheduler.pauseTask).mockResolvedValueOnce(false)
    const conflict = await registerScheduledTasksForPlugin(makeManifest([]), { scheduler })
    expect(conflict.errors).toHaveLength(1)
    expect(scheduler.tasks[0].status).toBe("active")
    expect(listScheduledTaskDefs().map(({ def }) => def)).toEqual([daily])
  })

  it.each(["conflict", "error", "later user pause"])(
    "rolls back only its own pauses if the second retirement fails with %s",
    async (failure) => {
      const scheduler = makeFakeScheduler()
      const original = [daily, { ...daily, name: "weekly" }]
      await registerScheduledTasksForPlugin(makeManifest(original), { scheduler })
      const pause = scheduler.pauseTask.bind(scheduler)
      let calls = 0
      scheduler.pauseTask = async (id, condition) => {
        if (++calls === 1) return pause(id, condition)
        if (failure === "error") throw new Error("pause failed")
        if (failure === "later user pause") {
          const first = scheduler.tasks[0]
          await pause(first.id, taskPrecondition(first))
        }
        return false
      }
      const result = await registerScheduledTasksForPlugin(makeManifest([]), { scheduler })
      expect(result.errors.length).toBeGreaterThan(0)
      expect(scheduler.tasks.map((task) => task.status)).toEqual([
        failure === "later user pause" ? "paused" : "active",
        "active",
      ])
      expect(listScheduledTaskDefs().map(({ def }) => def)).toEqual(original)
    }
  )

  it("withdraws additions and restores changed schedules when retirement fails", async () => {
    const scheduler = makeFakeScheduler()
    const original = [daily, { ...daily, name: "weekly" }]
    await registerScheduledTasksForPlugin(makeManifest(original), { scheduler })
    jest.mocked(scheduler.pauseTask).mockResolvedValueOnce(false)
    const revised = makeManifest([
      { ...daily, trigger: { type: "interval", seconds: 600 } },
      { ...daily, name: "extra" },
    ])
    const result = await registerScheduledTasksForPlugin(revised, { scheduler })
    expect(result.errors).toHaveLength(1)
    expect(
      scheduler.tasks.map((task) => [task.name, task.status, task.trigger.intervalMs])
    ).toEqual([
      ["daily", "active", 60000],
      ["weekly", "active", 60000],
    ])
    expect(listScheduledTaskDefs().map(({ def }) => def)).toEqual(original)
  })

  it.each(["refused", "failed after commit"])(
    "returns earlier resumptions to suspension if a later one is %s",
    async (failure) => {
      const scheduler = makeFakeScheduler()
      const manifest = makeManifest([daily, { ...daily, name: "weekly" }])
      await registerScheduledTasksForPlugin(manifest, { scheduler })
      const suspended = new Map<string, string>()
      const onSuspend = async (snapshot: SuspendedSchedules) => {
        for (const [id, revision] of snapshot) suspended.set(id, revision)
      }
      await unregisterScheduledTasksForPlugin(manifest.id, { scheduler, onSuspend })
      const resume = scheduler.resumeTask.bind(scheduler)
      scheduler.resumeTask = async (id, condition) => {
        if (id === scheduler.tasks[0].id) return resume(id, condition)
        if (failure === "refused") return false
        await resume(id, condition)
        throw new Error("timer unavailable")
      }
      const report = await registerScheduledTasksForPlugin(manifest, {
        scheduler,
        resume: Array.from(suspended),
        onSuspend,
      })
      expect(report.errors).toHaveLength(1)
      expect(listScheduledTaskDefs()).toEqual([])
      expect(scheduler.tasks.map((row) => row.status)).toEqual(["paused", "paused"])
      scheduler.resumeTask = resume
      const retry = await registerScheduledTasksForPlugin(manifest, {
        scheduler,
        resume: Array.from(suspended),
        onSuspend,
      })
      expect(retry.errors).toEqual([])
      expect(scheduler.tasks.map((row) => row.status)).toEqual(["active", "active"])
    }
  )

  it("serializes activation and retains exactly one registration per ID", async () => {
    const scheduler = makeFakeScheduler()
    const manifest = makeManifest([daily])
    const results = await Promise.all(
      [1, 2].map(() => registerScheduledTasksForPlugin(manifest, { scheduler }))
    )
    expect(results.map((result) => result.errors)).toEqual([[], []])
    expect(scheduler.tasks).toHaveLength(1)
    expect(scheduler.createTask).toHaveBeenCalledTimes(1)
    expect(scheduler.tasks[0].id).toContain("sched-plugin")
    expect(listScheduledTaskDefs()).toHaveLength(1)
  })

  it("creates a plugin task per def and records the defs", async () => {
    const scheduler = makeFakeScheduler()
    const manifest = makeManifest([
      { name: "daily", handler: "doDaily", trigger: { type: "interval", seconds: 60 } },
    ])
    const result = await registerScheduledTasksForPlugin(manifest, { scheduler })
    expect(result.created).toBe(1)
    expect(result.updated).toBe(0)
    expect(scheduler.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "plugin",
        name: "daily",
        payload: { pluginId: "sched-plugin", handler: "doDaily", manifestTaskId: "daily" },
      })
    )
    expect(listScheduledTaskDefs()).toHaveLength(1)
  })

  it("attributes the rows to the plugin without passing the write gate", async () => {
    const scheduler = makeFakeScheduler()
    await registerScheduledTasksForPlugin(
      makeManifest([{ name: "daily", handler: "h", trigger: { type: "interval", seconds: 60 } }]),
      { scheduler }
    )
    expect(scheduler.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ createdBy: { kind: "plugin", pluginId: "sched-plugin" } })
    )
    expect(assertTaskWriteAllowed).not.toHaveBeenCalled()
  })

  it("maps the def's retry and timeout onto the scheduler config", async () => {
    const scheduler = makeFakeScheduler()
    await registerScheduledTasksForPlugin(
      makeManifest([
        {
          name: "daily",
          handler: "h",
          trigger: { type: "interval", seconds: 60 },
          timeout: 30,
          retry: { maxAttempts: 2, delaySeconds: 10 },
        },
      ]),
      { scheduler }
    )
    expect(scheduler.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        config: { timeout: 30_000, maxRetries: 2, retryDelay: 10_000 },
      })
    )
  })

  it("leaves the scheduler's defaults alone when the def sets neither", async () => {
    const scheduler = makeFakeScheduler()
    await registerScheduledTasksForPlugin(
      makeManifest([{ name: "daily", handler: "h", trigger: { type: "interval", seconds: 60 } }]),
      { scheduler }
    )
    expect(
      (scheduler.createTask as jest.Mock).mock.calls[0][0] as CreateScheduledTaskInput
    ).not.toHaveProperty("config")
  })

  it("re-arms an existing row whose retry changed, and skips one that matches", async () => {
    const seed = (config: Record<string, unknown>) =>
      ({
        id: "existing",
        name: "daily",
        type: "plugin",
        trigger: { type: "interval", intervalMs: 60_000 },
        payload: { pluginId: "sched-plugin", handler: "doDaily", manifestTaskId: "daily" },
        config,
      }) as unknown as ScheduledTask
    const manifest = makeManifest([
      {
        name: "daily",
        handler: "doDaily",
        trigger: { type: "interval", seconds: 60 },
        retry: { maxAttempts: 3, delaySeconds: 5 },
      },
    ])

    const stale = makeFakeScheduler([seed({ timeout: 300_000, maxRetries: 0, retryDelay: 60_000 })])
    const result = await registerScheduledTasksForPlugin(manifest, { scheduler: stale })
    expect(result.updated).toBe(1)
    expect(stale.updateTask).toHaveBeenCalledWith(
      "existing",
      {
        config: { maxRetries: 3, retryDelay: 5_000 },
      },
      {
        expectedUpdatedAt: new Date(0).toISOString(),
        expectedDefinitionRevision: null,
        onSaved: expect.any(Function),
      }
    )

    const current = makeFakeScheduler([
      seed({ timeout: 300_000, maxRetries: 3, retryDelay: 5_000 }),
    ])
    const again = await registerScheduledTasksForPlugin(manifest, { scheduler: current })
    expect(again.skipped).toBe(1)
    expect(current.updateTask).not.toHaveBeenCalled()
  })

  it("is idempotent — skips a def whose task already exists", async () => {
    const scheduler = makeFakeScheduler([
      {
        id: "existing",
        name: "daily",
        type: "plugin",
        trigger: { type: "interval", intervalMs: 60_000 },
        payload: { pluginId: "sched-plugin", handler: "doDaily", manifestTaskId: "daily" },
      } as unknown as ScheduledTask,
    ])
    const manifest = makeManifest([
      { name: "daily", handler: "doDaily", trigger: { type: "interval", seconds: 60 } },
    ])
    const result = await registerScheduledTasksForPlugin(manifest, { scheduler })
    expect(result.created).toBe(0)
    expect(result.skipped).toBe(1)
    expect(scheduler.createTask).not.toHaveBeenCalled()
  })

  it("creates a paused task atomically when defaultEnabled is false", async () => {
    const scheduler = makeFakeScheduler()
    const manifest = makeManifest([
      {
        name: "off",
        handler: "h",
        defaultEnabled: false,
        trigger: { type: "interval", seconds: 60 },
      },
    ])
    await registerScheduledTasksForPlugin(manifest, { scheduler })
    expect(scheduler.tasks[0].status).toBe("paused")
    expect(scheduler.pauseTask).not.toHaveBeenCalled()
  })

  it("checks persisted rows for an empty manifest without mutating an empty scheduler", async () => {
    const scheduler = makeFakeScheduler()
    const result = await registerScheduledTasksForPlugin(makeManifest([]), { scheduler })
    expect(result).toEqual({ created: 0, skipped: 0, updated: 0, errors: [] })
    expect(scheduler.getAllTasks).toHaveBeenCalledTimes(1)
    expect(scheduler.createTask).not.toHaveBeenCalled()
    expect(scheduler.updateTask).not.toHaveBeenCalled()
    expect(scheduler.pauseTask).not.toHaveBeenCalled()
    expect(scheduler.deleteTask).not.toHaveBeenCalled()
  })

  it("updates and re-arms an existing task when the manifest trigger changes", async () => {
    const scheduler = makeFakeScheduler([
      {
        id: "existing",
        name: "daily",
        type: "plugin",
        trigger: { type: "interval", intervalMs: 60_000 },
        payload: { pluginId: "sched-plugin", handler: "doDaily", manifestTaskId: "daily" },
      } as unknown as ScheduledTask,
    ])
    const manifest = makeManifest([
      { name: "daily", handler: "doDaily", trigger: { type: "interval", seconds: 300 } },
    ])

    const result = await registerScheduledTasksForPlugin(manifest, { scheduler })

    expect(result.updated).toBe(1)
    expect(scheduler.updateTask).toHaveBeenCalledWith(
      "existing",
      {
        trigger: { type: "interval", intervalMs: 300_000 },
      },
      {
        expectedUpdatedAt: new Date(0).toISOString(),
        expectedDefinitionRevision: null,
        onSaved: expect.any(Function),
      }
    )
    expect(scheduler.tasks[0].trigger).toEqual({ type: "interval", intervalMs: 300_000 })
    expect(scheduler.tasks[0].nextRunAt).toEqual(new Date(300_000))
  })
})

describe("persisted plugin schedules", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })

  async function overlappingRegistrations() {
    const { captureDatabaseScope } = await import("@/lib/db/schema")
    const { getTaskScheduler, stopTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
    await restoreDb()
    const scheduler = getTaskScheduler()
    await scheduler.initialize()
    const open = () => {
      const activation: ScheduleActivation = {
        databaseName: captureDatabaseScope().databaseName,
        created: [],
        undo: [],
        suspended: [],
      }
      return { scheduler, activation, onCreated: (id: string) => activation.created.push(id) }
    }
    const manifest = (...names: string[]) =>
      makeManifest(
        names.map((name) => ({
          name,
          handler: "run",
          trigger: { type: "interval" as const, seconds: 60 },
        }))
      )
    return { scheduler, stopTaskScheduler, first: open(), second: open(), manifest }
  }

  it.each(["commit first", "withdraw first", "user paused", "user paused during retirement"])(
    "T120 restores only a plugin-retired clock when a newer manifest re-adopts it (%s)",
    async (order) => {
      const { scheduler, stopTaskScheduler, first, second, manifest } =
        await overlappingRegistrations()
      const original = manifest("x")
      try {
        expect((await registerScheduledTasksForPlugin(original, { scheduler })).errors).toEqual([])
        const [initial] = await scheduler.getAllTasks("plugin")
        if (order === "user paused") await scheduler.pauseTask(initial.id)
        expect((await registerScheduledTasksForPlugin(manifest(), first)).errors).toEqual([])
        expect(scheduler.getStatus().scheduledCount).toBe(0)
        if (order === "user paused during retirement") await scheduler.pauseTask(initial.id)
        expect((await registerScheduledTasksForPlugin(original, second)).errors).toEqual([])
        if (order === "commit first") await commitScheduledTasksForPlugin(original.id, second)
        await unregisterScheduledTasksForPlugin(original.id, first)
        if (order !== "commit first") await commitScheduledTasksForPlugin(original.id, second)
        const paused = order.startsWith("user paused")
        expect(await scheduler.getAllTasks("plugin")).toMatchObject([
          { id: initial.id, status: paused ? "paused" : "active" },
        ])
        expect(listScheduledTaskDefs().map(({ def }) => def.name)).toEqual(["x"])
        expect(scheduler.getStatus().scheduledCount).toBe(paused ? 0 : 1)
      } finally {
        stopTaskScheduler()
      }
    }
  )

  it.each(["new", "existing", "retired", "unchanged replay"])(
    "T120 keeps reminder changes while withdrawing the %s schedule",
    async (mode) => {
      const { scheduler, stopTaskScheduler, first, second, manifest } =
        await overlappingRegistrations()
      const original = manifest("x")
      const proposed = manifest("x")
      proposed.scheduledTasks![0].trigger = { type: "interval", seconds: 180 }
      try {
        if (mode !== "new") await registerScheduledTasksForPlugin(original, { scheduler })
        await registerScheduledTasksForPlugin(mode === "retired" ? manifest() : proposed, first)
        if (mode === "unchanged replay") await registerScheduledTasksForPlugin(proposed, second)
        const [pending] = await scheduler.getAllTasks("plugin")
        await scheduler.updateTask(
          pending.id,
          { notification: { dueReminder: false } },
          { source: "user" }
        )
        if (mode === "unchanged replay")
          await unregisterScheduledTasksForPlugin(original.id, second)
        await unregisterScheduledTasksForPlugin(original.id, first)
        expect(await scheduler.getTask(pending.id)).toMatchObject({
          notification: { dueReminder: false },
          trigger: { intervalMs: mode === "new" ? 180_000 : 60_000 },
          status: mode === "new" ? "paused" : "active",
        })
        expect(scheduler.getStatus().scheduledCount).toBe(mode === "new" ? 0 : 1)
        expect(listScheduledTaskDefs()).toHaveLength(mode === "new" ? 0 : 1)
      } finally {
        stopTaskScheduler()
      }
    }
  )

  it.each(["older first", "newer first", "arm failure", "arm failure older first"])(
    "T120 releases a failed replacement before either activation cleans up (%s)",
    async (order) => {
      const { scheduler, stopTaskScheduler, first, second, manifest } =
        await overlappingRegistrations()
      const original = manifest("x")
      const create = scheduler.createTask.bind(scheduler)
      try {
        expect((await registerScheduledTasksForPlugin(original, first)).errors).toEqual([])
        jest.spyOn(scheduler, "createTask").mockImplementationOnce(async (input) => {
          if (!order.startsWith("arm failure")) throw new Error("save failed")
          const task = await create(input)
          throw SchedulerError.taskSavedNotScheduled(task.id, task.name, new Error("arm failed"))
        })
        expect(
          (await registerScheduledTasksForPlugin(manifest("x", "y"), second)).errors
        ).toHaveLength(1)
        for (const options of order.endsWith("older first") ? [first, second] : [second, first]) {
          await unregisterScheduledTasksForPlugin(original.id, options)
        }
        expect(await scheduler.getAllTasks("plugin")).toEqual([])
        expect(listScheduledTaskDefs()).toEqual([])
        expect(scheduler.getStatus().scheduledCount).toBe(0)
      } finally {
        stopTaskScheduler()
      }
    }
  )

  it.each([{ config: { maxQueueSize: 27 } }, { payload: { args: { localSetting: "kept" } } }])(
    "T120 preserves unrelated plugin settings during rollback (%p)",
    async (patch) => {
      const { scheduler, stopTaskScheduler, first, manifest } = await overlappingRegistrations()
      const original = manifest("x")
      const proposed = manifest("x")
      proposed.scheduledTasks![0].trigger = { type: "interval", seconds: 180 }
      try {
        await registerScheduledTasksForPlugin(original, { scheduler })
        await registerScheduledTasksForPlugin(proposed, first)
        const [pending] = await scheduler.getAllTasks("plugin")
        await scheduler.updateTask(pending.id, patch, { source: "user" })
        await unregisterScheduledTasksForPlugin(original.id, first)
        expect(await scheduler.getTask(pending.id)).toMatchObject({
          ...patch,
          trigger: { intervalMs: 60_000 },
          status: "active",
        })
      } finally {
        stopTaskScheduler()
      }
    }
  )

  it.each(
    [
      { values: [60, 60], order: [0, 1] },
      { values: [60, 180], order: [1, 0] },
      { values: [60, 180], order: [0, 1] },
      { values: [60, 60, 60], order: [0, 1, 2] },
      { values: [60, 60, 180], order: [2, 1, 0] },
      { values: [60, 60, 180], order: [2, 0, 1] },
      { values: [60, 180, 240], order: [0, 1, 2] },
      { values: [60, 180, 240], order: [0, 2, 1] },
      { values: [60, 180, 240], order: [1, 2, 0] },
      { values: [60, 180, 240], order: [2, 1, 0] },
      { values: [60, 180, 240], order: [2, 0, 1] },
      { values: [60, 180, 240], order: [1, 0, 2] },
    ].flatMap((scenario) => [false, true].map((committed) => ({ ...scenario, committed })))
  )(
    "T120 unwinds all open activations $values in order $order (committed $committed)",
    async ({ values, order, committed }) => {
      const { getTaskScheduler, stopTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
      const { captureDatabaseScope } = await import("@/lib/db/schema")
      await restoreDb()
      const scheduler = getTaskScheduler()
      const active = new Map<number, ScheduleActivation>()
      const manifest = (seconds: number) =>
        makeManifest([
          { id: "same", name: "report", handler: "run", trigger: { type: "interval", seconds } },
        ])
      try {
        await scheduler.initialize()
        if (committed)
          expect(
            (await registerScheduledTasksForPlugin(manifest(120), { scheduler })).errors
          ).toEqual([])
        for (const [index, seconds] of values.entries()) {
          const activation: ScheduleActivation = {
            databaseName: captureDatabaseScope().databaseName,
            created: [],
            undo: [],
            suspended: [],
          }
          expect(
            (await registerScheduledTasksForPlugin(manifest(seconds), { scheduler, activation }))
              .errors
          ).toEqual([])
          active.set(index, structuredClone(activation))
        }
        for (const index of order) {
          await unregisterScheduledTasksForPlugin("sched-plugin", {
            scheduler,
            activation: active.get(index)!,
          })
          active.delete(index)
          const last = Array.from(active.keys()).at(-1)
          const expected = last === undefined ? (committed ? [120] : []) : [values[last]]
          expect(
            (await scheduler.getAllTasks("plugin")).map((task) => task.trigger.intervalMs)
          ).toEqual(expected.map((seconds) => seconds * 1000))
          expect(listScheduledTaskDefs().map(({ def }) => def.trigger)).toEqual(
            expected.map((seconds) => ({ type: "interval", seconds }))
          )
          expect(scheduler.getStatus().scheduledCount).toBe(expected.length)
        }
      } finally {
        await stopTaskScheduler()
      }
    }
  )

  it("T120 commits a later activation across a registry restart and retires abandoned receipts", async () => {
    const { getTaskScheduler, stopTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
    const { captureDatabaseScope, getDb } = await import("@/lib/db/schema")
    await restoreDb()
    const scheduler = getTaskScheduler()
    const pending: ScheduleActivation[] = []
    try {
      const manifest = makeManifest([
        { id: "same", name: "report", handler: "run", trigger: { type: "interval", seconds: 60 } },
      ])
      for (let index = 0; index < 3; index++) {
        __resetScheduledTaskRegistryForTesting()
        const activation: ScheduleActivation = {
          databaseName: captureDatabaseScope().databaseName,
          created: [],
          undo: [],
          suspended: [],
        }
        await registerScheduledTasksForPlugin(manifest, { scheduler, activation })
        pending.push(activation)
      }
      const latest = pending.at(-1)!
      await commitScheduledTasksForPlugin(manifest.id, { scheduler, activation: latest })
      for (const activation of pending) {
        await unregisterScheduledTasksForPlugin(manifest.id, { scheduler, activation })
      }
      const [row] = await getDb().scheduledTasks.toArray()
      expect(row.pluginRegistration).toStrictEqual({ id: latest.registrationId })
      expect(row.status).toBe("active")
      expect(listScheduledTaskDefs()).toHaveLength(1)
    } finally {
      await stopTaskScheduler()
    }
  })

  it.each([
    { replay: 60, rollback: "first", expected: 60, isolated: false },
    { replay: 180, rollback: "first", expected: 180, isolated: false },
    { replay: 180, rollback: "second", expected: 60, isolated: false },
    { replay: 60, rollback: "second", expected: 60, isolated: false },
    { replay: 60, rollback: "first", expected: 60, isolated: true },
    { replay: 180, rollback: "first", expected: 180, isolated: true },
    { replay: 60, rollback: "interrupted save", expected: 60, isolated: true },
  ])(
    "T120 only the current activation can roll back a manifest ($replay s, $rollback, isolated $isolated)",
    async ({ replay, rollback, expected, isolated }) => {
      const { getTaskScheduler, stopTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
      const { captureDatabaseScope, getDb } = await import("@/lib/db/schema")
      await restoreDb()
      const scheduler = getTaskScheduler()
      const interrupted = rollback === "interrupted save"
      const register = async (seconds: number, registerTasks = registerScheduledTasksForPlugin) => {
        const activation: ScheduleActivation = {
          databaseName: captureDatabaseScope().databaseName,
          created: [],
          undo: [],
          suspended: [],
        }
        const manifest = makeManifest([
          { id: "same", name: "report", handler: "run", trigger: { type: "interval", seconds } },
        ])
        const result = await registerTasks(manifest, {
          scheduler,
          activation,
          onCreated: (id) => activation.created.push(id),
        })
        if (interrupted && registerTasks === registerScheduledTasksForPlugin) {
          expect(result.errors).toHaveLength(1)
          expect(activation.created).toHaveLength(1)
        } else expect(result.errors).toEqual([])
        return activation
      }
      try {
        await scheduler.initialize()
        if (interrupted) {
          const create = scheduler.createTask.bind(scheduler)
          jest.spyOn(scheduler, "createTask").mockImplementationOnce(async (input) => {
            const task = await create(input)
            throw SchedulerError.taskSavedNotScheduled(task.id, task.name, new Error("arm failed"))
          })
        }
        const first = await register(60)
        const [initial] = await scheduler.getAllTasks("plugin")
        let replayBridge = registerScheduledTasksForPlugin
        let replayDefs = listScheduledTaskDefs
        if (isolated) {
          await jest.isolateModulesAsync(async () => {
            replayBridge = (await import("./scheduled-task-bridge")).registerScheduledTasksForPlugin
            replayDefs = (await import("../scheduler/scheduled-task-registry"))
              .listScheduledTaskDefs
          })
          expect(replayDefs()).toEqual([])
          expect(listScheduledTaskDefs()).toHaveLength(interrupted ? 0 : 1)
        }
        const second = await register(replay, replayBridge)
        if (replay === 60) expect(await scheduler.getTask(initial.id)).toEqual(initial)
        expect(JSON.stringify(await scheduler.exportTasks())).not.toContain(second.registrationId!)
        const activation = rollback === "second" ? second : first
        await unregisterScheduledTasksForPlugin("sched-plugin", {
          scheduler,
          activation: structuredClone(activation),
        })
        expect(await scheduler.getAllTasks("plugin")).toMatchObject([
          { status: "active", trigger: { intervalMs: expected * 1000 } },
        ])
        expect((await getDb().scheduledTasks.get(initial.id))?.pluginRegistration?.id).toBe(
          rollback === "second" ? first.registrationId : second.registrationId
        )
        expect(replayDefs()).toMatchObject([
          { pluginId: "sched-plugin", def: { trigger: { seconds: expected } } },
        ])
        expect(scheduler.getStatus().scheduledCount).toBe(1)
      } finally {
        await stopTaskScheduler()
      }
    }
  )
  it("refuses to undo a later user pause or delete a replacement using the same task ID", async () => {
    const { getTaskScheduler, stopTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
    const { captureDatabaseScope } = await import("@/lib/db/schema")
    await restoreDb()
    const scheduler = getTaskScheduler()
    const def = {
      name: "existing",
      handler: "run",
      trigger: { type: "interval" as const, seconds: 60 },
    }
    const previous = makeManifest([def])
    const next = makeManifest([def, { ...def, name: "new" }])
    const activation: ScheduleActivation = {
      databaseName: captureDatabaseScope().databaseName,
      created: [],
      undo: [],
      suspended: [],
    }
    try {
      await registerScheduledTasksForPlugin(previous, { scheduler })
      await unregisterScheduledTasksForPlugin(previous.id, { scheduler, onSuspend: async () => {} })
      const outcome = await registerScheduledTasksForPlugin(next, {
        scheduler,
        activation,
        onCreated: (id) => activation.created.push(id),
      })
      expect(outcome.errors).toEqual([])
      const rows = await scheduler.getAllTasks("plugin")
      const existing = rows.find((row) => row.name === "existing")!
      const created = rows.find((row) => row.name === "new")!
      expect(await scheduler.pauseTask(existing.id)).toBe(true)
      const userPause = await scheduler.getTask(existing.id)
      expect(await scheduler.deleteTask(created.id)).toBe(true)
      const replacement = await scheduler.createTask({
        id: created.id,
        type: created.type,
        name: "replacement",
        createdBy: created.createdBy,
        trigger: created.trigger,
        payload: created.payload,
      })
      await expect(
        unregisterScheduledTasksForPlugin(next.id, {
          scheduler,
          activation: { ...activation, databaseName: "different" },
        })
      ).rejects.toThrow("another database")
      await expect(
        unregisterScheduledTasksForPlugin(next.id, { scheduler, activation })
      ).rejects.toThrow("changed during rollback")
      expect(activation.undo).toEqual([])
      await unregisterScheduledTasksForPlugin(next.id, { scheduler, activation })
      expect(await scheduler.getTask(existing.id)).toEqual(userPause)
      expect(await scheduler.getTask(replacement.id)).toMatchObject({
        name: "replacement",
        definitionRevision: replacement.definitionRevision,
      })
    } finally {
      stopTaskScheduler()
    }
  })

  it("keeps natural expiration terminal while resuming the remaining plugin tasks", async () => {
    const { getTaskScheduler, stopTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
    const { schedulerDb } = await import("@/lib/scheduler/scheduler-db")
    await restoreDb()
    const manifest = makeManifest(
      ["expired", "live"].map((name) => ({
        name,
        handler: "run",
        trigger: { type: "interval", seconds: 60 },
      }))
    )
    const scheduler = getTaskScheduler()
    try {
      expect((await registerScheduledTasksForPlugin(manifest, { scheduler })).errors).toEqual([])
      const rows = await scheduler.getAllTasks("plugin")
      const expired = rows.find((row) => row.name === "expired")!
      await schedulerDb.mutateTask(expired.id, () => ({ endAt: new Date(0) }))
      await unregisterScheduledTasksForPlugin(manifest.id, { scheduler, onSuspend: async () => {} })
      expect((await registerScheduledTasksForPlugin(manifest, { scheduler })).errors).toEqual([])
      expect(await scheduler.getTask(expired.id)).toMatchObject({
        status: "expired",
        lastTerminalReason: "ended",
      })
      const live = rows.find((row) => row.name === "live")!
      expect((await scheduler.getTask(live.id))?.status).toBe("active")
    } finally {
      stopTaskScheduler()
    }
  })

  it.each(["legacy", "manifest"])("refuses a concurrent change to a %s binding", async (kind) => {
    const { getTaskScheduler, stopTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
    await restoreDb()
    const scheduler = getTaskScheduler()
    const task = await scheduler.createTask({
      type: "plugin",
      name: "report",
      status: "paused",
      trigger: { type: "interval", intervalMs: 60000 },
      payload: {
        pluginId: "sched-plugin",
        handler: "run",
        ...(kind === "manifest" ? { manifestTaskId: "report" } : {}),
      },
      createdBy: { kind: "plugin", pluginId: "sched-plugin" },
      tags: ["plugin:sched-plugin"],
    })
    const list = scheduler.getAllTasks.bind(scheduler)
    const scan = jest.spyOn(scheduler, "getAllTasks").mockImplementationOnce(async () => {
      const rows = await list("plugin")
      await scheduler.updateTask(
        task.id,
        {
          trigger: { type: "interval", intervalMs: 300000 },
          payload: { pluginId: "sched-plugin", handler: "run", args: { target: "runtime" } },
        },
        { replace: true }
      )
      rows[0].updatedAt = (await scheduler.getTask(task.id))!.updatedAt
      return rows
    })
    try {
      const manifest = makeManifest([
        { name: "report", handler: "run", trigger: { type: "interval", seconds: 120 } },
      ])
      const result = await registerScheduledTasksForPlugin(manifest, { scheduler })
      const saved = await scheduler.getTask(task.id)
      expect(saved?.payload).toEqual({
        pluginId: "sched-plugin",
        handler: "run",
        args: { target: "runtime" },
      })
      expect(saved?.trigger.intervalMs).toBe(300000)
      expect(result.errors).toHaveLength(1)
      expect(listScheduledTaskDefs()).toEqual([])
    } finally {
      scan.mockRestore()
      await stopTaskScheduler()
    }
  })
  it.each(["suspend", "delete"])(
    "preserves a concurrent edit during %s when timestamps coincide",
    async (action) => {
      const { getTaskScheduler, stopTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
      await restoreDb()
      const scheduler = getTaskScheduler()
      const manifest = makeManifest([
        { name: "sync", handler: "run", trigger: { type: "interval", seconds: 60 } },
      ])
      try {
        await registerScheduledTasksForPlugin(manifest, { scheduler })
        const [current] = await scheduler.getAllTasks("plugin")
        const list = scheduler.getAllTasks.bind(scheduler)
        const scan = jest.spyOn(scheduler, "getAllTasks").mockImplementationOnce(async () => {
          const rows = await list("plugin")
          const latest = await scheduler.updateTask(current.id, {
            trigger: { type: "interval", intervalMs: 180000 },
          })
          rows[0].updatedAt = latest!.updatedAt
          return rows
        })
        const receipt = jest.fn()
        try {
          await expect(
            unregisterScheduledTasksForPlugin(manifest.id, {
              scheduler,
              onSuspend: action === "suspend" ? receipt : undefined,
            })
          ).rejects.toThrow(action)
          expect(receipt).not.toHaveBeenCalled()
          expect(await scheduler.getTask(current.id)).toMatchObject({
            status: "active",
            trigger: { intervalMs: 180000 },
          })
        } finally {
          scan.mockRestore()
        }
      } finally {
        await stopTaskScheduler()
      }
    }
  )

  it.each([false, true])(
    "recovers a failed suspension receipt without undoing a user pause (%s)",
    async (userPaused) => {
      const { getTaskScheduler, stopTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
      await restoreDb()
      const manifest = makeManifest([
        {
          name: "sync",
          handler: "run",
          defaultEnabled: true,
          trigger: { type: "interval", seconds: 60 },
        },
      ])
      try {
        const scheduler = getTaskScheduler()
        expect((await registerScheduledTasksForPlugin(manifest, { scheduler })).errors).toEqual([])
        const [active] = await scheduler.getAllTasks("plugin")
        expect(active.status).toBe("active")
        await expect(
          unregisterScheduledTasksForPlugin(manifest.id, {
            scheduler,
            onSuspend: async () => {
              throw new Error("save interrupted")
            },
          })
        ).rejects.toThrow("save interrupted")
        const [paused] = await scheduler.getAllTasks("plugin")
        expect(paused.status).toBe("paused")
        expect(paused).not.toHaveProperty("pluginSuspension")
        if (userPaused) expect(await scheduler.pauseTask(active.id)).toBe(true)
        await stopTaskScheduler()
        const fresh = getTaskScheduler()
        let resume: SuspendedSchedules | undefined
        await unregisterScheduledTasksForPlugin(manifest.id, {
          scheduler: fresh,
          onSuspend: async (rows) => {
            resume = rows
          },
        })
        expect(resume).toEqual(userPaused ? undefined : [[active.id, paused.definitionRevision]])
        expect(
          (await registerScheduledTasksForPlugin(manifest, { scheduler: fresh, resume })).errors
        ).toEqual([])
        const [final] = await fresh.getAllTasks("plugin")
        expect(final).toMatchObject({ id: active.id, status: userPaused ? "paused" : "active" })
      } finally {
        await stopTaskScheduler()
      }
    }
  )

  it.each(["run", "rename", "rename during replay", "manual reschedule"])(
    "T120 retires clocks created during failed activation after %s without losing history",
    async (action) => {
      const { getTaskScheduler, stopTaskScheduler, registerTaskExecutor, unregisterTaskExecutor } =
        await import("@/lib/scheduler/task-scheduler")
      const { captureDatabaseScope } = await import("@/lib/db/schema")
      await restoreDb()
      const scheduler = getTaskScheduler()
      const manifest = makeManifest([
        { name: "job", handler: "run", trigger: { type: "interval", seconds: 60 } },
      ])
      const activation: ScheduleActivation = {
        databaseName: captureDatabaseScope().databaseName,
        created: [],
        undo: [],
        suspended: [],
      }
      const opts = { scheduler, activation, onCreated: (id: string) => activation.created.push(id) }
      try {
        await scheduler.initialize()
        expect((await registerScheduledTasksForPlugin(manifest, opts)).errors).toEqual([])
        const [task] = await scheduler.getAllTasks("plugin")
        expect(scheduler.getStatus().scheduledCount).toBe(1)
        const replay: ScheduleActivation = {
          databaseName: activation.databaseName,
          created: [],
          undo: [],
          suspended: [],
        }
        if (action === "rename during replay") {
          const changed = makeManifest([
            { name: "job", handler: "run", trigger: { type: "interval", seconds: 180 } },
          ])
          const result = await registerScheduledTasksForPlugin(changed, {
            scheduler,
            activation: replay,
          })
          expect(result.updated).toBe(1)
        }
        registerTaskExecutor("plugin", async () => ({ success: true }))
        if (action === "run")
          expect((await scheduler.runTaskNow(task.id))?.status).toEqual("completed")
        else if (action === "manual reschedule")
          await scheduler.updateTask(
            task.id,
            { trigger: { type: "interval", intervalMs: 90_000 } },
            { source: "user" }
          )
        else await scheduler.updateTask(task.id, { name: "User name" }, { source: "user" })
        if (action === "rename during replay")
          await unregisterScheduledTasksForPlugin(manifest.id, { scheduler, activation: replay })
        await unregisterScheduledTasksForPlugin(manifest.id, opts)
        expect(activation.undo).toHaveLength(0)
        expect(await scheduler.getTask(task.id)).toMatchObject({
          status: "paused",
          ...(action === "run"
            ? { successCount: 1 }
            : action === "manual reschedule"
              ? { trigger: { intervalMs: 90_000 } }
              : { name: "User name" }),
        })
        expect(scheduler.getStatus().scheduledCount).toBe(0)
      } finally {
        unregisterTaskExecutor("plugin")
        await stopTaskScheduler()
      }
    }
  )

  it.each(["new-cadence", "rollback", "user-pause"])(
    "retains a user-enabled task through suspension recovery and restart (%s)",
    async (mode) => {
      const { getTaskScheduler, stopTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
      const { getDb } = await import("@/lib/db/schema")
      await restoreDb()
      const manifest = (seconds: number) =>
        makeManifest([
          {
            name: "sync",
            handler: "run",
            defaultEnabled: false,
            trigger: { type: "interval", seconds },
          },
        ])
      const scheduler = getTaskScheduler()
      try {
        await scheduler.initialize()
        const initial = manifest(60)
        expect((await registerScheduledTasksForPlugin(initial, { scheduler })).errors).toEqual([])
        const [created] = await scheduler.getAllTasks("plugin")
        expect(await scheduler.resumeTask(created.id)).toBe(true)
        let resume: SuspendedSchedules | undefined
        await unregisterScheduledTasksForPlugin(initial.id, {
          scheduler,
          onSuspend: async (rows) => {
            resume = rows
          },
        })
        const target = mode === "rollback" ? initial : manifest(600)
        if (mode === "rollback") {
          const driver = (
            scheduler as unknown as { driver: { arm: (id: string, at: number) => Promise<void> } }
          ).driver
          const arm = jest.spyOn(driver, "arm").mockRejectedValueOnce(new Error("arm failed"))
          try {
            const registration = await registerScheduledTasksForPlugin(target, {
              scheduler,
              resume,
            })
            expect(registration.errors).toEqual([
              expect.objectContaining({ message: "arm failed" }),
            ])
            expect((await scheduler.getAllTasks("plugin"))[0].status).toBe("paused")
          } finally {
            arm.mockRestore()
          }

          const resumeTask = scheduler.resumeTask.bind(scheduler)
          const lostReply = jest
            .spyOn(scheduler, "resumeTask")
            .mockImplementationOnce(async (...args) => {
              await resumeTask(...args)
              throw new Error("resume receipt lost")
            })
          try {
            await expect(
              registerScheduledTasksForPlugin(target, {
                scheduler,
                resume,
                onSuspend: async () => {
                  throw new Error("receipt lost")
                },
              })
            ).rejects.toThrow("receipt lost")
          } finally {
            lostReply.mockRestore()
          }
          await stopTaskScheduler()
        } else {
          const original = scheduler.resumeTask.bind(scheduler)
          const tasks = getDb().scheduledTasks
          let saved: import("@/lib/db/scheduled-task-types").DBScheduledTask | undefined
          const firstResume = jest
            .spyOn(scheduler, "resumeTask")
            .mockImplementationOnce(async (id, options) => {
              if (mode === "user-pause") expect(await scheduler.pauseTask(id)).toBe(true)
              saved = await tasks.get(id)
              return original(id, options)
            })
          try {
            const { errors } = await registerScheduledTasksForPlugin(target, { scheduler, resume })
            expect(errors.length > 0).toBe(mode === "user-pause")
            expect(firstResume).toHaveBeenCalledTimes(1)
          } finally {
            firstResume.mockRestore()
          }
          expect(saved?.status).toBe("paused")
          await stopTaskScheduler()
          await tasks.put(saved!)
        }
        const fresh = getTaskScheduler()
        await fresh.initialize()
        expect(
          (await registerScheduledTasksForPlugin(target, { scheduler: fresh, resume })).errors
        ).toEqual([])
        const [restored] = await fresh.getAllTasks("plugin")
        expect(restored).toMatchObject({
          id: created.id,
          status: mode === "user-pause" ? "paused" : "active",
        })
      } finally {
        await stopTaskScheduler()
      }
    }
  )

  it("restores the last armed definition when a new interval fails after it was saved", async () => {
    const { getTaskScheduler, stopTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
    await restoreDb()
    const manifest = (seconds: number) =>
      makeManifest([
        {
          name: "sync",
          handler: "run",
          defaultEnabled: false,
          trigger: { type: "interval", seconds },
        },
      ])
    const scheduler = getTaskScheduler()
    try {
      await scheduler.initialize()
      expect((await registerScheduledTasksForPlugin(manifest(60), { scheduler })).errors).toEqual(
        []
      )
      const [active] = await scheduler.getAllTasks("plugin")
      expect(await scheduler.resumeTask(active.id)).toBe(true)
      const driver = (
        scheduler as unknown as { driver: { arm: (id: string, at: number) => Promise<void> } }
      ).driver
      const arm = jest.spyOn(driver, "arm").mockRejectedValueOnce(new Error("clock failed"))
      try {
        const failed = await registerScheduledTasksForPlugin(manifest(600), { scheduler })
        expect(failed.errors[0]?.message).toContain("clock failed")
        expect((await scheduler.getAllTasks("plugin"))[0]).toMatchObject({
          id: active.id,
          trigger: { intervalMs: 60_000 },
        })
        expect(
          (await registerScheduledTasksForPlugin(manifest(600), { scheduler })).errors
        ).toEqual([])
        expect((await scheduler.getAllTasks("plugin"))[0]).toMatchObject({
          id: active.id,
          trigger: { intervalMs: 600_000 },
        })
        expect(scheduler.getStatus().failedTaskIds).toEqual([])
        expect(arm.mock.calls.length).toBeGreaterThan(1)
      } finally {
        arm.mockRestore()
      }
    } finally {
      await stopTaskScheduler()
    }
  })

  it("retains task IDs, execution history and user choices across suspend and restart", async () => {
    const { schedulerDb } = await import("@/lib/scheduler/scheduler-db")
    const { getTaskScheduler, stopTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
    await restoreDb()
    const manifest = makeManifest(
      [true, false].map((defaultEnabled, i) => ({
        name: "report" + i,
        handler: "send" + i,
        defaultEnabled,
        trigger: { type: "interval", seconds: 60 },
      }))
    )
    try {
      const scheduler = getTaskScheduler()
      expect((await registerScheduledTasksForPlugin(manifest, { scheduler })).errors).toEqual([])
      const tasks = await scheduler.getAllTasks("plugin")
      expect(tasks).toHaveLength(2)
      for (const row of tasks) {
        await schedulerDb.createExecution({
          id: "history-" + row.id,
          taskId: row.id,
          taskName: row.name,
          taskType: "plugin",
          status: "completed",
          retryAttempt: 0,
          startedAt: new Date(),
          completedAt: new Date(),
          logs: [],
        })
      }
      let resume: SuspendedSchedules | undefined
      await unregisterScheduledTasksForPlugin(manifest.id, {
        scheduler,
        onSuspend: async (value) => {
          resume = value
        },
      })
      expect((await scheduler.getAllTasks("plugin")).map((task) => task.status)).toEqual([
        "paused",
        "paused",
      ])
      const running = tasks.find((row) => row.status === "active")!
      await schedulerDb.mutateTask(running.id, () => ({ lastRunAt: new Date() }))
      await stopTaskScheduler()
      const fresh = getTaskScheduler()
      expect(
        (await registerScheduledTasksForPlugin(manifest, { scheduler: fresh, resume })).errors
      ).toEqual([])
      for (const row of tasks) {
        expect(await schedulerDb.getTask(row.id)).toMatchObject({
          status: row.status,
          createdAt: row.createdAt,
        })
        expect(await schedulerDb.getExecution("history-" + row.id)).toMatchObject({
          taskId: row.id,
          status: "completed",
        })
      }
    } finally {
      await stopTaskScheduler()
    }
  })

  it("uses the task type index and disarms every retired timer without deleting history", async () => {
    const { schedulerDb } = await import("@/lib/scheduler/scheduler-db")
    const { getTaskScheduler, initTaskScheduler, stopTaskScheduler } =
      await import("@/lib/scheduler/task-scheduler")
    const globals = globalThis as typeof globalThis & { __COGNIA_HEADLESS__?: boolean }
    const armed = new Set<string>()
    await restoreDb()
    globals.__COGNIA_HEADLESS__ = true
    const indexed = jest.spyOn(schedulerDb, "getTasksByType")
    const scan = jest.spyOn(schedulerDb, "getAllTasks")
    try {
      await initTaskScheduler({
        supportsLeaderElection: false,
        async start() {},
        stop() {},
        onDue() {},
        arm(id) {
          armed.add(id)
        },
        disarm(id) {
          armed.delete(id)
        },
      })
      const scheduler = getTaskScheduler()
      for (const id of ["one", "two"]) {
        await scheduler.createTask({
          id,
          type: "plugin",
          name: "report",
          trigger: { type: "interval", intervalMs: 60000 },
          payload: { pluginId: "sched-plugin", handler: "send" },
          createdBy: { kind: "plugin", pluginId: "sched-plugin" },
          tags: ["plugin:sched-plugin"],
        })
        expect(armed.has(id)).toBe(true)
        await schedulerDb.createExecution({
          id: "prior-" + id,
          taskId: id,
          taskName: "report",
          taskType: "plugin",
          status: "completed",
          retryAttempt: 0,
          startedAt: new Date(),
          completedAt: new Date(),
          logs: [],
        })
      }
      await registerScheduledTasksForPlugin(
        makeManifest([
          {
            name: "report",
            handler: "send",
            trigger: { type: "interval", seconds: 60 },
          },
        ])
      )
      const rows = await scheduler.getAllTasks()
      expect(rows.filter((task) => task.status === "active")).toHaveLength(1)
      for (const row of rows) expect(armed.has(row.id)).toBe(row.status === "active")
      indexed.mockClear()
      scan.mockClear()
      await registerScheduledTasksForPlugin(makeManifest([]))
      expect(armed.has("one")).toBe(false)
      expect(armed.has("two")).toBe(false)
      expect(scan).not.toHaveBeenCalled()
      expect(indexed).toHaveBeenCalledWith("plugin", { includePluginSuspension: true })
      expect((await scheduler.getAllTasks()).map((row) => row.status)).toEqual(["paused", "paused"])
      for (const task of rows) {
        expect(await schedulerDb.getExecution("prior-" + task.id)).toMatchObject({
          taskId: task.id,
          status: "completed",
        })
      }
    } finally {
      indexed.mockRestore()
      scan.mockRestore()
      stopTaskScheduler()
      delete globals.__COGNIA_HEADLESS__
    }
  })
})

describe("unregisterScheduledTasksForPlugin", () => {
  it.each(["suspend", "disable"])("leaves remote placement intact during %s", async (reason) => {
    const scheduler = makeFakeScheduler()
    const manifest = makeManifest([
      { name: "remote", handler: "notify", trigger: { type: "interval", seconds: 60 } },
    ])
    await registerScheduledTasksForPlugin(manifest, { scheduler })
    const moved = scheduler.tasks[0]
    moved.owner = {
      kind: "remote-host",
      hostId: "host",
      hostLabel: "Other",
      remoteItemId: "moved",
      operationId: "move",
      movedAt: Date.now(),
    }
    await unregisterScheduledTasksForPlugin(manifest.id, {
      scheduler,
      onSuspend: reason === "suspend" ? jest.fn() : undefined,
    })
    expect(scheduler.pauseTask).not.toHaveBeenCalled()
    expect(scheduler.deleteTask).not.toHaveBeenCalled()
    expect((await registerScheduledTasksForPlugin(manifest, { scheduler })).created).toBe(0)
    expect(scheduler.tasks).toEqual([moved])
  })

  it("keeps user-authored tasks and checks the observed version before deleting plugin rows", async () => {
    const scheduler = makeFakeScheduler()
    await registerScheduledTasksForPlugin(
      makeManifest([{ name: "daily", handler: "run", trigger: { type: "interval", seconds: 60 } }]),
      { scheduler }
    )
    const owned = scheduler.tasks[0]
    scheduler.tasks.push({ ...owned, id: "manual", createdBy: { kind: "user" } })
    expect(await unregisterScheduledTasksForPlugin("sched-plugin", { scheduler })).toBe(1)
    expect(scheduler.tasks.map((row) => row.id)).toEqual(["manual"])
    expect(scheduler.deleteTask).toHaveBeenCalledWith(owned.id, {
      expectedUpdatedAt: owned.updatedAt.toISOString(),
      expectedDefinitionRevision: null,
    })
  })

  it.each(["reject", "false"] as const)(
    "reports %s from deletion and lets the next cleanup finish",
    async (mode) => {
      const scheduler = makeFakeScheduler()
      await registerScheduledTasksForPlugin(
        makeManifest(
          ["one", "two"].map((name) => ({
            name,
            handler: name,
            trigger: { type: "interval" as const, seconds: 60 },
            defaultEnabled: false,
          }))
        ),
        { scheduler }
      )
      const remove = jest.mocked(scheduler.deleteTask)
      if (mode === "reject") remove.mockRejectedValueOnce(new Error("unavailable"))
      else remove.mockResolvedValueOnce(false)
      await expect(
        unregisterScheduledTasksForPlugin("sched-plugin", { scheduler })
      ).rejects.toThrow(/delete/i)
      expect(scheduler.tasks.map((task) => task.name)).toEqual(["one"])
      await expect(unregisterScheduledTasksForPlugin("sched-plugin", { scheduler })).resolves.toBe(
        1
      )
      expect(scheduler.tasks).toEqual([])
    }
  )

  it("accepts a concurrent deletion when the task is already gone", async () => {
    const scheduler = makeFakeScheduler()
    await registerScheduledTasksForPlugin(
      makeManifest([
        {
          name: "one",
          handler: "one",
          trigger: { type: "interval", seconds: 60 },
        },
      ]),
      { scheduler }
    )
    jest.mocked(scheduler.deleteTask).mockImplementationOnce(async () => {
      scheduler.tasks.pop()
      return false
    })
    await expect(unregisterScheduledTasksForPlugin("sched-plugin", { scheduler })).resolves.toBe(0)
  })

  it("tracks a saved task even if arming it and undoing the save both fail", async () => {
    const scheduler = makeFakeScheduler()
    const create = scheduler.createTask
    scheduler.createTask = async (input) => {
      const task = await create(input)
      throw SchedulerError.taskSavedNotScheduled(task.id, task.name, new Error("arm failed"))
    }
    const ids = new Set<string>()
    const outcome = await registerScheduledTasksForPlugin(
      makeManifest([
        {
          name: "active",
          handler: "active",
          trigger: { type: "interval", seconds: 60 },
        },
      ]),
      { scheduler, onCreated: (id) => ids.add(id) }
    )
    expect(outcome.errors).toHaveLength(1)
    expect(scheduler.tasks).toHaveLength(1)
    await unregisterScheduledTasksForPlugin("sched-plugin", { scheduler, onlyTaskIds: ids })
    expect(scheduler.tasks).toHaveLength(0)
  })

  it("carries user status across suspension without leaving tasks runnable", async () => {
    const scheduler = makeFakeScheduler()
    const manifest = makeManifest(
      [true, false].map((defaultEnabled, i) => ({
        name: "name" + i,
        handler: "tick" + i,
        trigger: { type: "interval", seconds: 60 },
        defaultEnabled,
      }))
    )
    await registerScheduledTasksForPlugin(manifest, { scheduler })
    scheduler.tasks[0].status = "paused"
    scheduler.tasks[1].status = "active"
    let resume: SuspendedSchedules | undefined
    await unregisterScheduledTasksForPlugin("sched-plugin", {
      scheduler,
      onSuspend: async (snapshot) => {
        resume = snapshot
      },
    })
    expect(scheduler.tasks.map((task) => task.status)).toEqual(["paused", "paused"])
    expect(scheduler.deleteTask).not.toHaveBeenCalled()
    expect(resume).toEqual([[scheduler.tasks[1].id, scheduler.tasks[1].definitionRevision]])
    await registerScheduledTasksForPlugin(manifest, { scheduler, resume })
    expect(scheduler.tasks.map((task) => task.status)).toEqual(["paused", "active"])
  })

  it("preserves a later user pause even after an earlier suspension", async () => {
    const scheduler = makeFakeScheduler()
    const manifest = makeManifest([
      { name: "live", handler: "tick", trigger: { type: "interval", seconds: 60 } },
    ])
    await registerScheduledTasksForPlugin(manifest, { scheduler })
    const task = scheduler.tasks[0]
    let resume: SuspendedSchedules | undefined
    await unregisterScheduledTasksForPlugin("sched-plugin", {
      scheduler,
      onSuspend: async (value) => {
        resume = value
      },
    })
    await scheduler.pauseTask(task.id, taskPrecondition(task))
    await registerScheduledTasksForPlugin(manifest, { scheduler, resume })
    expect(scheduler.tasks).toEqual([expect.objectContaining({ id: task.id, status: "paused" })])
    expect(scheduler.resumeTask).not.toHaveBeenCalled()
  })

  it("reports pause failure without deleting the task", async () => {
    const scheduler = makeFakeScheduler()
    await registerScheduledTasksForPlugin(
      makeManifest([{ name: "live", handler: "tick", trigger: { type: "interval", seconds: 60 } }]),
      { scheduler }
    )
    jest.mocked(scheduler.pauseTask).mockResolvedValueOnce(false)
    await expect(
      unregisterScheduledTasksForPlugin("sched-plugin", {
        scheduler,
        onSuspend: jest.fn(),
      })
    ).rejects.toThrow(/suspend/i)
    expect(scheduler.tasks).toHaveLength(1)
    expect(scheduler.deleteTask).not.toHaveBeenCalled()
  })

  it("rolls back only tasks created during this activation and preserves resumed tasks", async () => {
    const scheduler = makeFakeScheduler()
    const task = {
      name: "before",
      handler: "before",
      trigger: { type: "interval" as const, seconds: 60 },
      defaultEnabled: false,
    }
    await registerScheduledTasksForPlugin(makeManifest([task]), { scheduler })
    scheduler.tasks[0].status = "active"
    const newIds = new Set<string>()
    await registerScheduledTasksForPlugin(
      makeManifest([task, { ...task, name: "after", handler: "after" }]),
      {
        scheduler,
        onCreated: (id) => newIds.add(id),
      }
    )
    expect(newIds.size).toBe(1)
    await unregisterScheduledTasksForPlugin("sched-plugin", { scheduler, onlyTaskIds: newIds })
    expect(scheduler.tasks).toMatchObject([{ name: "before", status: "active" }])
    expect(listScheduledTaskDefs().map(({ def }) => def)).toEqual([task])
  })

  it("deletes every plugin task and clears the def registry", async () => {
    const scheduler = makeFakeScheduler([
      {
        id: "a",
        type: "plugin",
        updatedAt: new Date(),
        payload: { pluginId: "sched-plugin", handler: "h" },
      } as unknown as ScheduledTask,
      {
        id: "b",
        type: "plugin",
        payload: { pluginId: "other", handler: "h" },
      } as unknown as ScheduledTask,
    ])
    const manifest = makeManifest([
      { name: "x", handler: "h", trigger: { type: "interval", seconds: 1 } },
    ])
    await registerScheduledTasksForPlugin(manifest, { scheduler })

    const deleted = await unregisterScheduledTasksForPlugin("sched-plugin", { scheduler })
    expect(deleted).toBeGreaterThanOrEqual(1)
    expect(
      scheduler.tasks.some((t) => (t.payload as { pluginId?: string }).pluginId === "sched-plugin")
    ).toBe(false)
    // The other plugin's task survives.
    expect(
      scheduler.tasks.some((t) => (t.payload as { pluginId?: string }).pluginId === "other")
    ).toBe(true)
    expect(listScheduledTaskDefs()).toHaveLength(0)
  })

  it("also deletes the plugin's runtime-created tasks, which cannot run without its handlers", async () => {
    // Documented contribution model: a plugin task is only runnable while the
    // plugin's handlers are registered, so disable removes every plugin row
    // it owns, not just the manifest-declared ones.
    const scheduler = makeFakeScheduler([
      {
        id: "runtime",
        name: "made at runtime",
        type: "plugin",
        updatedAt: new Date(),
        payload: { pluginId: "sched-plugin", handler: "later" },
        createdBy: { kind: "plugin", pluginId: "sched-plugin" },
      } as unknown as ScheduledTask,
    ])
    await expect(unregisterScheduledTasksForPlugin("sched-plugin", { scheduler })).resolves.toBe(1)
    expect(scheduler.tasks).toHaveLength(0)
  })
})
