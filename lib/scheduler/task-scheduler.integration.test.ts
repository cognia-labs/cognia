/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { getDb } from "@/lib/db/schema"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { SchedulerDatabase, schedulerDb } from "./scheduler-db"
import { createTaskScheduler, registerTaskExecutor, unregisterTaskExecutor } from "./task-scheduler"
import type {
  ScheduledTask,
  SchedulerTimingDriver,
  TaskExecution,
  TaskExecutionDeliverySummary,
  TaskExecutorResult,
} from "@/types/scheduler"
import { followedRunHost } from "./followed-run"
import { notifyTaskEvent } from "./notification-integration"
import { registerTaskPrewarmer, unregisterTaskPrewarmer } from "./prewarm"
import { dispatchScheduledTaskSettled } from "./task-completion-linkage"
import { __resetTopicsForTesting, publishTopic, readTopic } from "@/lib/runtime/topics"

// The real account database over this file's own fake IndexedDB. Mocking
// `@/lib/db/schema` with `requireActual` re-enters the mock factory through the
// schema's own import graph (account-sync capture → settings → schema) and
// reads `CogniaDB` before it is initialized, so the suite never loaded.
// Mutable so a case can lower the host cap; read when the cap refreshes.
const mockPolicy = { maxConcurrentExecutions: 5 }
jest.mock("./write-authority", () => ({
  loadSchedulerPolicy: async () => mockPolicy,
}))
jest.mock("./task-workspace-binding", () => ({
  resolveTaskWorkspace: async () => undefined,
  backfillSessionWorkspace: async () => null,
}))
jest.mock("./notification-integration", () => {
  const actual = jest.requireActual("./notification-integration")
  return {
    notifyTaskEvent: jest.fn(async () => {}),
    deliverTaskNotification: jest.fn(async () => ({
      status: "delivered",
      eventType: "complete",
      updatedAt: Date.now(),
      channels: [
        {
          channel: "webhook",
          status: "delivered",
          eventType: "complete",
          attempts: 1,
          attemptedAt: Date.now(),
          deliveredAt: Date.now(),
          httpStatus: 200,
        },
      ],
    })),
    mergeDeliverySummary: actual.mergeDeliverySummary,
  }
})
const mockBriefingNotice = jest.fn()
jest.mock("@/lib/radar/briefing-notice", () => ({
  sendBriefingNotice: (...args: unknown[]) => mockBriefingNotice(...args),
}))
jest.mock("./event-integration", () => ({ emitSchedulerEvent: jest.fn(async () => {}) }))
jest.mock("./task-completion-linkage", () => ({
  dispatchScheduledTaskSettled: jest.fn(async () => {}),
}))
jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  // This integration fixture has no plugins; keep the current Host hook seam.
  getPluginEventHooks: () => ({
    hasAnyHook: () => false,
    dispatchScheduledTaskCreate() {},
    dispatchScheduledTaskUpdate() {},
    dispatchScheduledTaskDelete() {},
    dispatchScheduledTaskPause() {},
    dispatchScheduledTaskResume() {},
  }),
  getPluginLifecycleHooks: () => ({
    dispatchOnScheduledTaskStart() {},
    dispatchOnScheduledTaskComplete() {},
    dispatchOnScheduledTaskError() {},
  }),
}))
jest.mock("@cognia/logging", () => {
  const logger = { info() {}, warn() {}, error() {}, debug() {}, child: () => logger }
  return { loggers: new Proxy({}, { get: () => logger }), createLogger: () => logger }
})

const fixtureNow = new Date("2026-10-22T12:00:00Z")
function draft(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "review-catchup",
    name: "review",
    type: "test",
    status: "active",
    payload: {},
    trigger: { type: "interval", intervalMs: 60_000 },
    config: {
      maxRetries: 0,
      retryDelay: 1000,
      timeout: 30000,
      allowConcurrent: false,
      runMissedOnStartup: true,
      maxMissedRuns: 2,
    },
    notification: { onStart: false, onComplete: false, onError: false },
    nextRunAt: new Date(fixtureNow.getTime() - 5 * 60_000),
    createdAt: new Date(fixtureNow.getTime() - 60 * 60_000),
    updatedAt: fixtureNow,
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    ...overrides,
  }
}
function timing(): SchedulerTimingDriver {
  return {
    supportsLeaderElection: false,
    async start() {},
    stop() {},
    onDue() {},
    arm() {},
    disarm() {},
  }
}
let scheduler: ReturnType<typeof createTaskScheduler>
const sweep = () =>
  (scheduler as unknown as { checkMissedTasks(): Promise<void> }).checkMissedTasks()
beforeEach(async () => {
  jest.useRealTimers()
  await schedulerDb.clearAll()
  scheduler = createTaskScheduler(timing())
  await scheduler.initialize()
})
afterEach(async () => {
  jest.restoreAllMocks()
  mockPolicy.maxConcurrentExecutions = 5
  scheduler.stop()
  unregisterTaskExecutor("test")
  unregisterTaskPrewarmer("test")
  await schedulerDb.clearAll()
  jest.useRealTimers()
})
afterAll(async () => {
  await getDb().delete()
})

it("re-arms the host on a stale take-back snapshot and deletes after a fresh read", async () => {
  const task = draft({ nextRunAt: new Date(Date.now() + 60_000) })
  await schedulerDb.createTask(task)
  await schedulerDb.mutateTask(task.id, () => ({ runCount: 1, successCount: 1 }))
  const driver = timing()
  const arm = jest.spyOn(driver, "arm")
  const host = createTaskScheduler(driver)
  await host.initialize()
  arm.mockClear()
  try {
    await expect(
      host.deleteTask(task.id, { confirmStop: true, expectedRunStats: task })
    ).rejects.toThrow(/scheduled_task_ledger_changed/)
    expect(arm).toHaveBeenCalledWith(task.id, task.nextRunAt!.getTime())
    const current = await schedulerDb.getTask(task.id)
    expect(current).toMatchObject({ runCount: 1, successCount: 1 })
    await expect(
      host.deleteTask(task.id, { confirmStop: true, expectedRunStats: current! })
    ).resolves.toBe(true)
  } finally {
    host.stop()
  }
})

describe("a one-shot whose executor kept its work for later", () => {
  async function deferOnce(overrides: Partial<ScheduledTask> = {}) {
    const runAt = new Date(Date.now() - 1_000)
    const task = draft({
      trigger: { type: "once", runAt },
      nextRunAt: runAt,
      config: { ...draft().config, maxRuns: 1 },
      ...overrides,
    })
    const executor = jest
      .fn<Promise<TaskExecutorResult>, []>()
      .mockResolvedValueOnce({ success: true, terminalReason: "wakeup-deferred" })
      .mockResolvedValue({ success: true })
    registerTaskExecutor("test", executor)
    const clock = controlledTiming()
    const arm = jest.spyOn(clock.driver, "arm")
    await restartScheduler(clock.driver)
    await schedulerDb.createTask(task)
    clock.fire(task.id, runAt.getTime())
    await until(async () => {
      const [execution] = await schedulerDb.getTaskExecutions(task.id)
      return execution?.status === "completed"
    }, "the deferred fire")
    await new Promise((resolve) => setTimeout(resolve, 20))
    return { task, executor, arm }
  }

  it("stays active with its budget intact, survives a restart, and expires once delivered", async () => {
    const { task, executor } = await deferOnce()
    expect(await schedulerDb.getTask(task.id)).toMatchObject({ status: "active", runCount: 0 })
    await restartScheduler()
    expect(await schedulerDb.getTask(task.id)).toMatchObject({ status: "active" })
    expect(executor).toHaveBeenCalledTimes(1)

    await scheduler.runTaskNow(task.id, { triggerSource: "event" })
    expect(executor).toHaveBeenCalledTimes(2)
    expect(await schedulerDb.getTask(task.id)).toMatchObject({ status: "expired", runCount: 1 })
  })

  it("waits no longer than its deadline", async () => {
    const endAt = new Date(Date.now() + 3_600_000)
    const { task, arm } = await deferOnce({ endAt })
    expect(arm).toHaveBeenLastCalledWith(task.id, endAt.getTime())
  })
})

it("reconciles independent offline runs once across retries and expires the exhausted task", async () => {
  const task = draft({
    status: "disabled",
    config: { ...draft().config, maxRuns: 5 },
    runCount: 3,
    successCount: 2,
    failureCount: 1,
  })
  await schedulerDb.createTask(task)
  const takeBackOperationId = "take-1"
  await scheduler.setTaskOwner(task.id, undefined, { status: "active", takeBackOperationId })
  const lastRunAt = new Date()
  await schedulerDb.mutateTask(task.id, () => ({ runCount: 4, successCount: 3, lastRunAt }))
  const finish = () =>
    scheduler.setTaskOwner(task.id, undefined, {
      takeBackOperationId,
      runStats: { runCount: 4, successCount: 2, failureCount: 2, lastRunAt: fixtureNow },
    })
  for (const result of [await finish(), await finish()]) {
    expect(result).toMatchObject({
      runCount: 5,
      successCount: 3,
      failureCount: 2,
      status: "expired",
      lastRunAt,
    })
    expect(result?.nextRunAt).toBeUndefined()
  }
  expect(await schedulerDb.getTask(task.id)).toMatchObject({ runCount: 5, status: "expired" })
})

it("tracks only new remote increments after a partial take-back and resets for the next move", async () => {
  const task = draft({ status: "disabled", runCount: 3, successCount: 3 })
  await schedulerDb.createTask(task)
  const reconcile = (operationId: string, count: number) =>
    scheduler.setTaskOwner(task.id, undefined, {
      takeBackOperationId: operationId,
      runStats: { runCount: count, successCount: count, failureCount: 0 },
    })
  await reconcile("first", 4)
  await schedulerDb.mutateTask(task.id, () => ({ runCount: 5, successCount: 5, status: "paused" }))
  expect(await reconcile("first", 5)).toMatchObject({
    runCount: 6,
    successCount: 6,
    status: "paused",
  })
  expect(await reconcile("first", 4)).toMatchObject({ runCount: 6 })
  expect(await reconcile("first", 5)).toMatchObject({ runCount: 6 })
  expect(await reconcile("second", 7)).toMatchObject({ runCount: 7 })
})

it("rejects an early promoted one-shot wake even when a legacy row has no nextRunAt", async () => {
  const slot = new Date(Date.now() + 45_000)
  const task = draft({
    trigger: { type: "once", runAt: slot },
    nextRunAt: undefined,
    promotion: { systemTaskId: "os-once", token: "test-token", promotedAt: new Date() },
  })
  await schedulerDb.createTask(task)
  const executor = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", executor)
  expect(await scheduler.runPromotedTask(task.id, "test-token")).toBeNull()
  expect(executor).not.toHaveBeenCalled()
  expect(await schedulerDb.getTaskExecutions(task.id)).toHaveLength(0)
})

it("anchors a legacy promoted one-shot wake to its trigger and deduplicates delivery", async () => {
  const slot = new Date(Date.now() - 45_000)
  const task = draft({
    trigger: { type: "once", runAt: slot },
    nextRunAt: undefined,
    promotion: { systemTaskId: "os-once", token: "test-token", promotedAt: new Date() },
  })
  await schedulerDb.createTask(task)
  const executor = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", executor)
  expect(await scheduler.runPromotedTask(task.id, "test-token")).toMatchObject({
    status: "completed",
    scheduledFor: slot,
  })
  await scheduler.runPromotedTask(task.id, "test-token")
  expect(executor).toHaveBeenCalledTimes(1)
})

it.each(["pause", "delete", "stop", "reschedule"] as const)(
  "rejects a promoted wake after %s during its initial database read",
  async (action) => {
    const slot = new Date(Date.now() - 45_000)
    const task = draft({
      trigger: { type: "once", runAt: slot },
      nextRunAt: slot,
      promotion: { systemTaskId: "os-once", token: "test-token", promotedAt: new Date() },
    })
    await schedulerDb.createTask(task)
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", executor)
    let release!: () => void
    let entered!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const waiting = new Promise<void>((resolve) => {
      entered = resolve
    })
    const original = schedulerDb.getTask.bind(schedulerDb)
    const read = jest.spyOn(schedulerDb, "getTask").mockImplementationOnce(async (id) => {
      const captured = await original(id)
      entered()
      await blocked
      return captured
    })
    const wake = scheduler.runPromotedTask(task.id, "test-token")
    const replacement = new Date(Date.now() + 600_000)
    try {
      await waiting
      if (action === "pause") await scheduler.pauseTask(task.id)
      if (action === "delete") await scheduler.deleteTask(task.id)
      if (action === "stop") scheduler.stop()
      if (action === "reschedule")
        await scheduler.updateTask(task.id, { trigger: { type: "once", runAt: replacement } })
      release()
      expect(await wake).toBeNull()
      expect(executor).not.toHaveBeenCalled()
      expect(await schedulerDb.getTaskExecutions(task.id)).toHaveLength(0)
      if (action === "pause") expect(await original(task.id)).toMatchObject({ status: "paused" })
      if (action === "delete") expect(await original(task.id)).toBeNull()
      if (action === "reschedule")
        expect(await original(task.id)).toMatchObject({ nextRunAt: replacement })
    } finally {
      release()
      await wake
      read.mockRestore()
    }
  }
)

it.each(["pause", "delete", "stop", "reschedule"] as const)(
  "rolls back OS promotion after %s during native creation",
  async (action) => {
    const slot = new Date(Date.now() + 60_000)
    const task = draft({ trigger: { type: "once", runAt: slot }, nextRunAt: slot })
    await schedulerDb.createTask(task)
    let release!: () => void
    let entered!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const waiting = new Promise<void>((resolve) => {
      entered = resolve
    })
    const remove = jest.fn(async () => true)
    scheduler.setSystemSchedulerPort({
      getSchedulerCapabilities: async () => ({ available: true, backend: "launchd" }),
      createSystemTask: async () => {
        entered()
        await blocked
        return { status: "success", task: { id: "created-os-task" } }
      },
      deleteSystemTask: remove,
      enableSystemTask: async () => true,
      disableSystemTask: async () => true,
    } as never)
    const promotion = scheduler.promoteTask(task.id, { platform: "macos", token: "test-token" })
    const replacement = new Date(Date.now() + 600_000)
    try {
      await waiting
      if (action === "pause") await scheduler.pauseTask(task.id)
      if (action === "delete") await scheduler.deleteTask(task.id)
      if (action === "stop") scheduler.stop()
      if (action === "reschedule")
        await scheduler.updateTask(task.id, { trigger: { type: "once", runAt: replacement } })
      release()
      expect(await promotion).toMatchObject({ status: "error" })
      expect(remove).toHaveBeenCalledWith("created-os-task")
      const current = await schedulerDb.getTask(task.id)
      if (action === "delete") expect(current).toBeNull()
      else {
        expect(current?.promotion).toBeUndefined()
        expect(current?.status).toBe(action === "pause" ? "paused" : "active")
        expect(current?.nextRunAt).toEqual(action === "reschedule" ? replacement : slot)
      }
    } finally {
      release()
      await promotion
    }
  }
)

it("removes a created OS task when promotion persistence fails", async () => {
  const slot = new Date(Date.now() + 60_000)
  const task = draft({ trigger: { type: "once", runAt: slot }, nextRunAt: slot })
  await schedulerDb.createTask(task)
  const remove = jest.fn(async () => true)
  scheduler.setSystemSchedulerPort({
    getSchedulerCapabilities: async () => ({ available: true, backend: "launchd" }),
    createSystemTask: async () => ({ status: "success", task: { id: "created-os-task" } }),
    deleteSystemTask: remove,
  } as never)
  const write = jest
    .spyOn(schedulerDb, "setTaskPromotion")
    .mockRejectedValueOnce(new Error("disk failed"))
  try {
    expect(
      await scheduler.promoteTask(task.id, { platform: "macos", token: "test-token" })
    ).toMatchObject({ status: "error", reason: "Promotion persistence failed; OS task removed" })
    expect(remove).toHaveBeenCalledWith("created-os-task")
    expect((await schedulerDb.getTask(task.id))?.promotion).toBeUndefined()
  } finally {
    write.mockRestore()
  }
})

it("preserves pause after promotion metadata writes but before its continuation", async () => {
  const slot = new Date(Date.now() + 60_000)
  const task = draft({ trigger: { type: "once", runAt: slot }, nextRunAt: slot })
  await schedulerDb.createTask(task)
  const remove = jest.fn(async () => true)
  scheduler.setSystemSchedulerPort({
    getSchedulerCapabilities: async () => ({ available: true, backend: "launchd" }),
    createSystemTask: async () => ({ status: "success", task: { id: "created-os-task" } }),
    deleteSystemTask: remove,
    disableSystemTask: async () => true,
  } as never)
  let release!: () => void
  let entered!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const waiting = new Promise<void>((resolve) => {
    entered = resolve
  })
  const original = schedulerDb.setTaskPromotion.bind(schedulerDb)
  const write = jest
    .spyOn(schedulerDb, "setTaskPromotion")
    .mockImplementationOnce(async (...args) => {
      const result = await original(...args)
      entered()
      await blocked
      return result
    })
  const promotion = scheduler.promoteTask(task.id, { platform: "macos", token: "test-token" })
  try {
    await waiting
    await scheduler.pauseTask(task.id)
    release()
    expect(await promotion).toMatchObject({ status: "error" })
    expect(await schedulerDb.getTask(task.id)).toMatchObject({
      status: "paused",
      promotion: undefined,
    })
    expect(remove).toHaveBeenCalledWith("created-os-task")
  } finally {
    release()
    await promotion
    write.mockRestore()
  }
})

it("keeps the canonical slot when recording OS promotion without arming an app timer", async () => {
  const slot = new Date(Date.now() + 60_000)
  const task = draft({ trigger: { type: "once", runAt: slot }, nextRunAt: slot })
  await schedulerDb.createTask(task)
  await scheduler.recordPromotion(task.id, { systemTaskId: "os-once", token: "test-token" })
  expect(await schedulerDb.getTask(task.id)).toMatchObject({ nextRunAt: slot })
  expect(scheduler.getStatus().scheduledCount).toBe(0)
})

// Keep the real Dexie facade, serializer, compound indexes and transactions.
// Each task is written only after scheduler initialization to avoid any startup rewrite.
async function seed(task = draft()) {
  const now = new Date()
  const offset = now.getTime() - fixtureNow.getTime()
  const shifted = {
    ...task,
    nextRunAt: task.nextRunAt ? new Date(task.nextRunAt.getTime() + offset) : undefined,
    createdAt: new Date(task.createdAt.getTime() + offset),
    updatedAt: now,
  }
  await schedulerDb.createTask(shifted)
  return shifted
}

it("preserves success counters with the real scheduler database", async () => {
  const task = await seed()
  const executor = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", executor)
  await sweep()
  expect(executor).toHaveBeenCalledTimes(2)
  expect(await schedulerDb.getTask(task.id)).toMatchObject({ runCount: 2, successCount: 2 })
})
it("preserves automatic pause with the real scheduler database", async () => {
  const task = draft()
  task.config.maxMissedRuns = 1
  task.config.pauseAfterConsecutiveFailures = 1
  await seed(task)
  registerTaskExecutor("test", async () => ({ success: false, error: "review failure" }))
  await sweep()
  expect(await schedulerDb.getTask(task.id)).toMatchObject({
    status: "paused",
    failureCount: 1,
    consecutiveFailures: 1,
  })
})
it("reserves the remaining maxRuns budget before each replay", async () => {
  const task = draft()
  task.config.maxRuns = 1
  await seed(task)
  const executor = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", executor)
  await sweep()
  expect(executor).toHaveBeenCalledTimes(1)
})
it("does not resurrect a task deleted during catch-up", async () => {
  const task = draft()
  task.config.maxMissedRuns = 1
  await seed(task)
  registerTaskExecutor("test", async () => {
    await scheduler.deleteTask(task.id)
    return { success: true }
  })
  await sweep()
  expect(await schedulerDb.getTask(task.id)).toBeNull()
})
it("does not continue replaying after scheduler stop", async () => {
  await seed()
  const executor = jest.fn(async () => {
    if (executor.mock.calls.length === 1) scheduler.stop()
    return { success: true }
  })
  registerTaskExecutor("test", executor)
  await sweep()
  expect({
    calls: executor.mock.calls.length,
    initialized: scheduler.getStatus().initialized,
  }).toEqual({ calls: 1, initialized: false })
})
it("does not continue replaying after a manual pause", async () => {
  const task = await seed()
  const executor = jest.fn(async () => {
    if (executor.mock.calls.length === 1) await scheduler.pauseTask(task.id)
    return { success: true }
  })
  registerTaskExecutor("test", executor)
  await sweep()
  expect({
    calls: executor.mock.calls.length,
    status: (await schedulerDb.getTask(task.id))?.status,
  }).toEqual({ calls: 1, status: "paused" })
})

it("delivers a fresh grace slot even when an older slot is outside the window", async () => {
  const now = new Date()
  const fresh = new Date(now)
  fresh.setUTCSeconds(0, 0)
  const task = draft({
    trigger: {
      type: "cron",
      cronExpression: `${fresh.getUTCMinutes()} ${fresh.getUTCHours()} * * *`,
      timezone: "UTC",
    },
    nextRunAt: new Date(fresh.getTime() - 2 * 24 * 60 * 60_000),
    createdAt: new Date(fresh.getTime() - 3 * 24 * 60 * 60_000),
  })
  task.config.maxMissedRuns = 1
  task.config.catchupWindowMs = 15 * 60_000
  await schedulerDb.createTask(task)
  const executor = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", executor)
  await sweep()
  expect(executor).toHaveBeenCalledTimes(1)
})

jest.mock("./daemon-bridge", () => {
  let handler: ((event: unknown) => void) | undefined
  return {
    armTask: jest.fn(async () => {}),
    disarmTask: jest.fn(async () => {}),
    listenTaskDue: jest.fn(async (next: (event: unknown) => void) => {
      handler = next
      return () => {
        handler = undefined
      }
    }),
    __emitDue: (event: unknown) => handler?.(event),
  }
})

it("does not relabel a stale native alarm as the newly rescheduled future slot", async () => {
  const { RustDaemonTimingDriver } = await import("./timing/rust-daemon-driver")
  scheduler.stop()
  const oldSlot = new Date(Date.now() - 100)
  const newSlot = new Date(Date.now() + 60 * 60_000)
  const task = draft({ trigger: { type: "once", runAt: oldSlot }, nextRunAt: oldSlot })
  await schedulerDb.createTask(task)
  const executor = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", executor)
  scheduler = createTaskScheduler(new RustDaemonTimingDriver())
  await scheduler.initialize()
  await scheduler.updateTask(task.id, { trigger: { type: "once", runAt: newSlot } })
  const methods = scheduler as unknown as {
    handleTaskDue(...args: unknown[]): Promise<void>
    executeTask(...args: unknown[]): Promise<unknown>
  }
  const handle = jest.spyOn(methods, "handleTaskDue")
  const execute = jest.spyOn(methods, "executeTask")
  const bridge = jest.requireMock("./daemon-bridge")
  bridge.__emitDue({ taskId: task.id, scheduledForMs: oldSlot.getTime(), firedAtMs: Date.now() })
  await Promise.all(handle.mock.results.map((result) => result.value))
  await Promise.all(execute.mock.results.map((result) => result.value))
  expect(executor).not.toHaveBeenCalled()
  expect(await schedulerDb.getTask(task.id)).toMatchObject({ nextRunAt: newSlot, runCount: 0 })
})

it("control: a normal manual run persists completed state and counters", async () => {
  const task = await seed(draft({ nextRunAt: new Date(fixtureNow.getTime() + 60_000) }))
  registerTaskExecutor("test", async () => ({ success: true }))
  const execution = await scheduler.runTaskNow(task.id)
  expect(execution).toMatchObject({ status: "completed", terminalReason: "completed" })
  expect(await schedulerDb.getTask(task.id)).toMatchObject({
    runCount: 1,
    successCount: 1,
    failureCount: 0,
  })
})

it("does not let an overlapping minute sweep consume another replay while one is running", async () => {
  const task = await seed()
  let release!: () => void
  let started!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const running = new Promise<void>((resolve) => {
    started = resolve
  })
  const executor = jest.fn(async () => {
    if (executor.mock.calls.length === 1) {
      started()
      await blocked
    }
    return { success: true }
  })
  registerTaskExecutor("test", executor)
  const first = sweep()
  await running
  await sweep()
  release()
  await first
  expect(executor).toHaveBeenCalledTimes(2)
  expect(await schedulerDb.getTask(task.id)).toMatchObject({ runCount: 2, successCount: 2 })
})

it("does not report a failed native arm as scheduled", async () => {
  const { RustDaemonTimingDriver } = await import("./timing/rust-daemon-driver")
  scheduler.stop()
  scheduler = createTaskScheduler(new RustDaemonTimingDriver())
  await scheduler.initialize()
  const bridge = jest.requireMock("./daemon-bridge")
  bridge.armTask.mockRejectedValueOnce(new Error("native IPC unavailable"))
  registerTaskExecutor("test", async () => ({ success: true }))
  await expect(
    scheduler.createTask({
      name: "failed arm",
      type: "test",
      trigger: { type: "once", runAt: new Date(Date.now() + 60000) },
    })
  ).rejects.toThrow("native IPC unavailable")
  expect(scheduler.getStatus().scheduledCount).toBe(0)
})

describe("a create whose task cannot be armed", () => {
  const input = () => ({
    name: "failed arm",
    type: "test" as const,
    trigger: { type: "once" as const, runAt: new Date(Date.now() + 60000) },
  })
  async function restart() {
    const { RustDaemonTimingDriver } = await import("./timing/rust-daemon-driver")
    scheduler.stop()
    scheduler = createTaskScheduler(new RustDaemonTimingDriver())
    await scheduler.initialize()
  }

  it("is undone, so a retry creates and a restart arms exactly one task", async () => {
    await restart()
    registerTaskExecutor("test", async () => ({ success: true }))
    jest
      .requireMock("./daemon-bridge")
      .armTask.mockRejectedValueOnce(new Error("native IPC unavailable"))
    await expect(scheduler.createTask(input())).rejects.toMatchObject({
      code: "SCHEDULE_FAILED",
      message: expect.stringContaining("Nothing was saved"),
    })
    expect(await schedulerDb.getAllTasks()).toEqual([])

    const retried = await scheduler.createTask(input())
    expect((await schedulerDb.getAllTasks()).map((task) => task.id)).toEqual([retried.id])
    await restart()
    expect(scheduler.getStatus().scheduledCount).toBe(1)
  })

  it("says the task was saved when the undo fails too, and a restart arms that one", async () => {
    await restart()
    registerTaskExecutor("test", async () => ({ success: true }))
    jest
      .requireMock("./daemon-bridge")
      .armTask.mockRejectedValueOnce(new Error("native IPC unavailable"))
    jest.spyOn(schedulerDb, "deleteTask").mockRejectedValueOnce(new Error("disk full"))
    const error = await scheduler.createTask(input()).catch((caught: unknown) => caught)
    expect(error).toMatchObject({
      code: "TASK_SAVED_NOT_SCHEDULED",
      details: { taskId: expect.any(String) },
    })
    const { taskId } = (error as { details: { taskId: string } }).details
    expect((await schedulerDb.getAllTasks()).map((task) => task.id)).toEqual([taskId])
    await restart()
    expect(scheduler.getStatus().scheduledCount).toBe(1)
  })
})

it("runs the claimed due occurrence even when arming its next native slot fails", async () => {
  const { RustDaemonTimingDriver } = await import("./timing/rust-daemon-driver")
  scheduler.stop()
  scheduler = createTaskScheduler(new RustDaemonTimingDriver())
  await scheduler.initialize()
  const task = await scheduler.createTask({
    name: "next arm failure",
    type: "test",
    trigger: { type: "interval", intervalMs: 60000 },
    config: { maxRetries: 0 },
  })
  const executor = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", executor)
  jest.requireMock("./daemon-bridge").armTask.mockRejectedValueOnce(new Error("next arm failed"))
  const runtime = scheduler as unknown as {
    lifecycleVersion: number
    handleTaskDue(id: string, slot: number, version: number): Promise<void>
    executeTask(...args: unknown[]): Promise<unknown>
  }
  const execute = jest.spyOn(runtime, "executeTask")
  await runtime.handleTaskDue(task.id, task.nextRunAt!.getTime(), runtime.lifecycleVersion)
  await Promise.all(execute.mock.results.map((result) => result.value))
  expect(executor).toHaveBeenCalledTimes(1)
  expect(await schedulerDb.getTask(task.id)).toMatchObject({ runCount: 1, successCount: 1 })
  expect(scheduler.getStatus().scheduledCount).toBe(0)
})

it("clears earlier successful arms after a partial native bootstrap failure", async () => {
  const { RustDaemonTimingDriver } = await import("./timing/rust-daemon-driver")
  scheduler.stop()
  for (const id of ["first", "second"]) {
    const slot = new Date(Date.now() + 60000)
    await schedulerDb.createTask(
      draft({ id, trigger: { type: "once", runAt: slot }, nextRunAt: slot })
    )
  }
  const bridge = jest.requireMock("./daemon-bridge")
  bridge.armTask.mockImplementation(async (id: string) => {
    if (id === "second") throw new Error("second arm failed")
  })
  scheduler = createTaskScheduler(new RustDaemonTimingDriver())
  await expect(scheduler.initialize()).rejects.toThrow("second arm failed")
  expect(scheduler.getStatus()).toMatchObject({ initialized: false, scheduledCount: 0 })
  bridge.armTask.mockResolvedValue(undefined)
  await scheduler.initialize()
  expect(scheduler.getStatus()).toMatchObject({ initialized: true, scheduledCount: 2 })
})

it("keeps the main native alarm usable when its optional prewarm arm fails", async () => {
  const { RustDaemonTimingDriver } = await import("./timing/rust-daemon-driver")
  scheduler.stop()
  scheduler = createTaskScheduler(new RustDaemonTimingDriver())
  await scheduler.initialize()
  registerTaskExecutor("test", async () => ({ success: true }))
  registerTaskPrewarmer("test", async () => {})
  const bridge = jest.requireMock("./daemon-bridge")
  bridge.armTask
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("prewarm arm failed"))
  const task = await scheduler.createTask({
    name: "optional prewarm",
    type: "test",
    trigger: { type: "interval", intervalMs: 3600000 },
  })
  expect(scheduler.getStatus().scheduledCount).toBe(1)
  expect(
    (scheduler as unknown as { armedPrewarms: Map<string, number> }).armedPrewarms.has(task.id)
  ).toBe(false)
})

it.each(["pause", "delete", "reschedule"] as const)(
  "does not start a due occurrence after %s while its next arm is pending",
  async (action) => {
    scheduler.stop()
    const driver = timing()
    scheduler = createTaskScheduler(driver)
    await scheduler.initialize()
    const task = await scheduler.createTask({
      name: `pending arm ${action}`,
      type: "test",
      trigger: { type: "interval", intervalMs: 60000 },
      config: { maxRetries: 0 },
    })
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", executor)
    let release!: () => void
    let entered!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const waiting = new Promise<void>((resolve) => {
      entered = resolve
    })
    let holdNext = true
    driver.arm = async () => {
      if (!holdNext) return
      holdNext = false
      entered()
      await blocked
    }
    const runtime = scheduler as unknown as {
      lifecycleVersion: number
      handleTaskDue(id: string, slot: number, version: number): Promise<void>
      executeTask(...args: unknown[]): Promise<unknown>
    }
    const execute = jest.spyOn(runtime, "executeTask")
    const delivery = runtime.handleTaskDue(
      task.id,
      task.nextRunAt!.getTime(),
      runtime.lifecycleVersion
    )
    const replacement = new Date(Date.now() + 600000)
    try {
      await waiting
      if (action === "pause") await scheduler.pauseTask(task.id)
      if (action === "delete") await scheduler.deleteTask(task.id)
      if (action === "reschedule")
        await scheduler.updateTask(task.id, { trigger: { type: "once", runAt: replacement } })
      release()
      await delivery
      await Promise.allSettled(execute.mock.results.map((result) => result.value))
      expect(executor).not.toHaveBeenCalled()
      expect(await schedulerDb.getTaskExecutions(task.id)).toHaveLength(0)
      if (action === "reschedule") {
        expect(await schedulerDb.getTask(task.id)).toMatchObject({
          status: "active",
          nextRunAt: replacement,
        })
        expect(scheduler.getStatus().scheduledCount).toBe(1)
      }
    } finally {
      release()
      await delivery
      execute.mockRestore()
    }
  }
)

it.each(["pause", "reschedule", "stop"] as const)(
  "preserves %s while an overdue one-shot skip is being persisted",
  async (action) => {
    const oldSlot = new Date(Date.now() - 60000)
    const task = draft({ trigger: { type: "once", runAt: oldSlot }, nextRunAt: oldSlot })
    await schedulerDb.createTask(task)
    let release!: () => void
    let entered!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const waiting = new Promise<void>((resolve) => {
      entered = resolve
    })
    const original = schedulerDb.createExecution.bind(schedulerDb)
    const write = jest
      .spyOn(schedulerDb, "createExecution")
      .mockImplementationOnce(async (execution) => {
        await original(execution)
        entered()
        await blocked
      })
    const reconciliation = sweep()
    const replacement = new Date(Date.now() + 600000)
    try {
      await waiting
      if (action === "pause") await scheduler.pauseTask(task.id)
      if (action === "reschedule")
        await scheduler.updateTask(task.id, { trigger: { type: "once", runAt: replacement } })
      if (action === "stop") scheduler.stop()
      release()
      await reconciliation
      expect(await schedulerDb.getTask(task.id)).toMatchObject({
        status: action === "pause" ? "paused" : "active",
        nextRunAt: action === "reschedule" ? replacement : oldSlot,
      })
      if (action === "reschedule") expect(scheduler.getStatus().scheduledCount).toBe(1)
      if (action === "stop") expect(scheduler.getStatus().initialized).toBe(false)
    } finally {
      release()
      await reconciliation
      write.mockRestore()
    }
  }
)

it("does not arm a prewarm after stopping during the main native arm", async () => {
  scheduler.stop()
  const driver = timing()
  scheduler = createTaskScheduler(driver)
  await scheduler.initialize()
  registerTaskExecutor("test", async () => ({ success: true }))
  registerTaskPrewarmer("test", async () => {})
  let release!: () => void
  let entered!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const waiting = new Promise<void>((resolve) => {
    entered = resolve
  })
  const arm = jest.fn(async () => {
    entered()
    await blocked
  })
  driver.arm = arm
  const creating = scheduler.createTask({
    name: "stopped main arm",
    type: "test",
    trigger: { type: "interval", intervalMs: 3600000 },
  })
  await waiting
  scheduler.stop()
  release()
  await creating
  expect(arm).toHaveBeenCalledTimes(1)
  expect((scheduler as unknown as { armedPrewarms: Map<string, number> }).armedPrewarms.size).toBe(
    0
  )
  expect(scheduler.getStatus()).toMatchObject({ initialized: false, scheduledCount: 0 })
})

// ── Audit 2026-11-17 (scheduled-task gap audit F4 F5 F7 F12 F13 F14) ──────────
// Each case is a counterexample from the audit, kept as a regression.

type Run = import("@/types/scheduler").TaskExecution
type CorePort = {
  checkMissedTasks(): Promise<void>
  executeTask(
    task: ScheduledTask,
    retry: number,
    context: { triggerSource: "schedule"; scheduledFor: Date; scheduledSlotClaimed?: boolean }
  ): Promise<Run>
}
const core = () => scheduler as unknown as CorePort
const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
function latch() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}
/** A fresh row for the audit cases: a task that has not run yet. */
function liveDraft(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  const now = new Date()
  return draft({
    id: "audit-task",
    nextRunAt: new Date(now.getTime() + 60_000),
    createdAt: now,
    updatedAt: now,
    ...overrides,
  })
}
/**
 * Hold the first call of `method` made from inside `frame` (matched on the
 * call stack) until `release`. A read is held after it has read, which is
 * the window a write computed from that read would have to survive; a
 * transactional write is held before it starts, so whatever lands meanwhile
 * is already there when it decides.
 */
/**
 * Hold the first `method` call made from `frame`. Spied on the prototype: a
 * run writes through its own facade pinned to its account database
 * (`SchedulerDatabase.pinned`), not through the `schedulerDb` instance.
 */
function holdCall(method: "getTask" | "mutateTask", frame: string) {
  const entered = latch()
  const hold = latch()
  const original = SchedulerDatabase.prototype[method] as (
    this: SchedulerDatabase,
    ...args: unknown[]
  ) => Promise<unknown>
  let held = false
  jest.spyOn(SchedulerDatabase.prototype, method).mockImplementation(async function (
    this: SchedulerDatabase,
    ...args: unknown[]
  ) {
    if (held || !new Error().stack?.includes(frame)) return original.apply(this, args)
    held = true
    if (method === "getTask") {
      const row = await original.apply(this, args)
      entered.release()
      await hold.promise
      return row
    }
    entered.release()
    await hold.promise
    return original.apply(this, args)
  } as never)
  return { entered: entered.promise, release: hold.release }
}

it("F4: a run that settles while the user pauses keeps the task paused", async () => {
  await schedulerDb.createTask(liveDraft())
  registerTaskExecutor("test", async () => ({ success: true }))
  const stats = holdCall("mutateTask", "updateTaskStats")
  const run = scheduler.runTaskNow("audit-task")
  await stats.entered
  try {
    expect(await scheduler.pauseTask("audit-task")).toBe(true)
  } finally {
    stats.release()
  }
  await run
  expect(await schedulerDb.getTask("audit-task")).toMatchObject({
    status: "paused",
    runCount: 1,
    successCount: 1,
  })
})

it("F4: advancing the schedule after a run does not resume a task paused meanwhile", async () => {
  await schedulerDb.createTask(liveDraft())
  registerTaskExecutor("test", async () => ({ success: true }))
  const nextRun = holdCall("getTask", "updateNextRunTime")
  const run = scheduler.runTaskNow("audit-task")
  await nextRun.entered
  try {
    await scheduler.pauseTask("audit-task")
  } finally {
    nextRun.release()
  }
  await run
  expect((await schedulerDb.getTask("audit-task"))?.status).toBe("paused")
})

it("F5: two runs that settle together both count", async () => {
  const task = liveDraft()
  task.config.overlapPolicy = "allow"
  await schedulerDb.createTask(task)
  const both = latch()
  let entered = 0
  registerTaskExecutor("test", async () => {
    entered += 1
    if (entered === 2) both.release()
    await both.promise
    return { success: true }
  })
  const runs = await Promise.all([
    scheduler.runTaskNow("audit-task"),
    scheduler.runTaskNow("audit-task"),
  ])
  expect(runs.map((run) => run?.status)).toEqual(["completed", "completed"])
  expect(await schedulerDb.getTask("audit-task")).toMatchObject({ runCount: 2, successCount: 2 })
})

it("F5: an older run's counters never roll back a later slot's maxRuns reservation", async () => {
  const slot = new Date(Date.now() - 2_000)
  const next = new Date(slot.getTime() + 1_000)
  const task = liveDraft({ nextRunAt: slot, trigger: { type: "interval", intervalMs: 1_000 } })
  task.config.maxRuns = 2
  task.config.overlapPolicy = "allow"
  await schedulerDb.createTask(task)
  registerTaskExecutor("test", async () => ({ success: true }))
  const firstClaim = await schedulerDb.claimTaskSlot(task.id, slot, next)
  expect(firstClaim?.runCount).toBe(1)
  const stats = holdCall("mutateTask", "updateTaskStats")
  const first = core().executeTask(firstClaim!, 0, {
    triggerSource: "schedule",
    scheduledFor: slot,
    scheduledSlotClaimed: true,
  })
  await stats.entered
  try {
    const secondClaim = await schedulerDb.claimTaskSlot(
      task.id,
      next,
      new Date(next.getTime() + 1_000)
    )
    expect(secondClaim).toMatchObject({ runCount: 2, nextRunAt: undefined })
    const second = await core().executeTask(secondClaim!, 0, {
      triggerSource: "schedule",
      scheduledFor: next,
      scheduledSlotClaimed: true,
    })
    expect(second.status).toBe("completed")
    expect((await schedulerDb.getTask(task.id))?.status).toBe("expired")
  } finally {
    stats.release()
  }
  await first
  expect(await schedulerDb.getTask(task.id)).toMatchObject({
    runCount: 2,
    successCount: 2,
    status: "expired",
  })
})

it("F7: cancel-previous starts the replacement once the cancelled run exits, at a cap of one", async () => {
  mockPolicy.maxConcurrentExecutions = 1
  scheduler.stop()
  scheduler = createTaskScheduler(timing())
  await scheduler.initialize()
  await settle(10)
  const task = liveDraft()
  task.config.overlapPolicy = "cancel-previous"
  await schedulerDb.createTask(task)
  const entered = latch()
  let calls = 0
  let active = 0
  let peak = 0
  const order: string[] = []
  registerTaskExecutor("test", async (_task, _execution, signal) => {
    calls += 1
    active += 1
    peak = Math.max(peak, active)
    const first = calls === 1
    if (first) {
      entered.release()
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true })
      )
    } else {
      order.push("replacement-started")
    }
    active -= 1
    if (first) {
      order.push("previous-exited")
      return { success: false, error: "aborted" }
    }
    return { success: true }
  })
  const first = scheduler.runTaskNow(task.id)
  await entered.promise
  const replacement = await scheduler.runTaskNow(task.id)
  expect(await first).toMatchObject({ status: "cancelled", terminalReason: "overlap-cancelled" })
  expect(replacement).toMatchObject({ status: "completed", terminalReason: "completed" })
  expect(peak).toBe(1)
  expect(order).toEqual(["previous-exited", "replacement-started"])
})

it.each(["pause", "delete", "stop"] as const)(
  "F12: a buffered start the drain already took respects %s during its row read",
  async (action) => {
    const task = liveDraft()
    task.config.overlapPolicy = "queue-all"
    await schedulerDb.createTask(task)
    const firstEntered = latch()
    const firstRelease = latch()
    let calls = 0
    registerTaskExecutor("test", async () => {
      calls += 1
      if (calls === 1) {
        firstEntered.release()
        await firstRelease.promise
      }
      return { success: true }
    })
    const first = scheduler.runTaskNow(task.id)
    await firstEntered.promise
    expect((await scheduler.runTaskNow(task.id))?.status).toBe("pending")
    const drain = holdCall("getTask", "drainOneBufferedStart")
    firstRelease.release()
    await first
    await drain.entered
    try {
      if (action === "pause") await scheduler.pauseTask(task.id)
      if (action === "delete") await scheduler.deleteTask(task.id)
      if (action === "stop") scheduler.stop()
    } finally {
      drain.release()
    }
    await settle(50)
    expect(calls).toBe(1)
  }
)

it("F13: refuses an interval its slot identity cannot tell apart, and keeps one-second slots apart", async () => {
  await expect(
    scheduler.createTask({
      name: "too fine",
      type: "test",
      trigger: { type: "interval", intervalMs: 100 },
    })
  ).rejects.toThrow(/intervalMs >= 1000/)

  const slot = new Date(Math.floor(Date.now() / 1000) * 1000 - 5_000 + 100)
  const task = liveDraft({ trigger: { type: "interval", intervalMs: 1_000 }, nextRunAt: slot })
  await schedulerDb.createTask(task)
  const executor = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", executor)
  await core().checkMissedTasks()
  expect(executor).toHaveBeenCalledTimes(2)
  expect(await schedulerDb.getTaskExecutions(task.id)).toHaveLength(2)
})

it("F14: a failure to record a successful run never runs its executor again", async () => {
  const task = liveDraft()
  task.config.maxRetries = 1
  task.config.retryDelay = 10
  await schedulerDb.createTask(task)
  const executor = jest.fn(async () => ({ success: true, output: { effectDone: true } }))
  registerTaskExecutor("test", executor)
  const original = SchedulerDatabase.prototype.mutateTask
  jest.spyOn(SchedulerDatabase.prototype, "mutateTask").mockImplementation(async function (
    this: SchedulerDatabase,
    id,
    mutate
  ) {
    if (new Error().stack?.includes("updateTaskStats")) {
      throw new Error("synthetic statistics persistence failure")
    }
    return original.call(this, id, mutate)
  })
  const run = await scheduler.runTaskNow(task.id)
  expect(run).toMatchObject({ status: "completed", output: { effectDone: true } })
  expect(run?.logs.some((log) => /Could not update the task's statistics/.test(log.message))).toBe(
    true
  )
  await settle(100)
  expect(executor).toHaveBeenCalledTimes(1)
  expect((await schedulerDb.getExecution(run!.id))?.status).toBe("completed")
})

// ── Audit 2026-11-17 F1 F2 F3: accepted work outlives the process ─────────────

async function restartScheduler(driver: SchedulerTimingDriver = timing()) {
  scheduler.stop()
  scheduler = createTaskScheduler(driver)
  await scheduler.initialize()
}
async function until(check: () => boolean | Promise<boolean>, what: string) {
  const deadline = Date.now() + 3_000
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error(`Did not settle: ${what}`)
    await settle(5)
  }
}
async function rawPendingStarts(taskId: string): Promise<string | undefined> {
  return (await getDb().scheduledTasks.get(taskId))?.pendingStarts
}
function controlledTiming() {
  let due: ((id: string, at: number) => void) | undefined
  const driver: SchedulerTimingDriver = {
    supportsLeaderElection: false,
    async start() {},
    stop() {},
    onDue(callback) {
      due = callback
    },
    arm() {},
    disarm() {},
  }
  return {
    driver,
    fire(id: string, at: number) {
      if (!due) throw new Error("No due callback registered")
      due(id, at)
    },
  }
}

it("F2: a slot claimed with its cursor still runs when the process stopped before it started", async () => {
  const clock = controlledTiming()
  await restartScheduler(clock.driver)
  const executor = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", executor)
  const slot = new Date(Date.now() + 100)
  const task = await scheduler.createTask({
    name: "claimed once",
    type: "test",
    trigger: { type: "once", runAt: slot },
    payload: {},
    config: { maxRetries: 0 },
    notification: { onStart: false, onComplete: false, onError: false },
  })
  const claimed = latch()
  const hold = latch()
  const original = schedulerDb.claimTaskSlot.bind(schedulerDb)
  jest.spyOn(schedulerDb, "claimTaskSlot").mockImplementationOnce(async (...args) => {
    const result = await original(...args)
    claimed.release()
    await hold.promise
    return result
  })
  await settle(Math.max(0, slot.getTime() - Date.now()) + 5)
  clock.fire(task.id, slot.getTime())
  await claimed.promise
  // The exact boundary: cursor and budget committed, no run row yet.
  expect(await schedulerDb.getTask(task.id)).toMatchObject({ runCount: 1, nextRunAt: undefined })
  expect(await schedulerDb.getTaskExecutions(task.id)).toHaveLength(0)
  expect(await rawPendingStarts(task.id)).toContain('"kind":"slot"')
  try {
    await restartScheduler()
  } finally {
    hold.release()
  }
  await until(
    async () =>
      (await schedulerDb.getTaskExecutions(task.id)).some((run) => run.status === "completed"),
    "the recovered slot completes"
  )
  expect(executor).toHaveBeenCalledTimes(1)
  const [run] = await schedulerDb.getTaskExecutions(task.id)
  expect(run).toMatchObject({ scheduledFor: slot, triggerSource: "schedule" })
  expect(await rawPendingStarts(task.id)).toBeUndefined()
  await until(
    async () => (await schedulerDb.getTask(task.id))?.status === "expired",
    "the one-shot expires"
  )
})

it("F2: a recovered claim the schedule has moved past follows the missed-run policy", async () => {
  const slot = new Date(Date.now() - 10 * 60_000)
  const task = liveDraft({ nextRunAt: slot })
  task.config.runMissedOnStartup = false
  await schedulerDb.createTask(task)
  const executor = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", executor)
  const occurrence = `occ-${task.id}-${Math.floor(slot.getTime() / 1000) * 1000}`
  expect(
    await schedulerDb.claimTaskSlot(task.id, slot, new Date(Date.now() + 60_000), {
      executionId: occurrence,
      triggerSource: "schedule",
    })
  ).not.toBeNull()
  await restartScheduler()
  await until(
    async () => (await schedulerDb.getExecution(occurrence)) !== null,
    "a row for the slot"
  )
  expect(await schedulerDb.getExecution(occurrence)).toMatchObject({
    status: "skipped",
    terminalReason: "missed-run-skipped",
    scheduledFor: slot,
  })
  expect(executor).not.toHaveBeenCalled()
  expect(await rawPendingStarts(task.id)).toBeUndefined()
})

it("F2: a claim whose task was paused before the restart is settled, not run", async () => {
  const slot = new Date(Date.now() - 1_000)
  const task = liveDraft({ nextRunAt: slot })
  await schedulerDb.createTask(task)
  const executor = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", executor)
  const occurrence = `occ-${task.id}-${Math.floor(slot.getTime() / 1000) * 1000}`
  await schedulerDb.claimTaskSlot(task.id, slot, new Date(Date.now() + 60_000), {
    executionId: occurrence,
    triggerSource: "schedule",
  })
  await schedulerDb.mutateTask(task.id, () => ({ status: "paused" }))
  await restartScheduler()
  await until(
    async () => (await schedulerDb.getExecution(occurrence)) !== null,
    "a row for the slot"
  )
  expect(await schedulerDb.getExecution(occurrence)).toMatchObject({
    status: "cancelled",
    terminalReason: "user-cancelled",
  })
  expect(executor).not.toHaveBeenCalled()
})

it("F1: a scheduled retry runs after a restart, once, under the id it was given", async () => {
  const task = liveDraft()
  task.config.maxRetries = 1
  task.config.retryDelay = 60
  task.config.maxRetryDelay = 60
  await schedulerDb.createTask(task)
  const executor = jest
    .fn(async () => ({ success: true }))
    .mockImplementationOnce(async () => ({ success: false, error: "transient" }))
  registerTaskExecutor("test", executor)
  const first = await scheduler.runTaskNow(task.id)
  expect(first).toMatchObject({ status: "failed", terminalReason: "retry-scheduled" })
  const pending = JSON.parse((await rawPendingStarts(task.id)) ?? "[]") as Array<{
    executionId: string
    attempt: number
  }>
  expect(pending).toEqual([expect.objectContaining({ kind: "retry", attempt: 1 })])
  await restartScheduler()
  await until(() => executor.mock.calls.length === 2, "the retry runs")
  await until(
    async () => (await schedulerDb.getExecution(pending[0].executionId))?.status === "completed",
    "the retry's row completes"
  )
  expect(await schedulerDb.getExecution(pending[0].executionId)).toMatchObject({
    triggerSource: "retry",
    retryAttempt: 1,
  })
  expect(await rawPendingStarts(task.id)).toBeUndefined()
  await settle(150)
  expect(executor).toHaveBeenCalledTimes(2)
})

it("F1: a retry a pause called off stays off across a restart", async () => {
  const task = liveDraft()
  task.config.maxRetries = 1
  task.config.retryDelay = 60
  task.config.maxRetryDelay = 60
  await schedulerDb.createTask(task)
  const executor = jest.fn(async () => ({ success: false, error: "transient" }))
  registerTaskExecutor("test", executor)
  expect((await scheduler.runTaskNow(task.id))?.terminalReason).toBe("retry-scheduled")
  await scheduler.pauseTask(task.id)
  await until(async () => (await rawPendingStarts(task.id)) === undefined, "the retry is forgotten")
  await scheduler.resumeTask(task.id)
  await restartScheduler()
  await settle(200)
  expect(executor).toHaveBeenCalledTimes(1)
})

it("F3/F04: durable buffered starts survive a restart and drain in FIFO order with payloadOverride", async () => {
  const task = liveDraft()
  task.config.overlapPolicy = "queue-all"
  await schedulerDb.createTask(task)
  const entered = latch()
  const hold = latch()
  const observedPayloads: unknown[] = []
  let callIndex = 0
  const executor = jest.fn(async (runningTask: ScheduledTask) => {
    callIndex += 1
    observedPayloads.push(runningTask.payload?.echo)
    if (callIndex === 1) {
      entered.release()
      await hold.promise
    }
    return { success: true }
  })
  registerTaskExecutor("test", executor)

  const first = scheduler.runTaskNow(task.id)
  await entered.promise
  const queued1 = await scheduler.runTaskNow(task.id, { payload: { echo: "first-queued" } })
  const queued2 = await scheduler.runTaskNow(task.id, { payload: { echo: "second-queued" } })
  expect(queued1?.status).toBe("pending")
  expect(queued2?.status).toBe("pending")
  expect(await schedulerDb.getExecution(queued1!.id)).toMatchObject({ status: "pending" })
  expect(await schedulerDb.getExecution(queued2!.id)).toMatchObject({ status: "pending" })

  // Stop scheduler mid-flight and start a fresh instance (simulating restart).
  scheduler.stop()
  hold.release()
  await first
  scheduler = createTaskScheduler(timing())
  await scheduler.initialize()

  await until(
    async () =>
      (await schedulerDb.getExecution(queued1!.id))?.status === "completed" &&
      (await schedulerDb.getExecution(queued2!.id))?.status === "completed",
    "both durable queued starts execute and complete after restart"
  )
  expect(executor).toHaveBeenCalledTimes(3)
  expect(observedPayloads).toEqual([undefined, "first-queued", "second-queued"])
  expect(await rawPendingStarts(task.id)).toBeUndefined()
})

it("F04: expired durable queued starts settle as skipped with queue-expired on restart", async () => {
  const task = liveDraft()
  task.config.overlapPolicy = "queue-all"
  task.config.queueRetentionMs = 20
  await schedulerDb.createTask(task)
  const entered = latch()
  const hold = latch()
  const executor = jest.fn(async () => {
    entered.release()
    await hold.promise
    return { success: true }
  })
  registerTaskExecutor("test", executor)

  const first = scheduler.runTaskNow(task.id)
  await entered.promise
  const queued = await scheduler.runTaskNow(task.id)
  expect(queued?.status).toBe("pending")

  scheduler.stop()
  hold.release()
  await first
  await settle(40)

  scheduler = createTaskScheduler(timing())
  await scheduler.initialize()
  await until(
    async () => (await schedulerDb.getExecution(queued!.id))?.status === "skipped",
    "expired queued start settles as skipped"
  )
  expect(await schedulerDb.getExecution(queued!.id)).toMatchObject({
    status: "skipped",
    terminalReason: "queue-expired",
  })
  expect(executor).toHaveBeenCalledTimes(1)
  expect(await rawPendingStarts(task.id)).toBeUndefined()
})

it("F04: a task paused or moved before restart cancels durable queued starts without running them", async () => {
  const task = liveDraft()
  task.config.overlapPolicy = "queue-all"
  await schedulerDb.createTask(task)
  const entered = latch()
  const hold = latch()
  const executor = jest.fn(async () => {
    entered.release()
    await hold.promise
    return { success: true }
  })
  registerTaskExecutor("test", executor)

  const first = scheduler.runTaskNow(task.id)
  await entered.promise
  const queued = await scheduler.runTaskNow(task.id)
  scheduler.stop()
  hold.release()
  await first

  // Simulate another surface moving the task to a remote host while the daemon was down.
  await schedulerDb.mutateTask(task.id, () => ({
    owner: {
      kind: "remote-host",
      hostId: "remote-1",
      hostLabel: "Brain",
      remoteItemId: "r-1",
      operationId: "op-1",
      movedAt: Date.now(),
    },
  }))

  scheduler = createTaskScheduler(timing())
  await scheduler.initialize()
  await until(
    async () => (await schedulerDb.getExecution(queued!.id))?.status === "cancelled",
    "remote-owned queued start is settled cancelled"
  )
  expect(await schedulerDb.getExecution(queued!.id)).toMatchObject({
    status: "cancelled",
    terminalReason: "owned-elsewhere",
  })
  expect(executor).toHaveBeenCalledTimes(1)
  expect(await rawPendingStarts(task.id)).toBeUndefined()
})

it("F3: a pause settles the starts it drops from the buffer", async () => {
  const task = liveDraft()
  task.config.overlapPolicy = "queue-all"
  await schedulerDb.createTask(task)
  const entered = latch()
  const hold = latch()
  registerTaskExecutor("test", async () => {
    entered.release()
    await hold.promise
    return { success: true }
  })
  const first = scheduler.runTaskNow(task.id)
  await entered.promise
  const queued = await scheduler.runTaskNow(task.id)
  await scheduler.pauseTask(task.id)
  hold.release()
  await first
  await until(
    async () => (await schedulerDb.getExecution(queued!.id))?.status === "cancelled",
    "the dropped start is settled"
  )
  expect(await schedulerDb.getExecution(queued!.id)).toMatchObject({
    terminalReason: "user-cancelled",
  })
})

it("queue-one: every start a newer one displaces is recorded, even when they arrive together", async () => {
  const task = liveDraft()
  task.config.overlapPolicy = "queue-one"
  await schedulerDb.createTask(task)
  const entered = latch()
  const hold = latch()
  let calls = 0
  registerTaskExecutor("test", async () => {
    calls += 1
    if (calls === 1) {
      entered.release()
      await hold.promise
    }
    return { success: true }
  })
  const first = scheduler.runTaskNow(task.id)
  await entered.promise
  const a = await scheduler.runTaskNow(task.id)
  const [b, c] = await Promise.all([scheduler.runTaskNow(task.id), scheduler.runTaskNow(task.id)])
  hold.release()
  await first
  await until(() => calls === 2, "the newest buffered start runs")
  await until(
    async () =>
      (await Promise.all([a, b].map((run) => schedulerDb.getExecution(run!.id)))).every(
        (row) => row?.status === "skipped"
      ),
    "both displaced starts are recorded"
  )
  for (const displaced of [a, b]) {
    expect(await schedulerDb.getExecution(displaced!.id)).toMatchObject({
      status: "skipped",
      terminalReason: "overlap-skipped",
    })
  }
  await until(
    async () => (await schedulerDb.getExecution(c!.id))?.status === "completed",
    "the newest start completes"
  )
})

it("account switch: a run whose account database closed while it ran records nothing in the next one", async () => {
  const { activateAccountDatabase, activeDatabaseName, clearAccountDatabaseSelection } =
    await import("@/lib/db/schema")
  const { flushPendingAccountWrites } = await import("@/lib/accounts/pending-write-flush")
  const { default: Dexie } = await import("dexie")
  const { notifyTaskEvent } = jest.requireMock("./notification-integration") as {
    notifyTaskEvent: jest.Mock
  }
  notifyTaskEvent.mockClear()
  const home = activeDatabaseName()
  const task = liveDraft({ notification: { onStart: false, onComplete: true, onError: false } })
  await schedulerDb.createTask(task)
  const entered = latch()
  const hold = latch()
  registerTaskExecutor("test", async () => {
    entered.release()
    await hold.promise
    return { success: true, output: { secret: "account A output" } }
  })
  const run = scheduler.runTaskNow(task.id)
  await entered.promise
  // A run still working holds no switch: only recording an outcome does.
  expect(flushPendingAccountWrites()).toBeUndefined()
  activateAccountDatabase("scheduler-switch-probe")
  const away = activeDatabaseName()
  expect(away).not.toBe(home)
  let execution: Awaited<typeof run>
  try {
    hold.release()
    execution = await run
    await settle(30)
    // The next account's database was never opened, let alone written to,
    // and nobody there heard about the run.
    expect(await Dexie.exists(away)).toBe(false)
    expect(notifyTaskEvent).not.toHaveBeenCalled()
  } finally {
    clearAccountDatabaseSelection()
  }
  expect(activeDatabaseName()).toBe(home)
  // The account it started in keeps the row as the run left it...
  expect(await schedulerDb.getExecution(execution!.id)).toMatchObject({ status: "running" })
  expect(await schedulerDb.getTask(task.id)).toMatchObject({ successCount: 0 })
  // ...and settles it when its scheduler next starts.
  await restartScheduler()
  expect(await schedulerDb.getExecution(execution!.id)).toMatchObject({
    status: "cancelled",
    terminalReason: "interrupted-on-restart",
  })
})

it("account switch: a switch waits for a run that is recording its outcome", async () => {
  const { flushPendingAccountWrites } = await import("@/lib/accounts/pending-write-flush")
  const { notifyTaskEvent } = jest.requireMock("./notification-integration") as {
    notifyTaskEvent: jest.Mock
  }
  const task = liveDraft({ notification: { onStart: false, onComplete: true, onError: false } })
  await schedulerDb.createTask(task)
  const notifying = latch()
  const notified = latch()
  notifyTaskEvent.mockImplementationOnce(async () => {
    notifying.release()
    await notified.promise
  })
  registerTaskExecutor("test", async () => ({ success: true }))
  const run = scheduler.runTaskNow(task.id)
  await notifying.promise
  const flushing = flushPendingAccountWrites()
  expect(flushing).toBeDefined()
  let flushed = false
  void flushing!.then(() => {
    flushed = true
  })
  await settle(30)
  expect(flushed).toBe(false)
  notified.release()
  await flushing
  // Released only once the run's row was written.
  expect(await schedulerDb.getExecution((await run)!.id)).toMatchObject({ status: "completed" })
  expect(flushPendingAccountWrites()).toBeUndefined()
})

it("F15: pausing while updateNextRunTime resolves never re-arms a paused task in the timing driver", async () => {
  const task = liveDraft()
  await schedulerDb.createTask(task)
  registerTaskExecutor("test", async () => ({ success: true }))
  const realMutate = SchedulerDatabase.prototype.mutateTask
  let nextRunMutateEntered = false
  const entered = latch()
  const hold = latch()
  const spy = jest
    .spyOn(SchedulerDatabase.prototype, "mutateTask")
    .mockImplementation(async function (this: SchedulerDatabase, taskId, mutate) {
      const out = await realMutate.call(this, taskId, mutate)
      if (!nextRunMutateEntered && out?.nextRunAt && out.runCount === 1) {
        nextRunMutateEntered = true
        entered.release()
        await hold.promise
      }
      return out
    })
  try {
    const run = scheduler.runTaskNow(task.id)
    await entered.promise
    await scheduler.pauseTask(task.id)
    hold.release()
    await run
    expect((await schedulerDb.getTask(task.id))?.status).toBe("paused")
    expect(scheduler.getStatus().scheduledCount).toBe(0)
  } finally {
    hold.release()
    spy.mockRestore()
  }
})

it("F16: a one-shot task with maxRuns: 1 keeps its scheduled retry armed in the timing driver across a restart", async () => {
  const slot = new Date(Date.now() - 1_000)
  const task = liveDraft({
    id: "once-retry-restart",
    trigger: { type: "once", runAt: slot },
    nextRunAt: slot,
  })
  task.config.maxRuns = 1
  task.config.maxRetries = 1
  task.config.retryDelay = 60_000
  task.config.maxRetryDelay = 60_000
  await schedulerDb.createTask(task)

  const executor = jest
    .fn<Promise<TaskExecutorResult>, [ScheduledTask, TaskExecution]>(async (_t, exec) => ({
      success: true,
      output: { origin: exec.originExecutionId },
    }))
    .mockImplementationOnce(async () => ({ success: false, error: "transient failure" }))
  registerTaskExecutor("test", executor)

  const runtime = scheduler as unknown as {
    lifecycleVersion: number
    handleTaskDue(id: string, slotMs: number, version: number): Promise<void>
    executeTask(...args: unknown[]): Promise<unknown>
  }
  const executeSpy = jest.spyOn(runtime, "executeTask")
  let onDueCallback: ((alarmId: string, firedAtMs: number) => void) | undefined
  try {
    await runtime.handleTaskDue(task.id, slot.getTime(), runtime.lifecycleVersion)
    await Promise.all(executeSpy.mock.results.map((r) => r.value))
  } finally {
    executeSpy.mockRestore()
  }

  const before = await schedulerDb.getTaskExecutions(task.id)
  expect(before[0]).toMatchObject({
    status: "failed",
    terminalReason: "retry-scheduled",
    retryScheduledAt: expect.any(Date),
  })

  scheduler.stop()
  const baseDriver = timing()
  const armSpy = jest.fn(baseDriver.arm.bind(baseDriver))
  const driver = {
    ...baseDriver,
    arm: armSpy,
    onDue(cb: (alarmId: string, firedAtMs: number) => void) {
      onDueCallback = cb
      baseDriver.onDue(cb)
    },
  }
  scheduler = createTaskScheduler(driver)
  await scheduler.initialize()

  expect(armSpy).toHaveBeenCalledWith(`retry:${task.id}`, expect.any(Number))
  expect(scheduler.getStatus().scheduledCount).toBe(1)
  expect((await schedulerDb.getTask(task.id))?.status).toBe("active")

  const armedCall = armSpy.mock.calls.find(([id]) => id === `retry:${task.id}`)!
  onDueCallback!(`retry:${task.id}`, armedCall[1] as number)
  await until(() => executor.mock.calls.length === 2, "the recovered one-shot retry executes")
  await until(
    async () => (await schedulerDb.getTask(task.id))?.status === "expired",
    "the one-shot task expires once its retry settles"
  )
  const runs = await schedulerDb.getTaskExecutions(task.id)
  const retryRow = runs.find((r) => r.retryAttempt === 1)
  expect(retryRow).toMatchObject({
    status: "completed",
    triggerSource: "retry",
    originExecutionId: before[0]!.id,
    scheduledFor: slot,
  })
})

describe("boot replay gate (ADR-0260 §4)", () => {
  const HELD = { allowed: false, reason: "safeBoot" as const }
  afterEach(() => __resetTopicsForTesting())

  it("holds a recurring task's missed slots, and replays them once replays may run", async () => {
    const task = draft()
    task.config.maxMissedRuns = 1
    await seed(task)
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", executor)
    publishTopic("recovery.boot", HELD)

    await sweep()
    await settle(30)
    expect(executor).not.toHaveBeenCalled()
    expect(readTopic("recovery.bootReplayHolds")?.["scheduler-catch-up"]).toBe(1)

    publishTopic("recovery.boot", { allowed: true })
    await until(() => executor.mock.calls.length === 1, "the held slot replays")
    expect(readTopic("recovery.bootReplayHolds")).toEqual({})
  })

  it("moves a task that only skips missed slots on to its next slot while held", async () => {
    const task = draft()
    task.config.runMissedOnStartup = false
    await seed(task)
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", executor)
    publishTopic("recovery.boot", HELD)

    await sweep()
    await until(
      async () => ((await schedulerDb.getTask(task.id))?.nextRunAt?.getTime() ?? 0) > Date.now(),
      "the task moves on to a future slot"
    )
    expect(executor).not.toHaveBeenCalled()
    expect(readTopic("recovery.bootReplayHolds") ?? {}).toEqual({})
  })

  it("holds a scheduled retry across a restart, then runs it once, under its own id", async () => {
    const task = liveDraft()
    task.config.maxRetries = 1
    task.config.retryDelay = 60
    task.config.maxRetryDelay = 60
    await schedulerDb.createTask(task)
    const executor = jest
      .fn(async () => ({ success: true }))
      .mockImplementationOnce(async () => ({ success: false, error: "transient" }))
    registerTaskExecutor("test", executor)
    expect((await scheduler.runTaskNow(task.id))?.terminalReason).toBe("retry-scheduled")
    const pending = JSON.parse((await rawPendingStarts(task.id)) ?? "[]") as Array<{
      executionId: string
    }>

    publishTopic("recovery.boot", HELD)
    await restartScheduler()
    await settle(150)
    expect(executor).toHaveBeenCalledTimes(1)
    expect(readTopic("recovery.bootReplayHolds")?.["scheduler-pending-start"]).toBe(1)
    expect(await rawPendingStarts(task.id)).toBeDefined()

    publishTopic("recovery.boot", { allowed: true })
    await until(() => executor.mock.calls.length === 2, "the held retry runs")
    await until(
      async () => (await schedulerDb.getExecution(pending[0].executionId))?.status === "completed",
      "the retry's row completes"
    )
    await settle(150)
    expect(executor).toHaveBeenCalledTimes(2)
  })
})

describe("backfill account, epoch and lifecycle isolation (F01)", () => {
  function backfillableTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
    const createdAt = new Date(Date.now() - 3 * 60 * 60_000)
    return liveDraft({
      id: "bf-scoped",
      name: "Scoped Backfill Task",
      trigger: { type: "interval", intervalMs: 30 * 60_000 },
      payload: { marker: "account-A-secret" },
      createdAt,
      ...overrides,
    })
  }

  function twoSlotRange(task: ScheduledTask) {
    return {
      start: new Date(task.createdAt.getTime() + 30 * 60_000),
      end: new Date(task.createdAt.getTime() + 60 * 60_000),
    }
  }

  async function unlockAccount(accountId: string): Promise<string> {
    const { activateAccountDatabase, activeDatabaseName } = await import("@/lib/db/schema")
    const { AccountContentCipher, activateAccountContentCipher } =
      await import("@/lib/accounts/content-cipher")
    activateAccountDatabase(accountId)
    const dbName = activeDatabaseName()
    activateAccountContentCipher(await AccountContentCipher.createForTesting(accountId, dbName))
    return dbName
  }

  afterEach(async () => {
    const { clearAccountDatabaseSelection } = await import("@/lib/db/schema")
    const { lockAccountContentCipher } = await import("@/lib/accounts/content-cipher")
    clearAccountDatabaseSelection()
    lockAccountContentCipher()
  })

  it("stops remaining backfill slots when the scheduler stops and switches to another unlocked account (A -> B)", async () => {
    const { clearAccountDatabaseSelection } = await import("@/lib/db/schema")
    const { default: Dexie } = await import("dexie")

    const dbA = await unlockAccount("backfill-acct-a")
    const task = backfillableTask()
    await schedulerDb.createTask(task)

    const entered = latch()
    const hold = latch()
    const executor = jest.fn(async (runningTask: ScheduledTask) => {
      if (executor.mock.calls.length === 1) {
        entered.release()
        await hold.promise
      }
      return { success: true, output: { from: runningTask.payload } }
    })
    registerTaskExecutor("test", executor)

    const batch = scheduler.backfillTask(task.id, twoSlotRange(task))
    await entered.promise

    scheduler.stop()
    const dbB = await unlockAccount("backfill-acct-b")
    expect(dbB).not.toBe(dbA)
    await schedulerDb.createTask(
      backfillableTask({ id: "other-b-task", payload: { marker: "account-B" } })
    )

    hold.release()
    const results = await batch
    await settle(30)

    expect(executor).toHaveBeenCalledTimes(1)
    expect(results.length).toBeLessThanOrEqual(1)
    expect(await schedulerDb.getTaskExecutions(task.id)).toEqual([])
    const allBExecutions = await getDb().scheduledTaskRuns.toArray()
    expect(allBExecutions).toEqual([])

    clearAccountDatabaseSelection()
    await Dexie.delete(dbA)
    await Dexie.delete(dbB)
  })

  it("stops remaining backfill slots on account switch even without scheduler.stop()", async () => {
    const { activateAccountDatabase, activeDatabaseName, clearAccountDatabaseSelection } =
      await import("@/lib/db/schema")
    const { default: Dexie } = await import("dexie")

    const dbA = await unlockAccount("backfill-noswitch-stop-a")
    const task = backfillableTask()
    await schedulerDb.createTask(task)

    const entered = latch()
    const hold = latch()
    const executor = jest.fn(async () => {
      if (executor.mock.calls.length === 1) {
        entered.release()
        await hold.promise
      }
      return { success: true }
    })
    registerTaskExecutor("test", executor)

    const batch = scheduler.backfillTask(task.id, twoSlotRange(task))
    await entered.promise

    activateAccountDatabase("backfill-noswitch-stop-b")
    const dbB = activeDatabaseName()
    hold.release()
    await batch
    await settle(30)

    expect(executor).toHaveBeenCalledTimes(1)
    expect(await Dexie.exists(dbB)).toBe(false)

    clearAccountDatabaseSelection()
    await Dexie.delete(dbA)
    await Dexie.delete(dbB)
  })

  it("stops remaining backfill slots when account A locks and re-unlocks (epoch bump)", async () => {
    const { activeDatabaseName, clearAccountDatabaseSelection } = await import("@/lib/db/schema")
    const { lockAccountContentCipher } = await import("@/lib/accounts/content-cipher")
    const { default: Dexie } = await import("dexie")

    const dbA = await unlockAccount("backfill-reunlock-a")
    const task = backfillableTask()
    await schedulerDb.createTask(task)

    const entered = latch()
    const hold = latch()
    const executor = jest.fn(async () => {
      if (executor.mock.calls.length === 1) {
        entered.release()
        await hold.promise
      }
      return { success: true }
    })
    registerTaskExecutor("test", executor)

    const batch = scheduler.backfillTask(task.id, twoSlotRange(task))
    await entered.promise

    // Lock A, then re-unlock the same account A before slot 1 settles.
    clearAccountDatabaseSelection()
    lockAccountContentCipher()
    await unlockAccount("backfill-reunlock-a")
    expect(activeDatabaseName()).toBe(dbA)

    hold.release()
    const results = await batch
    await settle(30)

    expect(executor).toHaveBeenCalledTimes(1)
    expect(results.length).toBeLessThanOrEqual(1)

    clearAccountDatabaseSelection()
    await Dexie.delete(dbA)
  })

  it("stops remaining backfill slots when auto-paused after consecutive failures", async () => {
    const task = backfillableTask({
      id: "bf-autopause",
      config: {
        ...liveDraft().config,
        maxRetries: 0,
        pauseAfterConsecutiveFailures: 1,
      },
    })
    await schedulerDb.createTask(task)
    const executor = jest.fn(async () => ({ success: false, error: "boom" }))
    registerTaskExecutor("test", executor)

    const results = await scheduler.backfillTask(task.id, twoSlotRange(task))
    expect(executor).toHaveBeenCalledTimes(1)
    expect(results).toHaveLength(1)
    expect(results[0].status).toBe("failed")
    expect((await schedulerDb.getTask(task.id))?.status).toBe("paused")
  })

  it("stops remaining backfill slots when the task is deleted mid-batch", async () => {
    const task = backfillableTask()
    await schedulerDb.createTask(task)

    const entered = latch()
    const hold = latch()
    const executor = jest.fn(async () => {
      if (executor.mock.calls.length === 1) {
        entered.release()
        await hold.promise
      }
      return { success: true }
    })
    registerTaskExecutor("test", executor)

    const batch = scheduler.backfillTask(task.id, twoSlotRange(task))
    await entered.promise
    await scheduler.deleteTask(task.id)
    hold.release()

    const results = await batch
    expect(executor).toHaveBeenCalledTimes(1)
    expect(results).toHaveLength(1)
  })

  it("stops remaining backfill slots when the task moves to another host mid-batch", async () => {
    const task = backfillableTask()
    await schedulerDb.createTask(task)

    const entered = latch()
    const hold = latch()
    const executor = jest.fn(async () => {
      if (executor.mock.calls.length === 1) {
        entered.release()
        await hold.promise
      }
      return { success: true }
    })
    registerTaskExecutor("test", executor)

    const batch = scheduler.backfillTask(task.id, twoSlotRange(task))
    await entered.promise
    const handoff = scheduler.setTaskOwner(task.id, {
      kind: "remote-host",
      hostId: "brain-2",
      hostLabel: "Always-on Brain",
      remoteItemId: "remote-bf-1",
      operationId: "op-bf-move-1",
      movedAt: Date.now(),
    })
    // The wrapper cancels immediately. The handoff must still wait for the executor itself.
    const results = await batch
    expect((await schedulerDb.getTask(task.id))?.owner).toBeUndefined()
    hold.release()
    expect((await handoff)?.owner).toMatchObject({ hostId: "brain-2" })
    expect(executor).toHaveBeenCalledTimes(1)
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ status: "cancelled", terminalReason: "owned-elsewhere" })
  })

  it("stops an active task's backfill when paused mid-batch, while still allowing explicit backfill of an already-paused task", async () => {
    const activeTask = backfillableTask({ id: "bf-pause-mid", status: "active" })
    await schedulerDb.createTask(activeTask)

    const entered = latch()
    const hold = latch()
    const executor = jest.fn(async () => {
      if (executor.mock.calls.length === 1) {
        entered.release()
        await hold.promise
      }
      return { success: true }
    })
    registerTaskExecutor("test", executor)

    const batch = scheduler.backfillTask(activeTask.id, twoSlotRange(activeTask))
    await entered.promise
    await scheduler.pauseTask(activeTask.id)
    hold.release()

    const partial = await batch
    expect(executor).toHaveBeenCalledTimes(1)
    expect(partial).toHaveLength(1)

    // Explicit backfill on an already-paused task runs all slots in range.
    executor.mockClear()
    const pausedTask = backfillableTask({ id: "bf-already-paused", status: "paused" })
    await schedulerDb.createTask(pausedTask)
    const pausedRuns = await scheduler.backfillTask(pausedTask.id, twoSlotRange(pausedTask))
    expect(executor).toHaveBeenCalledTimes(2)
    expect(pausedRuns).toHaveLength(2)
    expect(pausedRuns.every((run) => run.status === "completed")).toBe(true)
  })

  it("stops backfill once maxRuns quota is reached", async () => {
    const task = backfillableTask({
      id: "bf-quota",
      config: {
        ...liveDraft().config,
        maxRuns: 1,
      },
    })
    await schedulerDb.createTask(task)
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", executor)

    const results = await scheduler.backfillTask(task.id, twoSlotRange(task))
    expect(executor).toHaveBeenCalledTimes(1)
    expect(results).toHaveLength(1)
    expect((await schedulerDb.getTask(task.id))?.status).toBe("expired")
  })

  it("stops before slot 2 when an account switch happens right after slot 1 finishes", async () => {
    const { clearAccountDatabaseSelection } = await import("@/lib/db/schema")
    const { default: Dexie } = await import("dexie")

    const dbA = await unlockAccount("backfill-after-slot1-a")
    const task = backfillableTask({ id: "bf-after-slot1" })
    await schedulerDb.createTask(task)

    let dbB = ""
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", executor)

    // Switch account on the first read after slot 1 ran, whichever read that is.
    const realGetTask = SchedulerDatabase.prototype.getTask
    const spy = jest
      .spyOn(SchedulerDatabase.prototype, "getTask")
      .mockImplementation(async function (this: SchedulerDatabase, id: string) {
        if (id === task.id && !dbB && executor.mock.calls.length === 1) {
          dbB = await unlockAccount("backfill-after-slot1-b")
        }
        return realGetTask.call(this, id)
      })
    try {
      const results = await scheduler.backfillTask(task.id, twoSlotRange(task))
      expect(executor).toHaveBeenCalledTimes(1)
      expect(results).toHaveLength(1)
      expect(results[0].status).toBe("completed")
      expect(await getDb().scheduledTaskRuns.toArray()).toEqual([])
    } finally {
      spy.mockRestore()
      clearAccountDatabaseSelection()
      await Dexie.delete(dbA)
      if (dbB) await Dexie.delete(dbB)
    }
  })

  it("governs concurrent backfill batches through the task overlap policy without cross-account leakage", async () => {
    const task = backfillableTask({
      id: "bf-concurrent",
      config: { ...liveDraft().config, overlapPolicy: "skip" },
    })
    await schedulerDb.createTask(task)

    const entered = latch()
    const hold = latch()
    const executor = jest.fn(async () => {
      if (executor.mock.calls.length === 1) {
        entered.release()
        await hold.promise
      }
      return { success: true }
    })
    registerTaskExecutor("test", executor)

    const range = {
      start: new Date(task.createdAt.getTime() + 30 * 60_000),
      end: new Date(task.createdAt.getTime() + 30 * 60_000),
    }
    const first = scheduler.backfillTask(task.id, range)
    await entered.promise
    const second = await scheduler.backfillTask(task.id, range)
    hold.release()
    const firstResults = await first

    expect(firstResults).toHaveLength(1)
    expect(firstResults[0].status).toBe("completed")
    expect(second).toHaveLength(1)
    expect(second[0]).toMatchObject({ status: "skipped", terminalReason: "overlap-skipped" })
    expect(executor).toHaveBeenCalledTimes(1)
  })
})

describe("notification delivery tracking and standalone resend", () => {
  it("resends only failed channels without re-running the task executor and updates the delivery ledger", async () => {
    const task = liveDraft({
      notification: {
        onStart: false,
        onComplete: true,
        onError: true,
        channels: ["toast", "webhook"],
        webhookUrl: "https://example.com/hook",
      },
    })
    await schedulerDb.createTask(task)
    const executor = jest.fn(async () => ({ success: true, output: { ok: true } }))
    registerTaskExecutor("test", executor)

    const { notifyTaskEvent, deliverTaskNotification } = jest.requireMock(
      "./notification-integration"
    ) as {
      notifyTaskEvent: jest.Mock
      deliverTaskNotification: jest.Mock
    }
    notifyTaskEvent.mockImplementationOnce(async (_t: ScheduledTask, exec: TaskExecution) => {
      exec.delivery = {
        status: "partial",
        eventType: "complete",
        updatedAt: 1_000,
        channels: [
          {
            channel: "toast",
            status: "delivered",
            eventType: "complete",
            attempts: 1,
            attemptedAt: 1_000,
            deliveredAt: 1_000,
          },
          {
            channel: "webhook",
            status: "failed",
            eventType: "complete",
            attempts: 1,
            attemptedAt: 1_000,
            httpStatus: 503,
            error: "Service Unavailable",
          },
        ],
      }
    })

    const run = await scheduler.runTaskNow(task.id)
    expect(run?.status).toBe("completed")
    expect(executor).toHaveBeenCalledTimes(1)
    const storedBefore = await schedulerDb.getExecution(run!.id)
    expect(storedBefore?.delivery?.status).toBe("partial")

    deliverTaskNotification.mockClear()
    const outcome = await scheduler.resendExecutionNotification(run!.id)
    expect(outcome.ok).toBe(true)
    // Task executor must NOT run again during a notification resend.
    expect(executor).toHaveBeenCalledTimes(1)
    expect(deliverTaskNotification).toHaveBeenCalledWith(
      expect.objectContaining({ id: task.id }),
      expect.objectContaining({ id: run!.id }),
      "complete",
      { channels: ["webhook"] }
    )

    const storedAfter = await schedulerDb.getExecution(run!.id)
    expect(storedAfter?.delivery?.status).toBe("delivered")
    expect(storedAfter?.delivery?.resendCount).toBe(1)
    expect(storedAfter?.delivery?.channels).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ channel: "toast", status: "delivered", attempts: 1 }),
        expect.objectContaining({ channel: "webhook", status: "delivered", attempts: 2 }),
      ])
    )
  })
})

describe("a briefing that announces itself (R13)", () => {
  it("keeps what became of its notice, and sends that notice again without a new report", async () => {
    const row = { channel: "desktop", eventType: "complete", attemptedAt: 1 } as const
    const failed: TaskExecutionDeliverySummary = {
      status: "failed",
      eventType: "complete",
      updatedAt: 1,
      channels: [{ ...row, status: "failed", attempts: 1, error: "center is full" }],
    }
    const task = liveDraft({
      id: "briefing",
      type: "radar-report",
      notification: { onStart: false, onComplete: false, onError: true },
    })
    await schedulerDb.createTask(task)
    const executor = jest.fn(async () => ({
      success: true,
      output: { reportId: "r1" },
      delivery: failed,
    }))
    registerTaskExecutor("radar-report", executor)

    const run = await scheduler.runTaskNow(task.id)
    // The report was made; only telling the person failed.
    expect(await schedulerDb.getExecution(run!.id)).toMatchObject({
      status: "completed",
      delivery: failed,
    })

    mockBriefingNotice.mockResolvedValueOnce({
      ...failed,
      status: "delivered",
      channels: [{ ...row, status: "delivered", attempts: 1 }],
    })
    expect((await scheduler.resendExecutionNotification(run!.id)).ok).toBe(true)
    expect(mockBriefingNotice).toHaveBeenCalledWith("r1", "briefing")
    expect(executor).toHaveBeenCalledTimes(1)
    expect((await schedulerDb.getExecution(run!.id))?.delivery).toMatchObject({
      status: "delivered",
      resendCount: 1,
    })
  })
})

describe("personal scheduling and condition monitoring (Batch D)", () => {
  it("skipNextOccurrence advances a recurring task by one slot and records an occurrence-skipped row", async () => {
    const firstSlot = new Date("2030-06-01T09:00:00.000Z")
    const task = liveDraft({
      id: "skip-next-cron",
      trigger: { type: "cron", cronExpression: "0 9 * * *", timezone: "UTC" },
      nextRunAt: firstSlot,
    })
    await schedulerDb.createTask(task)

    const updated = await scheduler.skipNextOccurrence(task.id)
    expect(updated?.nextRunAt?.toISOString()).toBe("2030-06-02T09:00:00.000Z")
    expect(updated?.trigger.cronExpression).toBe("0 9 * * *")
    expect(updated?.lastTerminalReason).toBe("occurrence-skipped")

    const runs = await schedulerDb.getTaskExecutions(task.id)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({
      status: "skipped",
      terminalReason: "occurrence-skipped",
      scheduledFor: firstSlot,
    })
  })

  it("rescheduleNextOccurrence moves only the next run and resumes regular cadence once that run fires", async () => {
    const originalSlot = new Date("2030-06-02T09:00:00.000Z")
    const movedSlot = new Date("2030-06-01T18:00:00.000Z")
    const task = liveDraft({
      id: "reschedule-next-cron",
      trigger: { type: "cron", cronExpression: "0 9 * * *", timezone: "UTC" },
      nextRunAt: originalSlot,
    })
    await schedulerDb.createTask(task)

    const rescheduled = await scheduler.rescheduleNextOccurrence(task.id, movedSlot)
    expect(rescheduled?.nextRunAt).toEqual(movedSlot)
    expect(rescheduled?.trigger.cronExpression).toBe("0 9 * * *")
    expect(rescheduled?.trigger.nextRunOverride).toEqual({
      runAt: movedSlot,
      replacesSlot: originalSlot,
    })

    // Fire the overridden slot: it should run, clear nextRunOverride, and
    // advance straight to 2030-06-03T09:00:00Z (not re-run replaced 06-02T09:00).
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", executor)
    const runtime = scheduler as unknown as {
      lifecycleVersion: number
      handleTaskDue(id: string, slotMs: number, version: number): Promise<void>
      executeTask(...args: unknown[]): Promise<unknown>
    }
    const executeSpy = jest.spyOn(runtime, "executeTask")
    try {
      await runtime.handleTaskDue(task.id, movedSlot.getTime(), runtime.lifecycleVersion)
      await Promise.all(executeSpy.mock.results.map((r) => r.value))
    } finally {
      executeSpy.mockRestore()
    }

    const after = await schedulerDb.getTask(task.id)
    expect(after?.trigger.nextRunOverride).toBeUndefined()
    expect(after?.nextRunAt?.toISOString()).toBe("2030-06-03T09:00:00.000Z")
    expect(executor).toHaveBeenCalledTimes(1)
  })

  it("skips holiday dates listed in trigger.excludedDates when creating and advancing schedules", async () => {
    const firstSlot = new Date("2030-10-01T09:00:00.000Z")
    const task = liveDraft({
      id: "holiday-skip-cron",
      trigger: {
        type: "cron",
        cronExpression: "0 9 * * *",
        timezone: "UTC",
        excludedDates: ["2030-10-02", "2030-10-03"],
      },
      nextRunAt: firstSlot,
    })
    await schedulerDb.createTask(task)

    const updated = await scheduler.skipNextOccurrence(task.id)
    expect(updated?.nextRunAt?.toISOString()).toBe("2030-10-04T09:00:00.000Z")
  })

  it("suppresses completion notifications when notifyOnlyOnChange sees unchanged output", async () => {
    const task = liveDraft({
      id: "notify-only-on-change",
      notification: {
        onStart: false,
        onComplete: true,
        onError: true,
        notifyOnlyOnChange: true,
        channels: ["toast"],
      },
    })
    await schedulerDb.createTask(task)
    let call = 0
    registerTaskExecutor("test", async () => {
      call += 1
      if (call <= 2) {
        return { success: true, output: { summary: "Price $100", timestamp: call * 1000 } }
      }
      return { success: true, output: { summary: "Price $85", timestamp: call * 1000 } }
    })

    const { notifyTaskEvent } = jest.requireMock("./notification-integration") as {
      notifyTaskEvent: jest.Mock
    }
    notifyTaskEvent.mockClear()

    // 1st run establishes baseline and notifies.
    const r1 = await scheduler.runTaskNow(task.id)
    expect(r1?.status).toBe("completed")
    expect(notifyTaskEvent).toHaveBeenCalledTimes(1)

    // 2nd run has identical output modulo volatile timestamp -> suppressed.
    const r2 = await scheduler.runTaskNow(task.id)
    expect(r2?.status).toBe("completed")
    expect(notifyTaskEvent).toHaveBeenCalledTimes(1)
    const storedR2 = await schedulerDb.getExecution(r2!.id)
    expect(storedR2?.delivery).toMatchObject({
      status: "skipped",
      eventType: "complete",
      channels: [expect.objectContaining({ status: "skipped", reason: "unchanged" })],
    })

    // 3rd run changes output -> notifies again and updates monitorState preview.
    const r3 = await scheduler.runTaskNow(task.id)
    expect(r3?.status).toBe("completed")
    expect(notifyTaskEvent).toHaveBeenCalledTimes(2)
    const after = await schedulerDb.getTask(task.id)
    expect(after?.monitorState?.lastOutputPreview).toBe("Price $85")
    expect(after?.monitorState?.lastChanged).toBe(true)
  })

  it("auto-pauses with condition-met when stopCondition matches and still notifies", async () => {
    const task = liveDraft({
      id: "stop-condition-monitor",
      config: {
        timeout: 5_000,
        maxRetries: 0,
        retryDelay: 100,
        runMissedOnStartup: false,
        stopCondition: { mode: "output-matches", pattern: "/in stock/i" },
      },
      notification: {
        onStart: false,
        onComplete: true,
        onError: true,
        notifyOnlyOnChange: true,
        channels: ["toast"],
      },
    })
    await schedulerDb.createTask(task)
    let call = 0
    registerTaskExecutor("test", async () => {
      call += 1
      return {
        success: true,
        output: { summary: call === 1 ? "Out of stock" : "Back IN STOCK!" },
      }
    })

    const { notifyTaskEvent } = jest.requireMock("./notification-integration") as {
      notifyTaskEvent: jest.Mock
    }
    notifyTaskEvent.mockClear()

    await scheduler.runTaskNow(task.id)
    expect((await schedulerDb.getTask(task.id))?.status).toBe("active")

    await scheduler.runTaskNow(task.id)
    const stopped = await schedulerDb.getTask(task.id)
    expect(stopped?.status).toBe("paused")
    expect(stopped?.nextRunAt).toBeUndefined()
    expect(stopped?.lastTerminalReason).toBe("condition-met")
    expect(stopped?.monitorState?.stopConditionMatches).toBe(1)
    expect(notifyTaskEvent).toHaveBeenCalledTimes(2)
  })
})

describe("audit regressions: A1, A3, A11, and delivery-uncertain retry suppression", () => {
  it("A3: blocks a re-trigger after manual cancel while the cancelled executor is still draining", async () => {
    const task = liveDraft({
      id: "a3-drain-guard",
      config: {
        timeout: 10_000,
        maxRetries: 0,
        retryDelay: 50,
        runMissedOnStartup: false,
        overlapPolicy: "skip",
      },
    })
    await schedulerDb.createTask(task)

    let releaseFirst!: () => void
    const firstEntered = new Promise<void>((resolve) => {
      registerTaskExecutor("test", async () => {
        resolve()
        await new Promise<void>((done) => {
          releaseFirst = done
        })
        return { success: true }
      })
    })

    let firstId = ""
    const firstRunPromise = scheduler.runTaskNow(task.id, {
      onAccepted: (exec) => {
        firstId = exec.id
      },
    })
    await firstEntered

    // Manually cancel the first run while its executor stays blocked.
    const cancelOutcome = await scheduler.cancelExecution(firstId)
    expect(cancelOutcome).toEqual({ cancelled: true })
    const firstRun = await firstRunPromise
    expect(firstRun?.status).toBe("cancelled")
    expect(scheduler.getActiveWorkCount()).toBe(1)

    // Immediate second trigger must NOT start while the first executor is still draining.
    const secondRun = await scheduler.runTaskNow(task.id)
    expect(secondRun?.status).toBe("skipped")
    expect(secondRun?.terminalReason).toBe("overlap-skipped")

    // Once the first executor actually exits, draining clears and a new trigger runs.
    releaseFirst()
    for (let i = 0; i < 50 && scheduler.getActiveWorkCount() > 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(scheduler.getActiveWorkCount()).toBe(0)
    registerTaskExecutor("test", async () => ({ success: true, output: { ok: true } }))
    const thirdRun = await scheduler.runTaskNow(task.id)
    expect(thirdRun?.status).toBe("completed")
  })

  it("A11: enforces overlapPolicy across two TaskScheduler instances sharing the account DB", async () => {
    const task = liveDraft({
      id: "a11-two-instances",
      config: {
        timeout: 10_000,
        maxRetries: 0,
        retryDelay: 50,
        runMissedOnStartup: false,
        overlapPolicy: "skip",
      },
    })
    await schedulerDb.createTask(task)

    let releaseFirst!: () => void
    let startedCount = 0
    const firstEntered = new Promise<void>((resolve) => {
      registerTaskExecutor("test", async () => {
        startedCount += 1
        resolve()
        await new Promise<void>((done) => {
          releaseFirst = done
        })
        return { success: true }
      })
    })

    const peer = createTaskScheduler(timing())
    await peer.initialize()
    try {
      const firstRun = scheduler.runTaskNow(task.id)
      await firstEntered

      // Second instance has an empty in-memory runningByTask map, yet must
      // observe the shared DB live execution and skip.
      const secondRun = await peer.runTaskNow(task.id)
      expect(secondRun?.status).toBe("skipped")
      expect(secondRun?.terminalReason).toBe("overlap-skipped")
      expect(startedCount).toBe(1)

      releaseFirst()
      expect((await firstRun)?.status).toBe("completed")
    } finally {
      peer.stop()
    }
  })

  it("补充 1: suppresses scheduler retries when an executor returns or throws delivery-uncertain", async () => {
    const task = liveDraft({
      id: "supp1-no-retry",
      config: {
        timeout: 10_000,
        maxRetries: 2,
        retryDelay: 10,
        runMissedOnStartup: false,
      },
    })
    await schedulerDb.createTask(task)

    let calls = 0
    registerTaskExecutor("test", async () => {
      calls += 1
      return {
        success: false,
        error: "External agent timed out after dispatch",
        terminalReason: "delivery-uncertain",
      }
    })
    const first = await scheduler.runTaskNow(task.id)
    expect(first?.status).toBe("failed")
    expect(first?.terminalReason).toBe("delivery-uncertain")
    expect(first?.retryScheduledAt).toBeUndefined()
    expect(calls).toBe(1)

    // Also verify thrown error with `deliveryUncertain: true` suppresses retries.
    registerTaskExecutor("test", async () => {
      calls += 1
      throw Object.assign(new Error("uncertain throw"), { deliveryUncertain: true })
    })
    const second = await scheduler.runTaskNow(task.id)
    expect(second?.status).toBe("failed")
    expect(second?.terminalReason).toBe("delivery-uncertain")
    expect(second?.retryScheduledAt).toBeUndefined()
    expect(calls).toBe(2)
  })

  it("A1: scheduled Host executionRuns row passes real enforceExternalRunAuthority without run_not_found", async () => {
    const { enforceExternalRunAuthority } =
      await import("@/lib/ai/agent/external/policy/run-authority")
    const { getExecutionRun } = await import("@/lib/db/execution-runs")
    const { startToolExecutionRun, finishToolExecutionRun } =
      await import("@/lib/execution/acting-authority")
    const { bindPersonalEgressOptions, personalEgressOptionsSource } =
      await import("@/lib/execution/personal-egress")

    // Without a Host executionRuns row (the pre-fix bug when only
    // `scheduledTaskRuns` held the ID), enforceExternalRunAuthority rejects
    // with `run_not_found` before reaching any external adapter.
    const missingOpts = bindPersonalEgressOptions({}, { executionRunId: "missing-sched-run" })
    await expect(
      enforceExternalRunAuthority(personalEgressOptionsSource(missingOpts), missingOpts)
    ).rejects.toThrow(/run_not_found/)

    // With startToolExecutionRun (as executeExternalAgentTask now mints),
    // real enforceExternalRunAuthority resolves the scheduled/service run row
    // and finishToolExecutionRun settles its final status cleanly.
    const hostRun = await startToolExecutionRun(undefined, {
      runId: "a1-real-sched-run",
      automation: "schedule",
      title: "Scheduled external agent: A1",
    })
    const boundOpts = bindPersonalEgressOptions(
      { permissionMode: "default" as const },
      { executionRunId: hostRun.id }
    )
    const resolved = await enforceExternalRunAuthority(
      personalEgressOptionsSource(boundOpts),
      boundOpts
    )
    expect(resolved).toBeDefined()
    await finishToolExecutionRun(hostRun.id, false)

    const hostRow = await getExecutionRun(hostRun.id)
    expect(hostRow?.status).toBe("completed")
    expect(hostRow?.actingIdentity?.trigger).toBe("schedule")
  })

  it("P2-3 (A3): preserves draining release handle across stop() + initialize() so cancel-previous still waits", async () => {
    const task = liveDraft({
      id: "p2-3-restart-drain",
      config: {
        timeout: 10_000,
        maxRetries: 0,
        retryDelay: 50,
        runMissedOnStartup: false,
        overlapPolicy: "cancel-previous",
      },
    })
    await schedulerDb.createTask(task)

    let releaseOld!: () => void
    let secondStartedBeforeOldExited = false
    let oldExited = false
    const oldEntered = new Promise<void>((resolve) => {
      registerTaskExecutor("test", async () => {
        resolve()
        await new Promise<void>((done) => {
          releaseOld = () => {
            oldExited = true
            done()
          }
        })
        return { success: true }
      })
    })

    const firstPromise = scheduler.runTaskNow(task.id)
    await oldEntered
    scheduler.stop()
    await firstPromise

    await scheduler.initialize()
    expect(scheduler.getActiveWorkCount()).toBe(1)

    registerTaskExecutor("test", async () => {
      if (!oldExited) secondStartedBeforeOldExited = true
      return { success: true }
    })

    const secondPromise = scheduler.runTaskNow(task.id)
    // Give second run a tick to prove it is waiting on `executionReleases`, not racing ahead.
    await new Promise((r) => setTimeout(r, 25))
    expect(secondStartedBeforeOldExited).toBe(false)

    releaseOld()
    const second = await secondPromise
    expect(second?.status).toBe("completed")
    expect(secondStartedBeforeOldExited).toBe(false)
  })

  it("#6: retries boot stale-execution recovery on subsequent periodic ticks after a transient DB error", async () => {
    const task = liveDraft({ id: "boot-retry-task" })
    await schedulerDb.createTask(task)
    await schedulerDb.createExecution({
      id: "orphaned-from-crash",
      taskId: task.id,
      taskName: task.name,
      taskType: task.type,
      status: "running",
      retryAttempt: 0,
      startedAt: new Date(Date.now() - 60_000),
      logs: [],
    })

    scheduler.stop()
    const original = schedulerDb.interruptStaleExecutions.bind(schedulerDb)
    let attempts = 0
    const spy = jest
      .spyOn(schedulerDb, "interruptStaleExecutions")
      .mockImplementation(async (...args) => {
        attempts += 1
        if (attempts === 1) {
          throw new Error("transient IndexedDB error")
        }
        return original(...args)
      })

    try {
      scheduler = createTaskScheduler(timing())
      await scheduler.initialize()
      expect(attempts).toBe(1)
      expect((await schedulerDb.getExecution("orphaned-from-crash"))?.status).toBe("running")

      // Next periodic tick retries and succeeds without re-running on tick 3.
      await (scheduler as unknown as { checkMissedTasks: () => Promise<void> }).checkMissedTasks()
      expect(attempts).toBe(2)
      expect((await schedulerDb.getExecution("orphaned-from-crash"))?.status).toBe("cancelled")

      await (scheduler as unknown as { checkMissedTasks: () => Promise<void> }).checkMissedTasks()
      expect(attempts).toBe(2)
    } finally {
      spy.mockRestore()
    }
  })

  it("#12: recovers a claimed once-task slot when a crash happens between createExecution and executor dispatch", async () => {
    const due = new Date(Date.now() - 10_000)
    const task = liveDraft({
      id: "pre-dispatch-once-task",
      trigger: { type: "once", runAt: due },
      nextRunAt: undefined,
      runCount: 1,
      config: {
        timeout: 10_000,
        maxRetries: 0,
        retryDelay: 50,
        runMissedOnStartup: true,
        missedRunPolicy: "latest",
        catchupWindowMs: 60_000,
        maxMissedRuns: 1,
      },
    })
    await schedulerDb.createTask(task)
    await schedulerDb.addPendingStart(task.id, {
      kind: "slot",
      executionId: "exec-crashed-pre-dispatch",
      scheduledFor: due,
      triggerSource: "schedule",
      deferNextRunUpdate: false,
      claimedAt: due,
    })
    // Simulate a crash after createExecution(..., { preDispatch: true }) but
    // before markExecutionDispatched / executor invocation.
    await schedulerDb.createExecution(
      {
        id: "exec-crashed-pre-dispatch",
        taskId: task.id,
        taskName: task.name,
        taskType: task.type,
        status: "running",
        retryAttempt: 0,
        scheduledFor: due,
        triggerSource: "schedule",
        startedAt: due,
        logs: [],
      },
      { preDispatch: true }
    )

    const executor = jest.fn(async () => ({ success: true, output: { recovered: true } }))
    registerTaskExecutor("test", executor)

    await restartScheduler()
    await until(
      async () =>
        (await schedulerDb.getExecution("exec-crashed-pre-dispatch"))?.status === "completed",
      "pre-dispatch claimed slot executes and completes after restart"
    )
    expect(executor).toHaveBeenCalledTimes(1)
    expect(await rawPendingStarts(task.id)).toBeUndefined()
  })

  it("#12: does not replay a claimed slot after markExecutionDispatched committed before a crash", async () => {
    const due = new Date(Date.now() - 10_000)
    const task = liveDraft({
      id: "post-dispatch-once-task",
      trigger: { type: "once", runAt: due },
      nextRunAt: undefined,
      runCount: 1,
      config: {
        timeout: 10_000,
        maxRetries: 0,
        retryDelay: 50,
        runMissedOnStartup: true,
        missedRunPolicy: "latest",
        catchupWindowMs: 60_000,
        maxMissedRuns: 1,
      },
    })
    await schedulerDb.createTask(task)
    await schedulerDb.addPendingStart(task.id, {
      kind: "slot",
      executionId: "exec-crashed-post-dispatch",
      scheduledFor: due,
      triggerSource: "schedule",
      deferNextRunUpdate: false,
      claimedAt: due,
    })
    const exec: TaskExecution = {
      id: "exec-crashed-post-dispatch",
      taskId: task.id,
      taskName: task.name,
      taskType: task.type,
      status: "running",
      retryAttempt: 0,
      scheduledFor: due,
      triggerSource: "schedule",
      startedAt: due,
      logs: [],
    }
    await schedulerDb.createExecution(exec, { preDispatch: true })
    await schedulerDb.markExecutionDispatched(exec)

    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", executor)

    await restartScheduler()
    await settle(150)

    expect(executor).not.toHaveBeenCalled()
    expect((await schedulerDb.getExecution("exec-crashed-post-dispatch"))?.status).toBe("cancelled")
    expect((await schedulerDb.getExecution("exec-crashed-post-dispatch"))?.terminalReason).toBe(
      "interrupted-on-restart"
    )
  })
})

it.each([
  { type: "cron", cronExpression: "* * * * *", timezone: "UTC" } as const,
  { type: "interval", intervalMs: 60_000, timezone: "UTC" } as const,
])("T02: a minute schedule ($type) leaves a whole excluded day in one step", async (trigger) => {
  const from = new Date("2030-10-01T23:59:00Z")
  const task = draft({
    trigger: { ...trigger, excludedDates: ["2030-10-02", "2030-10-03"] },
    nextRunAt: from,
    createdAt: from,
  })
  const next = (
    scheduler as unknown as { computeNextAfterSlot(task: ScheduledTask, slot: Date): Date }
  ).computeNextAfterSlot(task, from)
  expect(next.toISOString()).toBe("2030-10-04T00:00:00.000Z")
})

/** Only the clock is faked: fake-indexeddb runs on the real timers. */
const FAKE_DATE_ONLY: NonNullable<Parameters<typeof jest.useFakeTimers>[0]> = {
  doNotFake: [
    "hrtime",
    "nextTick",
    "performance",
    "queueMicrotask",
    "setImmediate",
    "clearImmediate",
    "setInterval",
    "clearInterval",
    "setTimeout",
    "clearTimeout",
  ],
}

describe("a slot is judged by when its timer may fire, not by its canonical instant", () => {
  type Due = (taskId: string, firedAtMs: number) => void
  let due!: Due
  let armed!: Map<string, number>
  const wired = (): SchedulerTimingDriver => ({
    ...timing(),
    onDue: (callback) => {
      due = callback
    },
    arm: (taskId, fireAtMs) => {
      armed.set(taskId, fireAtMs)
    },
    disarm: (taskId) => {
      armed.delete(taskId)
    },
  })
  const boot = async () => {
    scheduler.stop()
    armed = new Map()
    scheduler = createTaskScheduler(wired())
    await scheduler.initialize()
  }
  const HOURLY = { type: "interval", intervalMs: 3_600_000 } as const
  const SKIP = { runMissedOnStartup: false, missedRunPolicy: "skip" } as const
  const counted = () => {
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", executor)
    return executor
  }
  /** Fire the task's current arm and let the run it starts settle. */
  const fire = async (taskId: string) => {
    due(taskId, armed.get(taskId)!)
    await settle(60)
  }

  beforeEach(() => {
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: Date.parse("2026-10-22T12:00:00Z") })
    jest.spyOn(Math, "random").mockReturnValue(0.5)
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  const row = (nextRunAt: string, overrides: Partial<ScheduledTask> = {}) => {
    const base = draft()
    return draft({
      trigger: HOURLY,
      nextRunAt: new Date(nextRunAt),
      ...overrides,
      config: { ...base.config, ...SKIP, ...overrides.config },
    })
  }

  it("T01: a sweep inside the jitter window leaves the armed run alone", async () => {
    const executor = counted()
    const task = row("2026-10-22T12:00:10Z", { trigger: { ...HOURLY, jitterMs: 10_000 } })
    await schedulerDb.createTask(task)
    await boot()

    jest.setSystemTime(Date.parse("2026-10-22T12:00:11Z"))
    await sweep()
    expect((await schedulerDb.getTask(task.id))?.nextRunAt).toEqual(task.nextRunAt)

    jest.setSystemTime(armed.get(task.id)!)
    await fire(task.id)
    expect(executor).toHaveBeenCalledTimes(1)
    const [run] = await schedulerDb.getTaskExecutions(task.id)
    expect(run.scheduledFor).toEqual(task.nextRunAt)
  })

  it("T01: a restart inside the jitter window still runs the slot", async () => {
    const executor = counted()
    const task = row("2026-10-22T11:59:55Z", { trigger: { ...HOURLY, jitterMs: 60_000 } })
    await schedulerDb.createTask(task)
    await boot()
    await sweep()
    await fire(task.id)
    expect(executor).toHaveBeenCalledTimes(1)
  })

  it("T01: jitter wider than the period does not turn the next slot into a backlog", async () => {
    const executor = counted()
    const task = row("2026-10-22T12:00:00Z", {
      trigger: { type: "interval", intervalMs: 60_000, jitterMs: 300_000 },
    })
    await schedulerDb.createTask(task)
    await boot()
    jest.setSystemTime(armed.get(task.id)!)
    await fire(task.id)
    expect(executor).toHaveBeenCalledTimes(1)
  })

  it("a sweep does not take a slot whose timer is being answered", async () => {
    const executor = counted()
    const task = row("2026-10-22T12:00:10Z")
    await schedulerDb.createTask(task)
    await boot()
    jest.setSystemTime(Date.parse("2026-10-22T12:00:10.005Z"))
    const read = holdCall("getTask", "answerDueSlot")
    due(task.id, armed.get(task.id)!)
    await read.entered
    await sweep()
    read.release()
    await settle(60)
    expect(executor).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["one slot", 4 * 60_000],
    ["many slots", 300 * 60_000],
  ])("T03: %s that expired before boot follows the skip policy", async (_label, lateMs) => {
    const executor = counted()
    const task = row(new Date(Date.now() - lateMs).toISOString(), {
      trigger: { type: "interval", intervalMs: 300_000 },
      config: { ...draft().config, ...SKIP, catchupWindowMs: 10_000 },
    })
    await schedulerDb.createTask(task)
    await boot()
    await fire(task.id)
    expect(executor).not.toHaveBeenCalled()
    const next = (await schedulerDb.getTask(task.id))!.nextRunAt!
    expect(next.getTime()).toBeGreaterThan(Date.now())
    expect(armed.get(task.id)).toBe(next.getTime())
  })

  it("T03: one slot that expired before boot is replayed when the policy says so", async () => {
    const executor = counted()
    const task = row(new Date(Date.now() - 4 * 60_000).toISOString(), {
      trigger: { type: "interval", intervalMs: 300_000 },
      config: { ...draft().config, missedRunPolicy: "latest" },
    })
    await schedulerDb.createTask(task)
    await boot()
    await fire(task.id)
    expect(executor).toHaveBeenCalledTimes(1)
    const [run] = await schedulerDb.getTaskExecutions(task.id)
    expect(run.triggerSource).toBe("catch-up")
  })

  it.each([
    ["exactly on time", 0, 1],
    ["a throttled timer's lateness", 59_000, 1],
    ["a sleep through the slot", 50 * 60_000, 0],
  ])("T03: %s after boot starts %i ms late", async (_label, lateMs, runs) => {
    const executor = counted()
    const slot = Date.parse("2026-10-22T12:00:10Z")
    const task = row(new Date(slot).toISOString())
    await schedulerDb.createTask(task)
    await boot()
    jest.setSystemTime(slot + lateMs)
    await fire(task.id)
    expect(executor).toHaveBeenCalledTimes(runs)
  })
})

describe("an execution that follows a run", () => {
  type Ending = { runId: string; result: TaskExecutorResult }
  let admitted: string[]
  let waitedFor: string[]
  let payloads: Array<Record<string, unknown> | undefined>
  let endings: Ending[]
  let wake: () => void

  /** Admits one run per start and answers when `end` says how that run ended. */
  function followingExecutor({ parks = false } = {}) {
    admitted = []
    waitedFor = []
    payloads = []
    endings = []
    const waiting = new Set<() => void>()
    wake = () => {
      for (const check of waiting) check()
    }
    registerTaskExecutor("test", async (task, _execution, signal) => {
      const host = followedRunHost(signal)
      payloads.push(task.payload)
      let runId = host.runId
      if (!runId) {
        runId = `run-${admitted.length + 1}`
        admitted.push(runId)
        await host.follow(runId)
      }
      waitedFor.push(runId)
      const release = parks ? host.park() : () => undefined
      return new Promise<TaskExecutorResult>((resolve, reject) => {
        const check = () => {
          const ending = endings.find((entry) => entry.runId === runId)
          if (ending) resolve(ending.result)
        }
        waiting.add(check)
        signal.addEventListener("abort", () => reject(new Error(String(signal.reason))), {
          once: true,
        })
        check()
      }).finally(release)
    })
  }
  function end(runId: string, result: TaskExecutorResult) {
    endings.push({ runId, result })
    wake()
  }
  const announced = () =>
    jest.mocked(notifyTaskEvent).mock.calls.map(([, execution, event]) => [execution.id, event])

  async function followedTask(config: Partial<ScheduledTask["config"]> = {}, id = "follows") {
    const task = liveDraft()
    task.id = id
    task.config = { ...task.config, retryDelay: 20, maxRetryDelay: 20, ...config }
    task.notification = { onStart: true, onComplete: true, onError: true }
    await schedulerDb.createTask(task)
    return task
  }

  beforeEach(() => {
    jest.mocked(notifyTaskEvent).mockClear()
    jest.mocked(dispatchScheduledTaskSettled).mockClear()
  })

  it("is counted and announced once, when the run ends, also after two restarts", async () => {
    followingExecutor()
    const task = await followedTask()
    const first = scheduler.runTaskNow(task.id, { payload: { day: "monday" } })
    await until(() => waitedFor.length === 1, "the run is admitted")

    await restartScheduler()
    const { id } = (await first)!
    await until(() => waitedFor.length === 2, "the run is waited for again")
    await restartScheduler()
    await until(() => waitedFor.length === 3, "and again")

    expect(admitted).toEqual(["run-1"])
    expect(waitedFor).toEqual(["run-1", "run-1", "run-1"])
    expect(payloads.map((payload) => payload?.day)).toEqual(["monday", "monday", "monday"])
    expect((await schedulerDb.getExecution(id))?.status).toBe("running")
    expect((await schedulerDb.getTask(task.id))?.runCount).toBe(0)
    expect(announced()).toEqual([[id, "start"]])

    end("run-1", { success: true })
    await until(
      async () => (await schedulerDb.getExecution(id))?.status === "completed",
      "the execution ends with its run"
    )
    await until(() => announced().length === 2, "its end is announced")
    await restartScheduler()
    await settle(30)
    expect(announced()).toEqual([
      [id, "start"],
      [id, "complete"],
    ])
    expect(await schedulerDb.getTask(task.id)).toMatchObject({ runCount: 1, successCount: 1 })
    expect(await rawPendingStarts(task.id)).toBeUndefined()
    expect(await schedulerDb.getTaskExecutions(task.id)).toHaveLength(1)
  })

  it("comes back from its entry where the history rows did not outlive the process", async () => {
    followingExecutor()
    const task = await followedTask()
    void scheduler.runTaskNow(task.id)
    await until(() => waitedFor.length === 1, "the run is admitted")
    scheduler.stop()
    await settle(5)
    await getDb().scheduledTaskRuns.clear()
    await restartScheduler()
    await until(() => waitedFor.length === 2, "the run is waited for again")
    end("run-1", { success: false, error: "no", retryable: false })
    await until(
      async () => (await schedulerDb.getTaskExecutions(task.id))[0]?.status === "failed",
      "the execution fails with its run"
    )
    expect(admitted).toEqual(["run-1"])
  })

  it("keeps a run it follows out of the way of its own task's next start", async () => {
    followingExecutor()
    const task = await followedTask({ overlapPolicy: "skip" })
    void scheduler.runTaskNow(task.id)
    await until(() => waitedFor.length === 1, "the run is admitted")
    await restartScheduler()
    await until(() => waitedFor.length === 2, "the run is waited for again")
    await expect(scheduler.runTaskNow(task.id)).resolves.toMatchObject({
      status: "skipped",
      terminalReason: "overlap-skipped",
    })
    end("run-1", { success: true })
  })

  it("records how the run of a task paused meanwhile ended, and starts nothing for it", async () => {
    followingExecutor()
    const task = await followedTask({ maxRetries: 1 })
    const first = scheduler.runTaskNow(task.id)
    await until(() => waitedFor.length === 1, "the run is admitted")
    await scheduler.pauseTask(task.id)
    await restartScheduler()
    await until(() => waitedFor.length === 2, "the run is waited for again")
    end("run-1", { success: true })
    const { id } = (await first)!
    await until(
      async () => (await schedulerDb.getExecution(id))?.status === "completed",
      "the execution ends with its run"
    )
    expect(await schedulerDb.getTask(task.id)).toMatchObject({ status: "paused", runCount: 1 })
    expect(admitted).toEqual(["run-1"])
  })

  it("retries a failed run with the same arguments and announces the last failure only", async () => {
    followingExecutor()
    const task = await followedTask({ maxRetries: 1 })
    const first = scheduler.runTaskNow(task.id, { payload: { day: "monday" } })
    await until(() => waitedFor.length === 1, "the run is admitted")
    end("run-1", { success: false, error: "flaky" })
    expect(await first).toMatchObject({ status: "failed", terminalReason: "retry-scheduled" })
    expect(announced().filter(([, event]) => event === "error")).toEqual([])

    await restartScheduler()
    await until(() => admitted.length === 2, "the retry admits a run of its own")
    expect(payloads.map((payload) => payload?.day)).toEqual(["monday", "monday"])
    end("run-2", { success: false, error: "still broken" })
    await until(
      () => announced().some(([, event]) => event === "error"),
      "the last failure is announced"
    )
    await settle(60)
    expect(admitted).toHaveLength(2)
    const [last, before] = await schedulerDb.getTaskExecutions(task.id)
    expect(before.id).toBe((await first)!.id)
    expect(last).toMatchObject({ status: "failed", error: "still broken", retryAttempt: 1 })
    expect(announced().filter(([, event]) => event === "error")).toEqual([[last.id, "error"]])
    expect(jest.mocked(dispatchScheduledTaskSettled)).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["the run says its work must not be repeated", { retryable: false }, "failed", ["error"]],
    ["a person cancelled the run", { terminalReason: "user-cancelled" as const }, "cancelled", []],
  ])("never retries when %s", async (_name, ending, status, events) => {
    followingExecutor()
    const task = await followedTask({ maxRetries: 3 })
    const first = scheduler.runTaskNow(task.id)
    await until(() => waitedFor.length === 1, "the run is admitted")
    end("run-1", { success: false, error: "no", ...ending })
    expect((await first)?.status).toBe(status)
    await settle(60)
    expect(admitted).toEqual(["run-1"])
    expect(announced().map(([, event]) => event)).toEqual(["start", ...events])
  })

  it("does not retry arguments it could not keep", async () => {
    followingExecutor()
    const task = await followedTask({ maxRetries: 1 })
    void scheduler.runTaskNow(task.id, { payload: { blob: "x".repeat(20_000) } })
    await until(() => waitedFor.length === 1, "the run is admitted")
    await restartScheduler()
    await until(() => waitedFor.length === 2, "the run is waited for again")
    end("run-1", { success: false, error: "flaky" })
    await until(() => announced().some(([, event]) => event === "error"), "the failure is final")
    await settle(60)
    expect(admitted).toEqual(["run-1"])
  })

  it("says nothing about an end another tab recorded first", async () => {
    followingExecutor()
    const task = await followedTask()
    const first = scheduler.runTaskNow(task.id)
    await until(() => waitedFor.length === 1, "the run is admitted")
    const [execution] = await schedulerDb.getTaskExecutions(task.id)
    await schedulerDb.settleFollowedExecution({
      ...execution,
      status: "completed",
      completedAt: new Date(),
    })
    end("run-1", { success: true })
    await first
    expect(announced()).toEqual([[execution.id, "start"]])
    expect((await schedulerDb.getTask(task.id))?.runCount).toBe(0)
  })

  it("holds no slot of the host while its run stands still", async () => {
    mockPolicy.maxConcurrentExecutions = 1
    await restartScheduler()
    await settle(5)
    followingExecutor({ parks: true })
    const waiting = await followedTask({}, "waits")
    const other = await followedTask({ overlapPolicy: "skip" }, "other")
    void scheduler.runTaskNow(waiting.id)
    await until(() => waitedFor.length === 1, "the run stands still")
    const second = scheduler.runTaskNow(other.id)
    await until(() => waitedFor.length === 2, "another task still starts")
    end("run-2", { success: true })
    expect((await second)?.status).toBe("completed")
    end("run-1", { success: true })
  })
})

it("announces the failure of an ordinary task after its last attempt only", async () => {
  jest.mocked(notifyTaskEvent).mockClear()
  const task = liveDraft()
  task.config = { ...task.config, maxRetries: 1, retryDelay: 20, maxRetryDelay: 20 }
  task.notification = { onStart: false, onComplete: false, onError: true }
  await schedulerDb.createTask(task)
  registerTaskExecutor("test", async () => {
    throw new Error("broken")
  })
  await scheduler.runTaskNow(task.id)
  await until(
    async () => (await schedulerDb.getTaskExecutions(task.id)).length === 2,
    "the retry ran"
  )
  await until(() => jest.mocked(notifyTaskEvent).mock.calls.length > 0, "the failure is announced")
  await settle(20)
  expect(notifyTaskEvent).toHaveBeenCalledTimes(1)
  expect(jest.mocked(notifyTaskEvent).mock.calls[0][1]).toMatchObject({ retryAttempt: 1 })
})

describe("whom a task's runs act for (ADR-0243)", () => {
  const person = { kind: "local-person" }
  const proof = { localAuthorization: LOCAL_PERSON_RUN } as const
  const input = {
    name: "Nightly",
    type: "test" as const,
    trigger: { type: "interval" as const, intervalMs: 3_600_000 },
    payload: { agentId: "codex", prompt: "Fix it" },
  }
  const stored = async (id: string) => (await schedulerDb.getTask(id))?.authorizedBy

  it("is the person only for a task they created themselves", async () => {
    const own = await scheduler.createTask(input, proof)
    expect(await stored(own.id)).toEqual(person)
    // A write that names no creator is stored as the user's. It proves nothing.
    const unproven = await scheduler.createTask(input)
    expect((await schedulerDb.getTask(unproven.id))?.createdBy).toEqual({ kind: "user" })
    expect(await stored(unproven.id)).toBeUndefined()
    const claimed = await scheduler.createTask({ ...input, authorizedBy: person } as never)
    expect(await stored(claimed.id)).toBeUndefined()
  })

  it("becomes the person when they edit it or turn it on", async () => {
    const createdBy = { kind: "agent" as const, sessionId: "s" }
    const edited = await scheduler.createTask({ ...input, createdBy })
    await scheduler.updateTask(edited.id, {}, { source: "user" })
    expect(await stored(edited.id)).toBeUndefined()
    await scheduler.updateTask(edited.id, {}, { source: "user", ...proof })
    expect(await stored(edited.id)).toEqual(person)

    const off = await scheduler.createTask({ ...input, createdBy })
    await scheduler.pauseTask(off.id)
    await expect(scheduler.resumeTask(off.id)).resolves.toBe(true)
    expect(await stored(off.id)).toBeUndefined()
    await scheduler.pauseTask(off.id)
    await expect(scheduler.resumeTask(off.id, proof)).resolves.toBe(true)
    expect(await schedulerDb.getTask(off.id)).toMatchObject({
      status: "active",
      authorizedBy: person,
    })
  })

  it("stops being the person once anyone else changes what the task does", async () => {
    const task = await scheduler.createTask(input, proof)
    await scheduler.updateTask(task.id, { name: "Renamed" }, { source: "agent" })
    await scheduler.pauseTask(task.id)
    await scheduler.resumeTask(task.id)
    expect(await stored(task.id)).toEqual(person)
    await scheduler.updateTask(task.id, { payload: { prompt: "Other" } }, { source: "agent" })
    expect(await stored(task.id)).toBeUndefined()
  })

  it("does not travel with an imported file", async () => {
    const task = await scheduler.createTask(input, proof)
    const file = { version: 1 as const, tasks: [{ ...task, id: "imported" }] }
    await expect(scheduler.importTasks(file)).resolves.toMatchObject({ imported: 1 })
    expect(await stored("imported")).toBeUndefined()
  })
})
