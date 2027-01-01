/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { captureDatabaseScope, getDb } from "@/lib/db/schema"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import {
  detachPluginRuntimeWork,
  releasePluginRuntimeWork,
} from "@/lib/plugin/lifecycle/runtime-state"
import { SchedulerDatabase, schedulerDb } from "./scheduler-db"
import { scheduledProcessOwner } from "./process-reaper"
import { resolveTaskWorkspace } from "./task-workspace-binding"
import { taskPrecondition } from "./lifecycle-plan"
import { taskActionTarget, taskOccurrenceTarget } from "./task-revision"
import { toUnified } from "./sources/app-task-mapper"
import {
  createTaskScheduler,
  registerEventFireGate,
  unregisterEventFireGate,
  registerTaskExpiryHandler,
  unregisterTaskExpiryHandler,
  registerTaskExecutor,
  unregisterTaskExecutor,
} from "./task-scheduler"
import type {
  ScheduledTask,
  SchedulerTimingDriver,
  TaskExecution,
  TaskExecutionDeliverySummary,
  TaskExecutorResult,
} from "@/types/scheduler"
import type { PendingStart } from "./pending-starts"
import { scheduledOccurrenceExecutionId } from "./occurrence"
import { followedRunHost } from "./followed-run"
import { emitRunCompleted, emitSchedulerEvent } from "./event-integration"
import { deliverTaskNotification, notifyTaskEvent } from "./notification-integration"
import { registerTaskPrewarmer, unregisterTaskPrewarmer } from "./prewarm"
import { dispatchScheduledTaskSettled } from "./task-completion-linkage"
import { __resetTopicsForTesting, publishTopic, readTopic } from "@/lib/runtime/topics"

// The real account database over this file's own fake IndexedDB. Mocking
// `@/lib/db/schema` with `requireActual` re-enters the mock factory through the
// schema's own import graph (account-sync capture → settings → schema) and
// reads `CogniaDB` before it is initialized, so the suite never loaded.
// Mutable so a case can lower the host cap; read when the cap refreshes.
const mockPolicy = { maxConcurrentExecutions: 5, maxTasksPerSource: 50 }
let mockPolicyRead: Promise<void> | undefined
const mockListJobs = jest.fn()
const mockKillJob = jest.fn()
const mockSpawnJob = jest.fn()
jest.mock("@/lib/jobs/background-jobs", () => ({
  listBackgroundJobs: (...args: unknown[]) => mockListJobs(...args),
  killBackgroundJob: (...args: unknown[]) => mockKillJob(...args),
  spawnScheduledBackgroundJob: (...args: unknown[]) => mockSpawnJob(...args),
}))
jest.mock("./write-authority", () => ({
  loadSchedulerPolicy: async () => {
    const policy = { ...mockPolicy }
    await mockPolicyRead
    return policy
  },
  taskQuotaFor: async (source?: string) =>
    source && source !== "user" ? { source, limit: mockPolicy.maxTasksPerSource } : undefined,
}))
jest.mock("./task-workspace-binding", () => ({
  resolveTaskWorkspace: jest.fn(async () => undefined),
  backfillSessionWorkspace: async () => null,
}))
jest.mock("./notification-integration", () => {
  const actual = jest.requireActual("./notification-integration")
  return {
    ...actual,
    notifyTaskEvent: jest.fn(async () => {}),
    deliverTaskNotification: jest.fn(async () => ({
      status: "delivered",
      eventType: "complete",
      updatedAt: Date.now(),
      channels: [
        {
          channel: "webhook",
          targetId: "saved-webhook",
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
jest.mock("./event-integration", () => ({
  ...jest.requireActual("./event-integration"),
  emitSchedulerEvent: jest.fn(async () => {}),
}))
jest.mock("./task-completion-linkage", () => ({
  dispatchScheduledTaskSettled: jest.fn(async () => {}),
}))
const mockNewCommits = jest.fn()
jest.mock("./new-commits", () => ({
  readNewCommits: (...args: unknown[]) => mockNewCommits(...args),
}))
const mockMatchingIssues = jest.fn()
jest.mock("@/lib/issues/matching-issues", () => ({
  hasOpenIssueInView: (...args: unknown[]) => mockMatchingIssues(...args),
}))
const mockScheduledTaskCreate = jest.fn()
let mockPreRunGate: (() => Promise<boolean>) | undefined
jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: () => ({
    hasAnyHook: (name: string) => name === "onScheduledTaskBeforeRun" && !!mockPreRunGate,
    dispatchScheduledTaskBeforeRun: () => mockPreRunGate!(),
    dispatchScheduledTaskCreate: mockScheduledTaskCreate,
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
async function deliverScheduledSlot(taskId: string, slot: Date): Promise<void> {
  const runtime = scheduler as unknown as {
    lifecycleVersion: number
    handleTaskDue(id: string, slotMs: number, version: number): Promise<void>
    executeTask(...args: unknown[]): Promise<unknown>
  }
  const executeSpy = jest.spyOn(runtime, "executeTask")
  try {
    await runtime.handleTaskDue(taskId, slot.getTime(), runtime.lifecycleVersion)
    await Promise.all(executeSpy.mock.results.map((r) => r.value))
  } finally {
    executeSpy.mockRestore()
  }
}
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
  mockPolicyRead = undefined
  mockPreRunGate = undefined
  scheduler.stop()
  unregisterTaskExecutor("test")
  unregisterEventFireGate("test")
  unregisterTaskExpiryHandler("test")
  unregisterTaskPrewarmer("test")
  await schedulerDb.clearAll()
  jest.useRealTimers()
})
afterAll(async () => {
  await getDb().delete()
})

it.each(["local", "peer"])(
  "T007 cancels stale instructions edited by %s while approval is pending",
  async (who) => {
    const task = draft({
      payload: { prompt: "old" },
      nextRunAt: new Date(Date.now() + 60000),
      notification: { onStart: true, onComplete: false, onError: false },
    })
    await schedulerDb.createTask(task)
    const run = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", run)
    let release: ((allowed: boolean) => void) | undefined
    mockPreRunGate = () =>
      new Promise((resolve) => {
        release = resolve
      })
    jest.mocked(notifyTaskEvent).mockClear()
    const pending = scheduler.runTaskNow(task.id)
    await until(() => !!release, "host approval")
    const edits = { payload: { prompt: "new" } }
    if (who === "local") await scheduler.updateTask(task.id, edits, { source: "user" })
    else await schedulerDb.mutateTask(task.id, () => edits)
    release!(true)
    expect((await pending)?.status).toBe("cancelled")
    expect(run).not.toHaveBeenCalled()
    expect(notifyTaskEvent).not.toHaveBeenCalled()
  }
)

it("reports natural expiry only for the matching suspended revision", async () => {
  const saved = draft({
    status: "paused",
    definitionRevision: "paused",
    trigger: { type: "once", runAt: new Date(0) },
    nextRunAt: undefined,
  })
  await schedulerDb.createTask(saved)
  const onExpired = jest.fn()
  expect(
    await scheduler.resumeTask(saved.id, { expectedDefinitionRevision: "old", onExpired })
  ).toBe(false)
  expect(onExpired).not.toHaveBeenCalled()
  expect(
    await scheduler.resumeTask(saved.id, { expectedDefinitionRevision: "paused", onExpired })
  ).toBe(false)
  const current = await schedulerDb.getTask(saved.id)
  expect(current?.status).toBe("expired")
  expect(onExpired).toHaveBeenCalledWith({
    expectedDefinitionRevision: current!.definitionRevision,
    expectedUpdatedAt: current!.updatedAt.toISOString(),
  })
})

it("conditions a plugin resume on the exact pause, independently of execution counters", async () => {
  const task = draft({ nextRunAt: new Date(Date.now() + 60_000) })
  await schedulerDb.createTask(task)
  const pause = async () => {
    const current = await schedulerDb.getTask(task.id)
    const onPaused = jest.fn()
    await expect(
      scheduler.pauseTask(task.id, {
        expectedUpdatedAt: current!.updatedAt.toISOString(),
        onPaused,
      })
    ).resolves.toBe(true)
    const paused = await schedulerDb.getTask(task.id)
    expect(onPaused).toHaveBeenCalledWith(paused!.definitionRevision, taskPrecondition(paused!))
    return { expectedDefinitionRevision: paused!.definitionRevision! }
  }
  const first = await pause()
  const second = await pause()
  expect(first).not.toEqual(second)
  await expect(scheduler.updateTask(task.id, { name: "stale" }, first)).resolves.toBeNull()
  const onResumed = jest.fn()
  await expect(scheduler.resumeTask(task.id, { ...first, onResumed })).resolves.toBe(false)
  expect(onResumed).not.toHaveBeenCalled()
  await schedulerDb.mutateTask(task.id, () => ({ runCount: 1 }))
  await expect(scheduler.resumeTask(task.id, { ...second, onResumed })).resolves.toBe(true)
  const resumed = (await schedulerDb.getTask(task.id))!
  expect(onResumed).toHaveBeenCalledWith({
    expectedUpdatedAt: resumed.updatedAt.toISOString(),
    expectedDefinitionRevision: resumed.definitionRevision,
  })
  expect(await schedulerDb.getTask(task.id)).toMatchObject({
    status: "active",
    name: task.name,
    runCount: 1,
  })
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
    const read = jest
      .spyOn(SchedulerDatabase.prototype, "getTask")
      .mockImplementationOnce(async (id) => {
        const captured = await original(id)
        entered()
        await blocked
        return captured
      })
    scheduler.setSystemSchedulerPort({
      getSchedulerCapabilities: async () => ({ available: true, backend: "launchd" }),
      createSystemTask: jest.fn(),
      deleteSystemTask: async () => true,
      enableSystemTask: async () => true,
      disableSystemTask: async () => true,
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
    .spyOn(SchedulerDatabase.prototype, "setTaskPromotion")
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
    .spyOn(SchedulerDatabase.prototype, "setTaskPromotion")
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
  let generation = 0
  return {
    armTask: jest.fn(async () => ++generation),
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

it.each(["resolve", "reject"] as const)(
  "T084 stale driver initialization cannot tear down a restarted scheduler (%s)",
  async (result) => {
    const { RustDaemonTimingDriver } = await import("./timing/rust-daemon-driver")
    const bridge = jest.requireMock("./daemon-bridge")
    const oldStop = jest.fn(),
      newStop = jest.fn(),
      pending = latch()
    bridge.listenTaskDue
      .mockImplementationOnce(async () => {
        await pending.promise
        if (result === "reject") throw new Error("listener failed on old scheduler")
        return oldStop
      })
      .mockResolvedValueOnce(newStop)
    scheduler.stop()
    scheduler = createTaskScheduler(new RustDaemonTimingDriver())
    const stale = scheduler.initialize()
    scheduler.stop()
    await scheduler.initialize()
    pending.release()
    await stale
    expect(scheduler.getStatus().initialized).toBe(true)
    expect(newStop).not.toHaveBeenCalled()
    expect(oldStop).toHaveBeenCalledTimes(result === "resolve" ? 1 : 0)
    scheduler.stop()
    expect(newStop).toHaveBeenCalledTimes(1)
  }
)
it("T083 an old registration cannot start the current task at the same instant", async () => {
  const { RustDaemonTimingDriver } = await import("./timing/rust-daemon-driver")
  scheduler.stop()
  jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: fixtureNow })
  const slot = new Date(fixtureNow.getTime() + 60_000)
  const task = draft({ id: "rearmed", trigger: { type: "once", runAt: slot }, nextRunAt: slot })
  await schedulerDb.createTask(task)
  const executor = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", executor)
  const bridge = jest.requireMock("./daemon-bridge")
  bridge.armTask.mockResolvedValueOnce(81)
  scheduler = createTaskScheduler(new RustDaemonTimingDriver())
  await scheduler.initialize()
  expect(bridge.armTask).toHaveBeenCalledWith(task.id, slot.getTime())
  const runtime = scheduler as unknown as {
    handleTaskDue(...args: unknown[]): Promise<void>
    executeTask(...args: unknown[]): Promise<unknown>
  }
  const handle = jest.spyOn(runtime, "handleTaskDue")
  const execute = jest.spyOn(runtime, "executeTask")
  jest.setSystemTime(slot)
  const fire = async (generation: number) => {
    bridge.__emitDue({
      taskId: task.id,
      generation,
      scheduledForMs: slot.getTime(),
      firedAtMs: slot.getTime(),
    })
    await Promise.all(handle.mock.results.map((r) => r.value))
    await Promise.all(execute.mock.results.map((r) => r.value))
  }
  await fire(80)
  expect(executor).not.toHaveBeenCalled()
  expect(await schedulerDb.getTaskExecutions(task.id)).toHaveLength(0)
  await fire(81)
  expect(executor).toHaveBeenCalledTimes(1)
  expect(await schedulerDb.getTaskExecutions(task.id)).toMatchObject([
    { status: "completed", scheduledFor: slot },
  ])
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
  bridge.__emitDue({
    taskId: task.id,
    scheduledForMs: oldSlot.getTime(),
    firedAtMs: Date.now(),
    generation: 1,
  })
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
    jest
      .spyOn(SchedulerDatabase.prototype, "deleteTask")
      .mockRejectedValueOnce(new Error("disk full"))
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
  jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: task.nextRunAt! })
  await runtime.handleTaskDue(task.id, task.nextRunAt!.getTime(), runtime.lifecycleVersion)
  await Promise.all(execute.mock.results.map((result) => result.value))
  expect(executor).toHaveBeenCalledTimes(1)
  expect(await schedulerDb.getTask(task.id)).toMatchObject({ runCount: 1, successCount: 1 })
  expect(scheduler.getStatus().scheduledCount).toBe(0)
})

it("preserves healthy native alarms and retries only the failed task", async () => {
  const { RustDaemonTimingDriver } = await import("./timing/rust-daemon-driver")
  scheduler.stop()
  for (const id of ["first", "second", "third"]) {
    const slot = new Date(Date.now() + 60000)
    await schedulerDb.createTask(
      draft({ id, trigger: { type: "once", runAt: slot }, nextRunAt: slot })
    )
  }
  const bridge = jest.requireMock("./daemon-bridge")
  bridge.armTask.mockImplementation(async (id: string) => {
    if (id === "second") throw new Error("second arm failed")
    return 17
  })
  scheduler = createTaskScheduler(new RustDaemonTimingDriver())
  await scheduler.initialize()
  expect(scheduler.getStatus()).toMatchObject({
    initialized: true,
    scheduledCount: 2,
    failedTaskIds: ["second"],
  })
  bridge.armTask.mockClear().mockResolvedValue(18)
  await sweep()
  expect(bridge.armTask.mock.calls.map(([id]: [string]) => id)).toEqual([
    "second",
    "prewarm:second",
  ])
  expect(scheduler.getStatus()).toMatchObject({
    initialized: true,
    scheduledCount: 3,
    failedTaskIds: [],
  })
})

it("keeps the main native alarm usable when its optional prewarm arm fails", async () => {
  const { RustDaemonTimingDriver } = await import("./timing/rust-daemon-driver")
  scheduler.stop()
  scheduler = createTaskScheduler(new RustDaemonTimingDriver())
  await scheduler.initialize()
  registerTaskExecutor("test", async () => ({ success: true }))
  registerTaskPrewarmer("test", async () => {})
  const bridge = jest.requireMock("./daemon-bridge")
  bridge.armTask.mockResolvedValueOnce(19).mockRejectedValueOnce(new Error("prewarm arm failed"))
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
      expect(await rawPendingStarts(task.id)).toBeUndefined()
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
    const original = SchedulerDatabase.prototype.advanceTaskSchedule
    const write = jest
      .spyOn(SchedulerDatabase.prototype, "advanceTaskSchedule")
      .mockImplementationOnce(async function (this: SchedulerDatabase, ...args) {
        entered()
        await blocked
        return original.apply(this, args)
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
      expect(await schedulerDb.getTaskExecutions(task.id)).toHaveLength(0)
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
// Hold reads after their snapshot and mutations before entering the transaction.
// Runs use their own pinned facade, so the spy belongs on the prototype.
function holdCall(
  method:
    | "getTask"
    | "getTasksByStatus"
    | "getOverdueActiveTasks"
    | "getTaskRevisions"
    | "getExecution"
    | "mutateTask"
    | "createExclusiveExecution"
    | "markExecutionDispatched"
    | "hasDispatchedExecution"
    | "listTasksWithPendingStarts",
  frame: string,
  beforeRead?: () => Promise<void>
) {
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
    if (
      method !== "mutateTask" &&
      method !== "createExclusiveExecution" &&
      method !== "markExecutionDispatched"
    ) {
      if (beforeRead) await beforeRead()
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
  const claim = (scheduledFor: Date, nextRunAt: Date) => {
    const triggerSource = "schedule"
    return schedulerDb.claimTaskSlot(task.id, scheduledFor, nextRunAt, {
      executionId: scheduledOccurrenceExecutionId({
        taskId: task.id,
        triggerSource,
        scheduledFor,
      })!,
      triggerSource,
    })
  }
  const firstClaim = await claim(slot, next)
  expect(firstClaim?.runCount).toBe(1)
  const stats = holdCall("mutateTask", "updateTaskStats")
  const first = core().executeTask(firstClaim!, 0, {
    triggerSource: "schedule",
    scheduledFor: slot,
    scheduledSlotClaimed: true,
  })
  await stats.entered
  try {
    const secondClaim = await claim(next, new Date(next.getTime() + 1_000))
    expect(secondClaim).toMatchObject({ runCount: 2, nextRunAt: undefined })
    const second = await core().executeTask(secondClaim!, 0, {
      triggerSource: "schedule",
      scheduledFor: next,
      scheduledSlotClaimed: true,
    })
    expect(second.status).toBe("completed")
    expect(await schedulerDb.getTask(task.id)).toMatchObject({
      status: "active",
      runCount: 2,
      successCount: 1,
      nextRunAt: undefined,
    })
    expect(await schedulerDb.claimTaskSlot(task.id, new Date(next.getTime() + 1000))).toBeNull()
    expect(await schedulerDb.listLiveTaskExecutionIds(task.id)).toHaveLength(1)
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

it.each(["local", "peer"] as const)(
  "T129 a parked %s run survives a replacement with no available slot",
  async (host) => {
    mockPolicy.maxConcurrentExecutions = 1
    await withSchedulingPair(async (peer) => {
      const task = await scheduler.createTask(
        liveDraft({ id: "parked", config: { ...draft().config, overlapPolicy: "cancel-previous" } })
      )
      const busy = await scheduler.createTask(liveDraft({ id: "busy" }))
      const held = latch(),
        full = latch(),
        finish = latch()
      let parked: AbortSignal | undefined
      registerTaskExecutor("test", async (row, _run, signal) => {
        if (row.id === busy.id) {
          full.release()
          await finish.promise
        } else {
          parked = signal
          const resume = followedRunHost(signal).park()
          const stop = latch()
          signal.addEventListener("abort", stop.release, { once: true })
          held.release()
          try {
            await Promise.race([finish.promise, stop.promise])
          } finally {
            resume()
          }
        }
        return { success: true }
      })
      const first = (host === "local" ? scheduler : peer).runTaskNow(task.id, {
        requestId: "parked",
      })
      let second: typeof first | undefined
      try {
        await held.promise
        await until(
          async () => !!(await getDb().scheduledTaskRuns.get("manual-parked"))?.parked,
          "park acknowledged"
        )
        second = scheduler.runTaskNow(busy.id)
        await full.promise
        const replacement = await scheduler.runTaskNow(task.id, { requestId: "replacement" })
        expect(parked?.aborted).toBe(false)
        expect(replacement).toMatchObject({
          status: "skipped",
          terminalReason: "concurrency-blocked",
        })
      } finally {
        finish.release()
        await Promise.all([first, second])
      }
      expect((await first)?.status).toBe("completed")
    })
  }
)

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
  const deadline = performance.now() + 3_000
  while (!(await check())) {
    if (performance.now() >= deadline) throw new Error(`Did not settle: ${what}`)
    await settle(5)
  }
}
function recoveryStart(kind: "slot" | "retry" | "queued", id: string): PendingStart {
  const timestamp = Date.now()
  const due = new Date(timestamp - 500)
  return kind === "slot"
    ? {
        kind,
        executionId: id,
        triggerSource: "schedule" as const,
        scheduledFor: due,
        claimedAt: due,
      }
    : kind === "retry"
      ? { kind, executionId: id, attempt: 1, failedExecutionId: "origin", availableAt: due }
      : {
          kind,
          executionId: id,
          triggerSource: "run-now" as const,
          queuedAt: due,
          expiresAt: new Date(timestamp + 60000),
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

describe("T083 alarm handoff", () => {
  async function armedTask(kind: "once" | "interval" = "once") {
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: fixtureNow })
    const slot = new Date(Date.now() + 60_000)
    const task = liveDraft({
      trigger:
        kind === "once"
          ? { type: "once", runAt: slot }
          : { type: "interval", intervalMs: 3_600_000 },
      config: { ...draft().config, missedRunPolicy: "latest" },
      nextRunAt: slot,
    })
    await schedulerDb.createTask(task)
    const clock = controlledTiming()
    const arm = jest.spyOn(clock.driver, "arm")
    const started: ScheduledTask[] = []
    registerTaskExecutor("test", async (row) => {
      started.push(row)
      return { success: true }
    })
    await restartScheduler(clock.driver)
    expect(arm).toHaveBeenCalledWith(task.id, +slot)
    arm.mockClear()
    return { task, slot, arm, started }
  }

  it.each(["edit", "pause", "delete"] as const)(
    "a scan cannot undo a later %s of an alarm",
    async (action) => {
      const { task, slot, arm } = await armedTask()
      const read = holdCall("getTasksByStatus", "armActiveTasks")
      const scanning = scheduler.reconcileTimingAuthority()
      const earlier = new Date(+slot - 30_000)
      try {
        await read.entered
        if (action === "edit") {
          expect(await scheduler.rescheduleNextOccurrence(task.id, earlier)).toMatchObject({
            nextRunAt: earlier,
          })
        } else if (action === "pause") expect(await scheduler.pauseTask(task.id)).toBe(true)
        else expect(await scheduler.deleteTask(task.id)).toBe(true)
      } finally {
        read.release()
        await scanning
      }
      expect(arm.mock.calls).toEqual(action === "edit" ? [[task.id, +earlier]] : [])
    }
  )

  it.each(["payload edit", "clock rollback"] as const)(
    "re-arms a one-shot after a %s during its due read",
    async (action) => {
      const { task, slot, arm, started } = await armedTask()
      jest.setSystemTime(slot)
      const read = holdCall("getTask", "answerDueSlot")
      const handoff = deliverScheduledSlot(task.id, slot)
      try {
        await read.entered
        if (action === "payload edit") {
          await scheduler.updateTask(task.id, { payload: { message: "latest" } })
        } else jest.setSystemTime(fixtureNow)
      } finally {
        read.release()
        await handoff
      }
      expect(started).toHaveLength(0)
      expect(arm.mock.calls).toEqual([[task.id, +slot]])
      jest.setSystemTime(slot)
      await deliverScheduledSlot(task.id, slot)
      expect(started.map((row) => row.payload)).toEqual([
        action === "payload edit" ? { message: "latest" } : {},
      ])
    }
  )

  it("never restores an overdue scan over a newer alarm", async () => {
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: fixtureNow })
    const due = new Date(+fixtureNow + 5_000)
    const task = liveDraft({ trigger: { type: "interval", intervalMs: 3_600_000 }, nextRunAt: due })
    await schedulerDb.createTask(task)
    const clock = controlledTiming()
    const arm = jest.spyOn(clock.driver, "arm")
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", executor)
    await restartScheduler(clock.driver)
    jest.setSystemTime(+due + 1000)
    arm.mockClear()
    const read = holdCall("getOverdueActiveTasks", "checkMissedTasks")
    const inspecting = sweep()
    const next = new Date(Date.now() + 300_000)
    try {
      await read.entered
      expect(
        await scheduler.updateTask(task.id, { trigger: { type: "once", runAt: next } })
      ).toMatchObject({ nextRunAt: next })
    } finally {
      read.release()
      await inspecting
    }
    expect(arm.mock.calls).toEqual([[task.id, +next]])
    jest.setSystemTime(next)
    await deliverScheduledSlot(task.id, next)
    expect(executor).toHaveBeenCalledTimes(1)
  })

  it.each(["same sweep", "re-arm failed"] as const)(
    "keeps the one-shot available after an alarm failure (%s)",
    async (when) => {
      const { task, slot, arm, started } = await armedTask()
      jest.setSystemTime(slot)
      const read =
        when === "same sweep" ? holdCall("getOverdueActiveTasks", "checkMissedTasks") : undefined
      const inspecting = read && sweep()
      try {
        await read?.entered
        jest
          .spyOn(SchedulerDatabase.prototype, "getTask")
          .mockRejectedValueOnce(new Error("temporary failure"))
        await expect(deliverScheduledSlot(task.id, slot)).rejects.toThrow("temporary failure")
      } finally {
        read?.release()
        await inspecting
      }
      if (!read) {
        arm.mockImplementationOnce(async () => {
          throw new Error("timer unavailable")
        })
        jest.setSystemTime(+slot + 55_000)
        await sweep()
      }
      expect(await schedulerDb.getTask(task.id)).toMatchObject({
        status: "active",
        runCount: 0,
        nextRunAt: slot,
      })
      expect(scheduler.getStatus().failedTaskIds).toContain(task.id)
      jest.setSystemTime(+slot + 110_000)
      await sweep()
      expect(arm).toHaveBeenCalledWith(task.id, +slot)
      expect(scheduler.getStatus().failedTaskIds).toEqual([])
      await deliverScheduledSlot(task.id, slot)
      expect(started).toHaveLength(1)
    }
  )

  it.each([true, false])(
    "expires after the original delivery grace (rearmed=%s)",
    async (rearmed) => {
      const { task, slot, arm, started } = await armedTask()
      jest.setSystemTime(slot)
      jest
        .spyOn(SchedulerDatabase.prototype, "getTask")
        .mockRejectedValueOnce(new Error("read blocked"))
      await expect(deliverScheduledSlot(task.id, slot)).rejects.toThrow("read blocked")
      if (rearmed) {
        jest.setSystemTime(+slot + 110_000)
        await sweep()
        expect(arm).toHaveBeenCalledWith(task.id, +slot)
        arm.mockClear()
      }
      jest.setSystemTime(+slot + 120_001)
      await sweep()
      expect(arm).not.toHaveBeenCalled()
      expect(await schedulerDb.getTask(task.id)).toMatchObject({
        status: "expired",
        runCount: 0,
        lastTerminalReason: "once-expired",
      })
      expect(started).toHaveLength(0)
    }
  )

  it.each(["once", "interval"] as const)(
    "a clock rollback while claiming %s leaves the actual slot due later",
    async (kind) => {
      const { task, slot, arm, started } = await armedTask(kind)
      jest.setSystemTime(kind === "once" ? slot : +slot + 120_001)
      const db = SchedulerDatabase.prototype
      const claim = db.claimTaskSlot
      jest.spyOn(db, "claimTaskSlot").mockImplementationOnce(async function (
        this: SchedulerDatabase,
        ...args
      ) {
        jest.setSystemTime(fixtureNow)
        return claim.apply(this, args)
      })
      await deliverScheduledSlot(task.id, slot)
      expect(started).toHaveLength(0)
      expect(await rawPendingStarts(task.id)).toBeUndefined()
      expect(await schedulerDb.getTask(task.id)).toMatchObject({
        status: "active",
        runCount: 0,
        nextRunAt: slot,
      })
      expect(arm.mock.calls).toEqual([[task.id, +slot]])
      jest.setSystemTime(slot)
      await deliverScheduledSlot(task.id, slot)
      expect(started).toHaveLength(1)
    }
  )

  it("returns a failed native rollback restoration to the scheduler", async () => {
    const { RustDaemonTimingDriver } = await import("./timing/rust-daemon-driver")
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: fixtureNow })
    const slot = new Date(Date.now() + 60_000)
    const task = liveDraft({ trigger: { type: "once", runAt: slot }, nextRunAt: slot })
    await schedulerDb.createTask(task)
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", executor)
    const bridge = jest.requireMock("./daemon-bridge")
    bridge.armTask.mockClear().mockResolvedValueOnce(61)
    await restartScheduler(new RustDaemonTimingDriver())
    bridge.armTask.mockRejectedValueOnce(new Error("clock stopped")).mockResolvedValueOnce(63)
    const emit = (generation: number) =>
      bridge.__emitDue({
        taskId: task.id,
        generation,
        scheduledForMs: +slot,
        firedAtMs: +slot,
      })
    emit(61)
    await until(() => bridge.armTask.mock.calls.length >= 3, "rollback restoration")
    expect(executor).not.toHaveBeenCalled()
    jest.setSystemTime(slot)
    emit(63)
    await until(
      async () => (await schedulerDb.getTask(task.id))?.successCount === 1,
      "restored delivery"
    )
    expect(executor).toHaveBeenCalledTimes(1)
  })

  it("recovers an unclaimed one-shot after a transient read failure", async () => {
    const { task, slot, arm, started } = await armedTask()
    jest.setSystemTime(slot)
    jest
      .spyOn(SchedulerDatabase.prototype, "getTask")
      .mockRejectedValueOnce(new Error("read unavailable"))
    await expect(deliverScheduledSlot(task.id, slot)).rejects.toThrow("read unavailable")
    jest.setSystemTime(+slot + 60_000)
    await sweep()
    expect(arm.mock.calls).toEqual([[task.id, +slot]])
    await deliverScheduledSlot(task.id, slot)
    expect(started).toHaveLength(1)
    expect(await schedulerDb.getTaskExecutions(task.id)).toMatchObject([
      { scheduledFor: slot, status: "completed" },
    ])
  })
})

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
  jest
    .spyOn(SchedulerDatabase.prototype, "claimTaskSlot")
    .mockImplementationOnce(async (...args) => {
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

it.each(["queue-one", "queue-all"] as const)(
  "T011 failed persistence leaves the preceding %s admission intact",
  async (overlapPolicy) => {
    const task = liveDraft({ config: { ...draft().config, overlapPolicy, maxQueueSize: 1 } })
    await schedulerDb.createTask(task)
    const entered = latch(),
      hold = latch()
    const calls: string[] = []
    registerTaskExecutor("test", async (_task, run) => {
      calls.push(run.id)
      if (calls.length === 1) {
        entered.release()
        await hold.promise
      }
      return { success: true }
    })
    const initial = scheduler.runTaskNow(task.id)
    try {
      await entered.promise
      const existing = overlapPolicy === "queue-one" ? await scheduler.runTaskNow(task.id) : null
      const write = jest
        .spyOn(SchedulerDatabase.prototype, "recordBufferedStart")
        .mockRejectedValueOnce(new Error("storage full"))
      try {
        await expect(scheduler.runTaskNow(task.id)).rejects.toThrow("storage full")
      } finally {
        write.mockRestore()
      }
      const retained = existing ?? (await scheduler.runTaskNow(task.id))
      expect(retained?.status).toBe("pending")
      expect((await schedulerDb.getExecution(retained!.id))?.status).toBe("pending")
      hold.release()
      await initial
      await until(
        async () => (await schedulerDb.getExecution(retained!.id))?.status === "completed",
        "retained queued start finishes"
      )
      expect(calls).toEqual([(await initial)!.id, retained!.id])
    } finally {
      hold.release()
      await initial
    }
  }
)
it.each(["queue-one", "queue-all"] as const)(
  "T011 enforces %s across schedulers sharing a task",
  async (overlapPolicy) => {
    const peer = createTaskScheduler(timing())
    await peer.initialize()
    const task = liveDraft({ config: { ...draft().config, overlapPolicy, maxQueueSize: 1 } })
    await schedulerDb.createTask(task)
    const entered = latch(),
      hold = latch(),
      calls: string[] = []
    registerTaskExecutor("test", async (_task, run) => {
      calls.push(run.id)
      if (calls.length === 1) {
        entered.release()
        await hold.promise
      }
      return { success: true }
    })
    const initial = scheduler.runTaskNow(task.id)
    try {
      await entered.promise
      const first = await scheduler.runTaskNow(task.id)
      const other = await peer.runTaskNow(task.id)
      const [kept, skipped] = overlapPolicy === "queue-one" ? [other!, first!] : [first!, other!]
      expect(await schedulerDb.getExecution(skipped.id)).toMatchObject({
        status: "skipped",
        terminalReason: "overlap-skipped",
      })
      expect((await schedulerDb.getExecution(kept.id))?.status).toBe("pending")
      hold.release()
      await initial
      await until(
        async () => (await schedulerDb.getExecution(kept.id))?.status === "completed",
        "one retained queued start finishes"
      )
      expect(calls).toEqual([(await initial)!.id, kept.id])
    } finally {
      hold.release()
      await initial
      peer.stop()
    }
  }
)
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

  await deliverScheduledSlot(task.id, slot)
  let onDueCallback: ((alarmId: string, firedAtMs: number) => void) | undefined

  const before = await schedulerDb.getTaskExecutions(task.id)
  expect(before).toHaveLength(2)
  const original = before.find((run) => run.retryAttempt === 0)!
  expect(before.find((run) => run.retryAttempt === 1)).toMatchObject({
    status: "pending",
    triggerSource: "retry",
    originExecutionId: original.id,
  })
  expect(original).toMatchObject({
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
    originExecutionId: original.id,
    scheduledFor: slot,
  })
})

describe("boot replay gate (ADR-0260 §4)", () => {
  const HELD = { allowed: false, reason: "safeBoot" as const }
  afterEach(() => __resetTopicsForTesting())

  it.each(["replay", "pause", "replace"] as const)(
    "T078 rechecks the promoted wake when boot releases it (%s)",
    async (action) => {
      const executor = jest.fn(async () => ({ success: true }))
      registerTaskExecutor("test", executor)
      const task = liveDraft({
        promotion: { systemTaskId: "pending", token: "wake", promotedAt: new Date() },
        trigger: { type: "interval", intervalMs: 3_600_000 },
        nextRunAt: new Date(Date.now() - 305000),
        config: { ...draft().config, missedRunPolicy: "latest" },
      })
      await schedulerDb.createTask(task)
      publishTopic("recovery.boot", HELD)
      await scheduler.runPromotedTask(task.id, "wake")
      await scheduler.runPromotedTask(task.id, "wake")
      expect(readTopic("recovery.bootReplayHolds")?.["scheduler-catch-up"]).toBe(1)
      expect(executor).not.toHaveBeenCalled()
      if (action === "pause") await schedulerDb.mutateTask(task.id, () => ({ status: "paused" }))
      if (action === "replace")
        await schedulerDb.mutateTask(task.id, () => ({
          promotion: { ...task.promotion!, token: "replacement" },
        }))
      publishTopic("recovery.boot", { allowed: true })
      if (action === "replay")
        await until(() => executor.mock.calls.length === 1, "a promoted wake after boot")
      await sweep()
      await settle(30)
      expect(readTopic("recovery.bootReplayHolds")).toEqual({})
      expect(executor).toHaveBeenCalledTimes(action === "replay" ? 1 : 0)
    }
  )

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

async function unlockAccount(accountId: string): Promise<string> {
  const { activateAccountDatabase, activeDatabaseName } = await import("@/lib/db/schema")
  const { AccountContentCipher, activateAccountContentCipher } =
    await import("@/lib/accounts/content-cipher")
  activateAccountDatabase(accountId)
  const dbName = activeDatabaseName()
  activateAccountContentCipher(await AccountContentCipher.createForTesting(accountId, dbName))
  return dbName
}

describe("T005 issue wakeup gate ownership", () => {
  const activity = {
    issueId: "original-issue",
    subjectId: "original-issue",
    kind: "commented",
    ts: 1234,
    actor: { kind: "human" },
    chain: [],
    summary: "input belonging to A",
  }
  const createRule = () =>
    liveDraft({
      id: "held-rule",
      type: "issue-wakeup",
      definitionRevision: "original-definition",
      payload: {
        issueId: activity.issueId,
        instruction: "respond",
        match: { kinds: ["commented"] },
      },
      nextRunAt: undefined,
      trigger: { type: "event", eventType: "issue:activity" },
    })
  const fire = () => scheduler.fireEventTasks("issue:activity", undefined, activity)
  afterEach(() => {
    unregisterTaskExecutor("issue-wakeup")
    unregisterEventFireGate("issue-wakeup")
  })
  it.each(["receive", "consume"] as const)(
    "keeps the latest held inputs when an edit races %s",
    async (action) => {
      const { updateIssueWakeupInputs } = await import("@/lib/issues/wakeups/service")
      const task = createRule()
      const evidence = {
        kind: "commented" as const,
        subjectId: activity.issueId,
        ts: 1,
        summary: "new input",
        chain: [],
        actor: { kind: "human" as const },
      }
      const payload = { ...task.payload, ...(action === "consume" && { deferred: [evidence] }) }
      await schedulerDb.createTask({ ...task, payload })
      const hold = holdCall("mutateTask", "editTaskTiming")
      const edit = scheduler.updateTask(task.id, { payload: { instruction: "updated" } })
      try {
        await hold.entered
        await updateIssueWakeupInputs(task.id, () => (action === "receive" ? [evidence] : []))
        hold.release()
        expect(await edit).toMatchObject({ payload: { instruction: "updated" } })
        const latest = (await schedulerDb.getTask(task.id))!
        expect(latest.payload?.deferred).toEqual(action === "receive" ? [evidence] : undefined)
      } finally {
        hold.release()
        await edit
      }
    }
  )

  it("commits a wakeup pause and its terminal reason in the same revision", async () => {
    const task = createRule()
    await schedulerDb.createTask(task)
    const pauseTerminal = { lastTerminalReason: "wakeup-rate", lastTerminalAt: new Date() }
    const expected = taskActionTarget(task)
    const observed: ScheduledTask[] = []
    const mutate = SchedulerDatabase.prototype.mutateTask
    const spy = jest
      .spyOn(SchedulerDatabase.prototype, "mutateTask")
      .mockImplementation(async function (
        this: SchedulerDatabase,
        ...args: Parameters<typeof mutate>
      ) {
        const updated = await mutate.apply(this, args)
        if (updated?.id === task.id) observed.push(updated)
        return updated
      })
    try {
      expect(await scheduler.pauseTask(task.id, { ...expected, pauseTerminal })).toBe(true)
      expect(observed).toMatchObject([{ status: "paused", ...pauseTerminal }])
      expect(
        await scheduler.pauseTask(task.id, {
          ...expected,
          pauseTerminal: { ...pauseTerminal, lastTerminalReason: "stale" },
        })
      ).toBe(false)
      expect(await schedulerDb.getTask(task.id)).toMatchObject({
        status: "paused",
        ...pauseTerminal,
      })
    } finally {
      spy.mockRestore()
    }
  })

  it("delivers an accepted input without treating the held evidence as a rule edit", async () => {
    const { createIssueWakeupFireGate } = await import("@/lib/issues/wakeups/gate")
    const task = createRule()
    await schedulerDb.createTask(task)
    const execute = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("issue-wakeup", execute)
    registerEventFireGate("issue-wakeup", createIssueWakeupFireGate())
    const count = await fire()
    await settle(80)
    expect(await schedulerDb.getTask(task.id)).toMatchObject({
      definitionRevision: task.definitionRevision,
      payload: { deferred: [expect.objectContaining({ summary: activity.summary })] },
    })
    expect(count).toBe(1)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(await schedulerDb.getTaskExecutions(task.id)).toMatchObject([{ status: "completed" }])
  })

  it.each(["stop", "switch", "replace"] as const)(
    "rejects a waiting rule input after %s, including a matching replacement ID",
    async (change) => {
      const { createIssueWakeupFireGate } = await import("@/lib/issues/wakeups/gate")
      const { withWakeupLock, updateIssueWakeupInputs } =
        await import("@/lib/issues/wakeups/service")
      const { clearAccountDatabaseSelection } = await import("@/lib/db/schema")
      const { lockAccountContentCipher } = await import("@/lib/accounts/content-cipher")
      const { default: Dexie } = await import("dexie")
      const task = createRule()
      await schedulerDb.createTask(task)
      const entered = latch()
      const hold = latch()
      const lock = withWakeupLock(task.id, () => hold.promise)
      const execute = jest.fn(async () => ({ success: true }))
      registerTaskExecutor("issue-wakeup", execute)
      registerEventFireGate(
        "issue-wakeup",
        createIssueWakeupFireGate({
          hold: (...args) => {
            const write = updateIssueWakeupInputs(...args)
            entered.release()
            return write
          },
        })
      )
      let other: string | undefined
      const pending = fire()
      try {
        await entered.promise
        if (change === "switch") {
          other = await unlockAccount("wakeup-held-other")
          await schedulerDb.createTask(task)
        } else if (change === "stop") {
          scheduler.stop()
        } else {
          await schedulerDb.mutateTask(task.id, () => ({
            payload: { ...task.payload, instruction: "replacement" },
          }))
        }
        hold.release()
        expect(await pending).toBe(0)
        expect((await schedulerDb.getTask(task.id))?.payload).toEqual(
          change === "replace" ? { ...task.payload, instruction: "replacement" } : task.payload
        )
        expect(execute).not.toHaveBeenCalled()
        expect(await schedulerDb.getTaskExecutions(task.id)).toEqual([])
      } finally {
        hold.release()
        await Promise.all([lock, pending])
        if (other) {
          clearAccountDatabaseSelection()
          lockAccountContentCipher()
          await Dexie.delete(other)
        }
      }
    }
  )
})

describe("backfill account, epoch and lifecycle isolation (F01)", () => {
  function backfillableTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
    const createdAt = new Date(Date.now() - 3 * 60 * 60_000)
    return liveDraft({
      id: "bf-scoped",
      name: "Scoped Backfill Task",
      intervalAnchorMs: createdAt.getTime(),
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

  it("T047 reserves a live cursor for the automatic start before offering missing backfill", async () => {
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: fixtureNow })
    const slot = new Date(Date.now() + 60_000)
    const task = backfillableTask({
      createdAt: fixtureNow,
      intervalAnchorMs: +fixtureNow,
      trigger: { type: "interval", intervalMs: 60_000, jitterMs: 10_000 },
      nextRunAt: slot,
    })
    const starts: string[] = []
    registerTaskExecutor("test", async (_, run) => {
      starts.push(run.triggerSource!)
      return { success: true }
    })
    const driver = timing()
    const arm = jest.spyOn(driver, "arm")
    await schedulerDb.createTask(task)
    await restartScheduler(driver)
    const fireAt = arm.mock.calls.find(([id]) => id === task.id)![1]
    const range = { start: slot, end: slot }
    jest.setSystemTime(slot)
    const before = await scheduler.backfillTask(task.id, range)
    jest.setSystemTime(fireAt)
    await deliverScheduledSlot(task.id, new Date(fireAt))
    expect(starts).toEqual(["schedule"])
    expect(before).toEqual([])
    expect(await scheduler.backfillTask(task.id, range)).toEqual([])
    await scheduler.backfillTask(task.id, { ...range, reprocess: "all" })
    expect(starts).toEqual(["schedule", "backfill"])
  })

  it("previews slot outcomes and reprocesses only the requested group", async () => {
    const task = backfillableTask()
    await schedulerDb.createTask(task)
    const range = twoSlotRange(task)
    const executor = jest
      .fn(async () => ({ success: true }))
      .mockResolvedValueOnce({ success: false })
    registerTaskExecutor("test", executor)
    const first = await scheduler.backfillTask(task.id, range)
    expect(first).toHaveLength(2)
    expect(await scheduler.backfillTask(task.id, range)).toEqual([])
    expect(await scheduler.previewBackfill(task.id, range)).toMatchObject([
      { status: "failed" },
      { status: "completed" },
    ])
    const retried = await scheduler.backfillTask(task.id, { ...range, reprocess: "failed" })
    expect(retried).toMatchObject([{ status: "completed", scheduledFor: range.start }])
    const redone = await scheduler.backfillTask(task.id, { ...range, reprocess: "all" })
    expect(redone).toHaveLength(2)
    expect(executor).toHaveBeenCalledTimes(5)
    expect(first[0].backfillBatchId).toBeTruthy()
    expect(new Set(redone.map((r) => r.backfillBatchId)).size).toBe(1)
    expect(first[0].backfillBatchId).not.toBe(redone[0].backfillBatchId)
    expect((await schedulerDb.getExecution(first[0].id))?.backfillBatchId).toEqual(
      first[0].backfillBatchId
    )
  })

  it("retains the batch on dependency-blocked backfills without consuming slots (T017)", async () => {
    const task = backfillableTask({
      trigger: { type: "interval", intervalMs: 30 * 60_000, dependsOn: ["parent"] },
    })
    await schedulerDb.createTask(task)
    const range = twoSlotRange(task)
    const blocked = await scheduler.backfillTask(task.id, range)
    expect(blocked).toHaveLength(2)
    const batch = blocked[0].backfillBatchId
    expect(batch).toEqual(expect.any(String))
    for (const row of blocked) {
      expect(row).toMatchObject({
        status: "skipped",
        terminalReason: "dependencies-unmet",
        backfillBatchId: batch,
      })
      expect(await schedulerDb.getExecution(row.id)).toMatchObject({
        backfillBatchId: batch,
        scheduledFor: row.scheduledFor,
      })
    }
    expect(await scheduler.previewBackfill(task.id, range)).toMatchObject([
      { status: "missing" },
      { status: "missing" },
    ])
  })

  it("drops changed slots before persisting dependency-blocked backfills (T017)", async () => {
    const task = backfillableTask({
      trigger: { type: "interval", intervalMs: 30 * 60_000, dependsOn: ["parent"] },
    })
    await schedulerDb.createTask(task)
    const range = twoSlotRange(task)
    const preview = SchedulerDatabase.prototype.backfillCandidates
    const raced = jest
      .spyOn(SchedulerDatabase.prototype, "backfillCandidates")
      .mockImplementationOnce(async function (this: SchedulerDatabase, id, slots) {
        const candidates = await preview.call(this, id, slots)
        await this.createExecution({
          id: "winning-run",
          taskId: id,
          taskName: task.name,
          taskType: task.type,
          status: "completed",
          scheduledFor: range.start,
          startedAt: new Date(),
          completedAt: new Date(),
          logs: [],
          retryAttempt: 0,
          triggerSource: "backfill",
        })
        return candidates
      })
    try {
      const blocked = await scheduler.backfillTask(task.id, range)
      expect(blocked).toMatchObject([
        { scheduledFor: range.end, terminalReason: "dependencies-unmet" },
      ])
      const rows = await schedulerDb.getTaskExecutions(task.id)
      expect(
        rows.filter((row) => row.scheduledFor?.getTime() === range.start.getTime())
      ).toMatchObject([{ id: "winning-run" }])
    } finally {
      raced.mockRestore()
    }
  })

  it("limits independent backfill workers and arbitrates overlapping submissions", async () => {
    const task = backfillableTask({
      config: { ...draft().config, allowConcurrent: true, overlapPolicy: "allow" },
    })
    await schedulerDb.createTask(task)
    const range = { ...twoSlotRange(task), concurrency: 2 }
    const hold = latch()
    const executor = jest.fn(async () => {
      await hold.promise
      return { success: true }
    })
    registerTaskExecutor("test", executor)
    const batches = Promise.all([
      scheduler.backfillTask(task.id, range),
      scheduler.backfillTask(task.id, range),
    ])
    try {
      await until(() => executor.mock.calls.length >= 2, "active workers")
      expect(await scheduler.previewBackfill(task.id, range)).toMatchObject([
        { status: "running" },
        { status: "running" },
      ])
      expect(await scheduler.backfillTask(task.id, { ...range, reprocess: "all" })).toEqual([])
    } finally {
      hold.release()
    }
    expect((await batches).flat()).toHaveLength(2)
    expect(executor).toHaveBeenCalledTimes(2)
  })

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
    const duplicate = await scheduler.backfillTask(task.id, range)
    const otherSlot = twoSlotRange(task).end
    const second = await scheduler.backfillTask(task.id, { start: otherSlot, end: otherSlot })
    hold.release()
    const firstResults = await first

    expect(duplicate).toEqual([])
    expect(firstResults).toHaveLength(1)
    expect(firstResults[0].status).toBe("completed")
    expect(second).toHaveLength(1)
    expect(second[0]).toMatchObject({ status: "skipped", terminalReason: "overlap-skipped" })
    expect(executor).toHaveBeenCalledTimes(1)
  })
})

describe("notification delivery tracking and standalone resend", () => {
  it.each([true, false])(
    "keeps history deleted when initial delivery returns late (success %s)",
    async (success) => {
      const task = liveDraft({
        notification: { onStart: false, onComplete: true, onError: true, channels: ["toast"] },
      })
      await schedulerDb.createTask(task)
      registerTaskExecutor("test", async () => ({ success, retryable: false }))
      const deleted = jest.fn()
      jest.mocked(notifyTaskEvent).mockImplementationOnce(async (_, run, eventType) => {
        deleted(await schedulerDb.deleteTask(task.id))
        run.delivery = {
          status: "delivered",
          updatedAt: 1000,
          eventType,
          channels: [
            { channel: "toast", status: "delivered", attemptedAt: 1000, attempts: 1, eventType },
          ],
        }
      })
      const run = await scheduler.runTaskNow(task.id)
      expect(deleted).toHaveBeenCalledWith(true)
      expect(await schedulerDb.getTask(task.id)).toBeNull()
      expect(await schedulerDb.getExecution(run!.id)).toBeNull()
    }
  )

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
            targetId: "saved-webhook",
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
      {
        channels: ["webhook"],
        expectedTargets: [{ channel: "webhook", targetId: "saved-webhook" }],
        readResendTargets: expect.any(Function),
      }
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
    expect(mockBriefingNotice).toHaveBeenCalledWith("r1", "briefing", ["desktop"])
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
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: movedSlot })
    await deliverScheduledSlot(task.id, movedSlot)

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
    const spy = jest
      .spyOn(SchedulerDatabase.prototype, "interruptStaleExecutions")
      .mockRejectedValueOnce(new Error("transient IndexedDB error"))

    try {
      scheduler = createTaskScheduler(timing())
      await scheduler.initialize()
      expect(spy).toHaveBeenCalledTimes(1)
      expect((await schedulerDb.getExecution("orphaned-from-crash"))?.status).toBe("running")

      // Next periodic tick retries and succeeds without re-running on tick 3.
      await (scheduler as unknown as { checkMissedTasks: () => Promise<void> }).checkMissedTasks()
      expect(spy).toHaveBeenCalledTimes(2)
      expect((await schedulerDb.getExecution("orphaned-from-crash"))?.status).toBe("cancelled")

      await (scheduler as unknown as { checkMissedTasks: () => Promise<void> }).checkMissedTasks()
      expect(spy).toHaveBeenCalledTimes(2)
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
    jest.setSystemTime(armed.get(task.id)!)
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

  it.each(["retry", "prewarm"])(
    "T010 keeps the %s alarm separate from a task with the same id",
    async (kind) => {
      await boot()
      const calls: string[] = []
      registerTaskExecutor("test", async (task, execution) => {
        calls.push(task.id)
        return { success: task.id !== "source" || execution.retryAttempt > 0 }
      })
      if (kind === "prewarm") registerTaskPrewarmer("test", async () => {})
      const source = await scheduler.createTask({
        id: "source",
        name: "source",
        type: "test",
        trigger: HOURLY,
        config: { maxRetries: 1, retryDelay: 60_000, maxRetryDelay: 60_000 },
      })
      if (kind === "retry") await scheduler.runTaskNow(source.id)
      const id = kind + ":" + source.id
      const auxiliary = armed.get(id)
      expect(auxiliary).toBeDefined()
      const runAt = new Date(Date.now() + 3_000)
      await scheduler.createTask({
        id,
        name: id,
        type: "test",
        trigger: { type: "once", runAt },
      })
      expect(armed.get(id)).toBe(auxiliary)
      const alarm = [...armed].find(([, at]) => at === runAt.getTime())
      expect(alarm).toBeDefined()
      const nestedAt = new Date(runAt.getTime() + 1_000)
      const nested = await scheduler.createTask({
        id: alarm![0],
        name: "same as the encoded driver key",
        type: "test",
        trigger: { type: "once", runAt: nestedAt },
      })
      expect(armed.get(nested.id)).toBe(runAt.getTime())
      expect([...armed.values()]).toContain(nestedAt.getTime())
      expect(await scheduler.pauseTask(nested.id)).toBe(true)
      expect([...armed.values()]).not.toContain(nestedAt.getTime())
      expect(armed.get(nested.id)).toBe(runAt.getTime())
      jest.setSystemTime(runAt)
      await fire(nested.id)
      await until(async () => (await schedulerDb.getTask(id))?.successCount === 1, "once task")
      expect(calls.filter((taskId) => taskId === id)).toHaveLength(1)
      expect(armed.get(id)).toBe(auxiliary)
    }
  )

  it("T022 chunks the fallback timer for a retry beyond the platform delay limit", async () => {
    await boot()
    const delay = 30 * 86_400_000
    const executor = jest.fn(async () => ({ success: false, error: "transient" }))
    registerTaskExecutor("test", executor)
    const task = await scheduler.createTask({
      name: "long retry",
      type: "test",
      trigger: HOURLY,
      config: { maxRetries: 1, retryDelay: delay, maxRetryDelay: delay },
    })
    const timeouts = jest.spyOn(globalThis, "setTimeout")
    const failed = await scheduler.runTaskNow(task.id)
    expect(failed?.retryScheduledAt?.getTime()).toBe(Date.now() + delay)
    await settle(40)
    expect(executor).toHaveBeenCalledTimes(1)
    expect(armed.get("retry:" + task.id)).toBe(Date.now() + delay)
    expect(timeouts).toHaveBeenCalledWith(expect.any(Function), 2_147_483_647)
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

  it.each([true, false])(
    "T102 resumes only the original destinations across restarts (success=%s)",
    async (success) => {
      followingExecutor()
      const task = await followedTask()
      await scheduler.updateTask(task.id, {
        notification: {
          onStart: false,
          onComplete: true,
          onError: true,
          channels: ["toast", "im", "webhook"],
          imTarget: { conversationKey: "room-before" },
          webhookUrl: "https://original.invalid/hook",
        },
      })
      const run = scheduler.runTaskNow(task.id)
      await until(() => waitedFor.length === 1, "the first attempt")
      expect(await rawPendingStarts(task.id)).not.toMatch(/room-before|original.invalid/)
      await scheduler.updateTask(task.id, {
        notification: {
          channels: ["desktop", "webhook", "im", "toast"],
          webhookUrl: "https://next.invalid",
          imTarget: { conversationKey: "room-after" },
        },
      })
      await restartScheduler()
      await run
      await until(() => waitedFor.length === 2, "resuming the original run")
      end("run-1", { success, retryable: false })
      await until(() => announced().length === 1, "the retained toast")
      const [[reported, , event, options]] = jest.mocked(notifyTaskEvent).mock.calls
      expect(event).toBe(success ? "complete" : "error")
      expect(reported.notification.channels).toEqual(["toast"])
      expect(options?.actionTarget).toBeNull()
    }
  )

  it.each([false, true])(
    "T104 checks the original definition on recovery without a start notice (legacy %s)",
    async (legacy) => {
      followingExecutor()
      const task = await followedTask()
      await scheduler.updateTask(task.id, {
        notification: { onStart: false, onComplete: true, channels: ["toast"] },
      })
      const run = scheduler.runTaskNow(task.id)
      await until(() => waitedFor.length === 1, "the first attempt")
      if (legacy) {
        const starts = JSON.parse((await rawPendingStarts(task.id))!) as PendingStart[]
        for (const start of starts) delete start.definitionRevision
        await getDb().scheduledTasks.update(task.id, { pendingStarts: JSON.stringify(starts) })
      }
      await restartScheduler()
      await run
      await until(() => waitedFor.length === 2, "recovering the followed run")
      end("run-1", { success: true })
      await until(() => announced().length === 1, "the completion notice")
      const [[reported, , event, options]] = jest.mocked(notifyTaskEvent).mock.calls
      expect(event).toBe("complete")
      expect(reported.notification.channels).toEqual(["toast"])
      expect(options?.actionTarget === null).toBe(legacy)
    }
  )

  function holdFollowNotification() {
    const lookup = latch()
    const release = latch()
    const notifications = jest.requireMock<typeof import("./notification-integration")>(
      "./notification-integration"
    )
    const capture = notifications.captureFollowedNotification
    const spy = jest
      .spyOn(notifications, "captureFollowedNotification")
      .mockImplementationOnce(async (...args) => {
        lookup.release()
        await release.promise
        return capture(...args)
      })
    return { entered: lookup.promise, release: release.release, restore: () => spy.mockRestore() }
  }

  it.each(["cancel", "stop", "stop after observer exit"])(
    "T013 T108 preserves the outcome of %s during the first follow registration",
    async (action) => {
      const task = await followedTask({ overlapPolicy: "skip" })
      const lookup = holdFollowNotification()
      let attached: boolean | undefined
      registerTaskExecutor("test", async (_task, _execution, signal) => {
        const write = followedRunHost(signal)
          .follow("pending-registration")
          .then((saved) => {
            attached = saved
          })
        if (action === "stop after observer exit") {
          const exit = new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => resolve(), { once: true })
          })
          await Promise.race([write, exit])
        } else await write
        return { success: true }
      })
      const active = scheduler.runTaskNow(task.id)
      try {
        await lookup.entered
        const [execution] = await schedulerDb.getTaskExecutions(task.id)
        if (action !== "cancel") scheduler.stop()
        else {
          expect(
            await scheduler.cancelExecution(execution.id, task.id, execution.runRevision)
          ).toEqual({ cancelled: true })
        }
        await active
        const during = await getDb().scheduledTaskRuns.get(execution.id)
        const held = await schedulerDb.listLiveTaskExecutionIds(task.id)
        lookup.release()
        await until(() => attached !== undefined, "registration returned")
        expect(held).toEqual([execution.id])
        await until(
          async () => !(await schedulerDb.listLiveTaskExecutionIds(task.id)).length,
          "observer released"
        )
        if (action === "cancel") {
          expect(during).toMatchObject({ status: "draining", drainingStatus: "cancelled" })
          expect(attached).toBe(false)
          expect(await rawPendingStarts(task.id)).toBeUndefined()
          expect(await schedulerDb.getExecution(execution.id)).toMatchObject({
            status: "cancelled",
            terminalReason: "user-cancelled",
          })
        } else {
          expect(attached).toBe(true)
          expect(await rawPendingStarts(task.id)).toContain("pending-registration")
          await restartScheduler()
          await until(
            async () => (await schedulerDb.getExecution(execution.id))?.status === "completed",
            "new observer settled"
          )
        }
      } finally {
        lookup.release()
        await active
        lookup.restore()
      }
    }
  )

  it("T005 T104 cannot register a followed run on a task recreated while notifications load", async () => {
    const task = await followedTask()
    const lookup = holdFollowNotification()
    let attached: boolean | undefined
    registerTaskExecutor("test", async (_task, _execution, signal) => {
      attached = await followedRunHost(signal).follow("old-background-run")
      return { success: true }
    })
    const active = scheduler.runTaskNow(task.id)
    try {
      await lookup.entered
      expect(await schedulerDb.deleteTask(task.id)).toBe(true)
      await schedulerDb.createTask({
        ...task,
        name: "replacement",
        definitionRevision: "new",
        createdAt: new Date(task.createdAt.getTime() + 100),
      })
    } finally {
      lookup.release()
      await active
      lookup.restore()
    }
    expect(attached).toBe(false)
    expect(await rawPendingStarts(task.id)).toBeUndefined()
    expect(await schedulerDb.getTask(task.id)).toMatchObject({ name: "replacement", runCount: 0 })
  })

  it("T104 saves the admitted definition when an executor edits its input before following", async () => {
    const task = await followedTask()
    const original = await scheduler.updateTask(task.id, {
      notification: { onStart: false, onComplete: true, channels: ["toast"] },
    })
    let recorded: PendingStart | undefined
    registerTaskExecutor("test", async (input, _execution, signal) => {
      const edited = await scheduler.updateTask(input.id, {
        trigger: { type: "interval", intervalMs: 120000 },
      })
      input.definitionRevision = edited?.definitionRevision
      await followedRunHost(signal).follow("handed-off")
      const starts = JSON.parse((await rawPendingStarts(task.id))!) as PendingStart[]
      recorded = starts.find((start) => start.kind === "follow")
      return { success: true }
    })
    expect((await scheduler.runTaskNow(task.id))?.status).toBe("completed")
    expect(original?.definitionRevision).toBeDefined()
    expect(recorded?.definitionRevision).toBe(original?.definitionRevision)
  })

  it("T102 does not opt an old followed run into newly enabled events", async () => {
    followingExecutor()
    const task = await followedTask()
    await scheduler.updateTask(task.id, {
      notification: { onStart: false, onComplete: false, channels: ["toast"] },
    })
    const run = scheduler.runTaskNow(task.id)
    await until(() => waitedFor.length === 1, "started before the change")
    await scheduler.updateTask(task.id, { notification: { onComplete: true } })
    await restartScheduler()
    await run
    await until(() => waitedFor.length === 2, "waiting again")
    end("run-1", { success: true })
    await until(async () => (await schedulerDb.getTask(task.id))?.runCount === 1, "settlement")
    await settle(15)
    expect(announced()).toEqual([])
  })

  it("T102 keeps the fallback IM target captured before restart even without a start notification", async () => {
    const { __setSchedulerNotificationSettingsForTesting } = jest.requireActual<
      typeof import("./notification-integration")
    >("./notification-integration")
    let destination = "original-room"
    __setSchedulerNotificationSettingsForTesting(async () => ({
      fallbackConversationKey: destination,
    }))
    try {
      followingExecutor()
      const task = await followedTask()
      await scheduler.updateTask(task.id, {
        notification: { onStart: false, channels: ["toast", "im"] },
      })
      const run = scheduler.runTaskNow(task.id)
      await until(() => waitedFor.length === 1, "the first attempt")
      expect(await rawPendingStarts(task.id)).not.toContain(destination)
      destination = "other-room"
      await restartScheduler()
      await run
      await until(() => waitedFor.length === 2, "waiting again")
      end("run-1", { success: true })
      await until(() => announced().length === 1, "receipt")
      expect(jest.mocked(notifyTaskEvent).mock.calls[0][0].notification.channels).toEqual(["toast"])
    } finally {
      __setSchedulerNotificationSettingsForTesting(null)
    }
  })

  it("T094 keeps the initial delivery ledger and name on restart and completion", async () => {
    followingExecutor()
    const task = await followedTask()
    const receipt: TaskExecutionDeliverySummary = {
      status: "failed",
      eventType: "start",
      updatedAt: Date.now(),
      channels: [
        {
          channel: "toast",
          eventType: "start",
          status: "failed",
          attempts: 1,
          attemptedAt: Date.now(),
        },
      ],
    }
    jest.mocked(notifyTaskEvent).mockImplementationOnce(async (_, execution) => {
      execution.delivery = receipt
    })
    const run = scheduler.runTaskNow(task.id)
    await until(() => waitedFor.length === 1, "a failed start notification")
    await scheduler.updateTask(task.id, { name: "renamed while waiting" })
    await restartScheduler()
    const { id } = (await run)!
    await until(() => waitedFor.length === 2, "waiting again")
    const resumed = await schedulerDb.getExecution(id)
    end("run-1", { success: true })
    await until(() => announced().length === 2, "the second event")
    const completed = await schedulerDb.getExecution(id)
    for (const row of [resumed, completed])
      expect(row).toMatchObject({ taskName: task.name, delivery: receipt })
  })

  it.each([true, false])(
    "T022 an edited definition cannot adopt retries of a followed run (restart=%s)",
    async (restart) => {
      followingExecutor()
      const task = await followedTask({ maxRetries: 1 })
      const run = scheduler.runTaskNow(task.id)
      await until(() => waitedFor.length === 1, "default version")
      await schedulerDb.mutateTask(task.id, () => ({ payload: { recipient: "replacement" } }))
      if (restart) {
        await restartScheduler()
        await run
        await until(() => waitedFor.length === 2, "waiting after restart")
      }
      end("run-1", { success: false, error: "retryable failure" })
      const { id } = (await run)!
      await until(
        async () => (await schedulerDb.getExecution(id))?.status === "failed",
        "original result"
      )
      await settle(90)
      expect(admitted).toEqual(["run-1"])
      expect(await rawPendingStarts(task.id)).toBeUndefined()
      const row = await schedulerDb.getExecution(id)
      expect(row?.terminalReason).not.toBe("retry-scheduled")
      expect(row?.retryScheduledAt).toBeUndefined()
    }
  )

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

  it("does not recreate a resumed execution when notification outlives deletion", async () => {
    followingExecutor()
    const task = await followedTask()
    const first = scheduler.runTaskNow(task.id)
    await until(() => waitedFor.length === 1, "the run is admitted")
    await restartScheduler()
    const { id } = (await first)!
    await until(() => waitedFor.length === 2, "the run is resumed")
    const deleted = latch()
    jest.mocked(notifyTaskEvent).mockImplementationOnce(async () => {
      await schedulerDb.deleteTask(task.id)
      deleted.release()
    })
    end("run-1", { success: true })
    await deleted.promise
    await settle(30)
    expect(await schedulerDb.getTask(task.id)).toBeNull()
    expect(await schedulerDb.getExecution(id)).toBeNull()
  })

  function holdFollowTakeover() {
    const claim = latch()
    const resume = latch()
    const write = SchedulerDatabase.prototype.updateExecution
    const spy = jest
      .spyOn(SchedulerDatabase.prototype, "updateExecution")
      .mockImplementation(async function (this: SchedulerDatabase, execution, options) {
        if (options?.resume) {
          claim.release()
          await resume.promise
        }
        return write.call(this, execution, options)
      })
    return { entered: claim.promise, release: resume.release, restore: () => spy.mockRestore() }
  }

  async function leaveFollowUnobserved(taskId: string, clearHistory: boolean) {
    const first = scheduler.runTaskNow(taskId)
    await until(() => waitedFor.length === 1, "first observer")
    scheduler.stop()
    const original = (await first)!
    await until(
      async () => !(await schedulerDb.listLiveTaskExecutionIds(taskId)).length,
      "first observer exited"
    )
    if (clearHistory) {
      await getDb().scheduledTaskRuns.clear()
      await getDb().scheduledTasks.update(taskId, { recentRunReceipts: undefined })
    }
    return original
  }

  it.each(["transfer", "confirmed deletion"])(
    "T007 T013 T033 blocks %s until an unobserved follow ends",
    async (operation) => {
      followingExecutor()
      const task = await followedTask({ overlapPolicy: "skip" })
      await leaveFollowUnobserved(task.id, true)
      const takeover = holdFollowTakeover()
      const reboot = restartScheduler()
      try {
        await takeover.entered
        const removal =
          operation === "transfer"
            ? scheduler.setTaskOwner(task.id, remoteOwner(task.id))
            : scheduler.deleteTask(task.id, { confirmStop: true })
        await expect(removal).rejects.toThrow(/scheduled_task_still_running/)
        expect((await schedulerDb.getTask(task.id))?.status).toBe("active")
        takeover.release()
        await reboot
        await until(() => waitedFor.length === 2, "observer resumed")
        end("run-1", { success: true })
        await until(async () => !(await rawPendingStarts(task.id)), "follow cleared")
        expect(await scheduler.deleteTask(task.id, { confirmStop: true })).toBe(true)
      } finally {
        takeover.release()
        end("run-1", { success: true })
        await reboot
        takeover.restore()
      }
    }
  )

  it("T013 releases a stale follow when the previous owner already settled it", async () => {
    followingExecutor()
    const task = await followedTask({ overlapPolicy: "skip" })
    const original = await leaveFollowUnobserved(task.id, false)
    await getDb().scheduledTaskRuns.update(original.id, {
      status: "cancelled",
      completedAt: new Date().toISOString(),
    })
    await restartScheduler()
    expect(await rawPendingStarts(task.id)).toBeUndefined()
    end("run-2", { success: true })
    expect((await scheduler.runTaskNow(task.id))?.status).toBe("completed")
    expect(waitedFor).toEqual(["run-1", "run-2"])
  })

  it.each([
    ["skip", false],
    ["skip", true],
    ["queue-one", false],
    ["queue-all", true],
    ["cancel-previous", false],
    ["cancel-previous", true],
    ["allow", true],
  ] as const)(
    "T009 T013 respects %s while a follow has no observer (cleared history=%s)",
    async (overlapPolicy, cleared) => {
      followingExecutor()
      const task = await followedTask({ overlapPolicy })
      const original = await leaveFollowUnobserved(task.id, cleared)
      const takeover = holdFollowTakeover()
      const reboot = restartScheduler()
      try {
        await takeover.entered
        end("run-2", { success: true })
        const next = await scheduler.runTaskNow(task.id)
        const queued = overlapPolicy === "queue-one" || overlapPolicy === "queue-all"
        if (overlapPolicy === "allow") {
          expect(next?.status).toBe("completed")
          expect(admitted).toEqual(["run-1", "run-2"])
        } else {
          expect(admitted).toEqual(["run-1"])
          if (queued) expect(next?.status).toBe("pending")
          else expect(next).toMatchObject({ status: "skipped", terminalReason: "overlap-skipped" })
        }
        takeover.release()
        await reboot
        await until(() => waitedFor.filter((id) => id === "run-1").length === 2, "resumed observer")
        expect(await scheduler.cancelExecution(original.id, task.id, original.runRevision)).toEqual(
          { cancelled: true }
        )
        await until(
          async () => (await schedulerDb.getExecution(original.id))?.status === "cancelled",
          "resumed observer acknowledged cancellation"
        )
        if (queued) {
          await until(
            async () => (await schedulerDb.getExecution(next!.id))?.status === "completed",
            "buffered start ran"
          )
          expect(admitted).toEqual(["run-1", "run-2"])
        }
        expect(await rawPendingStarts(task.id)).toBeUndefined()
      } finally {
        takeover.release()
        end("run-1", { success: true })
        await reboot
        takeover.restore()
      }
    }
  )

  it("T108 routes cancellation to the committed owner during a pending takeover", async () => {
    await withSchedulingPair(async (next, _arm, _clock, handoff) => {
      followingExecutor()
      const task = await followedTask()
      const first = scheduler.runTaskNow(task.id)
      await until(() => waitedFor.length === 1, "actual owner")
      const [active] = await schedulerDb.getTaskExecutions(task.id)
      const takeover = holdFollowTakeover()
      const change = handoff()
      try {
        await takeover.entered
        await expect(next.cancelExecution(active.id, task.id, active.runRevision)).resolves.toEqual(
          {
            cancelled: false,
            reason: "requested",
          }
        )
        await expect(first).resolves.toMatchObject({ status: "cancelled" })
      } finally {
        takeover.release()
        end("run-1", { success: true })
        await Promise.all([first, change])
        takeover.restore()
      }
    })
  })

  it.each([false, true])(
    "T009 T013 keeps a draining follow leased until it exits (resumed=%s)",
    async (resumed) => {
      const task = await followedTask({ overlapPolicy: "skip" })
      const entered = latch()
      const hold = latch()
      const inSettlement = latch()
      const settleOutcome = latch()
      const settleFollow = SchedulerDatabase.prototype.settleFollowedExecution
      const spy = jest
        .spyOn(SchedulerDatabase.prototype, "settleFollowedExecution")
        .mockImplementation(async function (this: SchedulerDatabase, ...args) {
          const result = await settleFollow.apply(this, args)
          inSettlement.release()
          await settleOutcome.promise
          return result
        })
      const draining = () =>
        registerTaskExecutor("test", async (_task, _run, signal) => {
          await followedRunHost(signal).follow("run-1")
          entered.release()
          await hold.promise
          return { success: true }
        })
      if (resumed) followingExecutor()
      else draining()
      const first = scheduler.runTaskNow(task.id)
      try {
        if (resumed) {
          await until(() => waitedFor.length === 1, "initial observer")
          scheduler.stop()
          await first
          draining()
          await restartScheduler()
        }
        await entered.promise
        const [run] = await schedulerDb.getTaskExecutions(task.id)
        const state = () => getDb().scheduledTaskRuns.get(run.id)
        await expect(scheduler.cancelExecution(run.id, task.id, run.runRevision)).resolves.toEqual({
          cancelled: true,
        })
        await inSettlement.promise
        expect(await state()).toMatchObject({
          status: "draining",
          drainingStatus: "cancelled",
          leaseUntil: expect.any(Number),
        })
        settleOutcome.release()
        await first
        await settle(25)
        expect(await state()).toMatchObject({ status: "draining", leaseUntil: expect.any(Number) })
        expect(await schedulerDb.listLiveTaskExecutionIds(task.id, 1)).toEqual([run.id])
        hold.release()
        await until(
          async () => (await state())?.status === "cancelled",
          "released after executor exit"
        )
        expect(await schedulerDb.listLiveTaskExecutionIds(task.id)).toEqual([])
      } finally {
        hold.release()
        settleOutcome.release()
        await first
        spy.mockRestore()
      }
    }
  )

  it.each([false, true])(
    "T108 reclaims the same followed run for peer cancellation (cleared history=%s)",
    async (cleared) => {
      followingExecutor({ parks: true })
      const task = await followedTask({ overlapPolicy: "skip" })
      const run = scheduler.runTaskNow(task.id)
      await until(() => waitedFor.length === 1, "first owner")
      const [before] = await schedulerDb.getTaskExecutions(task.id)
      const original = await schedulerDb.getCancellationTarget(before.id)
      scheduler.stop()
      await run
      if (cleared) {
        await getDb().scheduledTaskRuns.clear()
        await getDb().scheduledTasks.update(task.id, { recentRunReceipts: undefined })
      }
      await withSchedulingPair(async (peer) => {
        await until(() => waitedFor.length === 2, "new owner")
        const target = await schedulerDb.getCancellationTarget(before.id)
        expect(target.admissionId).toEqual(expect.any(String))
        expect(target.admissionId).not.toBe(original.admissionId)
        expect(target.execution?.runRevision).toBe(before.runRevision)
        expect(await schedulerDb.listLiveTaskExecutionIds(task.id)).toEqual([before.id])
        await until(
          async () => (await getDb().scheduledTaskRuns.get(before.id))?.parked === true,
          "parked after recovery"
        )
        expect(await peer.cancelExecution(before.id, task.id, before.runRevision)).toEqual({
          cancelled: false,
          reason: "requested",
        })
        await until(
          async () => (await schedulerDb.getExecution(before.id))?.status === "cancelled",
          "recovered owner acknowledged cancellation"
        )
        await until(
          async () => (await getDb().scheduledTaskRuns.get(before.id))?.status === "cancelled",
          "recovered executor finished draining"
        )
        expect(await schedulerDb.listLiveTaskExecutionIds(task.id)).toEqual([])
        expect(admitted).toEqual(["run-1"])
      })
    }
  )

  it("T108 leaves an active follow with its current owner on a second scheduler boot", async () => {
    followingExecutor()
    const task = await followedTask()
    const run = scheduler.runTaskNow(task.id)
    await until(() => waitedFor.length === 1, "active follow")
    const [execution] = await schedulerDb.getTaskExecutions(task.id)
    const owner = await schedulerDb.getCancellationTarget(execution.id)
    const peer = createTaskScheduler(timing())
    try {
      await peer.initialize()
      await settle(35)
      expect(waitedFor).toEqual(["run-1"])
      expect((await schedulerDb.getCancellationTarget(execution.id)).admissionId).toBe(
        owner.admissionId
      )
      end("run-1", { success: true })
      await expect(run).resolves.toMatchObject({ status: "completed" })
    } finally {
      peer.stop()
    }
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
    const target = await schedulerDb.getCancellationTarget(execution.id)
    expect(
      await schedulerDb.settleFollowedExecution(
        {
          ...execution,
          status: "completed",
          completedAt: new Date(),
        },
        undefined,
        { admissionId: target.admissionId!, draining: false }
      )
    ).toBe("settled")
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

it.each([
  ["left out", {}, 2, "executor-failure"],
  ["a permanent error", { retryable: false }, 1, "executor-failure"],
  ["an unknown outcome", { terminalReason: "delivery-uncertain" }, 1, "delivery-uncertain"],
] as const)(
  "a plugin handler decides whether its failure is tried again (%s)",
  async (_name, said, attempts, reason) => {
    const { clearPluginTaskHandlers, registerPluginTaskHandler } =
      await import("@/lib/plugin/scheduler/scheduler-plugin-executor")
    const { executePluginTask } = await import("./executors/plugin-executor")
    const task = liveDraft({ type: "plugin", payload: { pluginId: "p", handler: "h" } })
    task.config = { ...task.config, maxRetries: 1, retryDelay: 20, maxRetryDelay: 20 }
    await schedulerDb.createTask(task)
    registerTaskExecutor("plugin", executePluginTask)
    const handler = jest.fn(async () => ({ success: false, error: "no", ...said }))
    registerPluginTaskHandler("p:h", handler)
    try {
      await scheduler.runTaskNow(task.id)
      await until(async () => {
        const runs = await schedulerDb.getTaskExecutions(task.id)
        return runs.length === attempts && runs.every((run) => run.status === "failed")
      }, "every attempt settled")
      await settle(60)
      expect(handler).toHaveBeenCalledTimes(attempts)
      const runs = await schedulerDb.getTaskExecutions(task.id)
      expect(runs.map((run) => run.terminalReason)).toContain(reason)
    } finally {
      clearPluginTaskHandlers()
      unregisterTaskExecutor("plugin")
    }
  }
)

it.each([
  ["nobody chose a number", undefined, 1],
  ["the author chose one", { maxRetries: 1, retryDelay: 20, maxRetryDelay: 20 }, 2],
] as const)("a script that fails runs again only if %s", async (_name, config, attempts) => {
  const globals = globalThis as Record<string, unknown>
  globals.__COGNIA_HEADLESS__ = true
  const execute = jest.fn(async () => ({ success: false, error: "Script exited with code 1" }))
  registerTaskExecutor("script", execute)
  try {
    const task = await scheduler.createTask({
      name: "Import",
      type: "script",
      trigger: { type: "interval", intervalMs: 3_600_000 },
      payload: { language: "bash", code: "exit 1" },
      ...(config && { config }),
    })
    await scheduler.runTaskNow(task.id)
    await until(() => execute.mock.calls.length === attempts, "every attempt ran")
    await settle(60)
    expect(execute).toHaveBeenCalledTimes(attempts)
    const runs = await schedulerDb.getTaskExecutions(task.id)
    expect(runs.filter((run) => run.terminalReason === "retry-scheduled")).toHaveLength(
      attempts - 1
    )
  } finally {
    delete globals.__COGNIA_HEADLESS__
    unregisterTaskExecutor("script")
  }
})

it("a retry after a lost answer finds the process that the first attempt started", async () => {
  const { executeBackgroundCommandTask } = await import("./executors/background-job-executor")
  const globals = globalThis as Record<string, unknown>
  globals.__COGNIA_HEADLESS__ = true
  const started = new Map<string, string>()
  mockSpawnJob.mockImplementation(async ({ startKey }: { startKey: string }) => {
    const known = started.get(startKey)
    if (known) return { id: known, status: "running" }
    started.set(startKey, `job-${started.size + 1}`)
    throw new Error("connection closed before the answer")
  })
  registerTaskExecutor("background-command", executeBackgroundCommandTask)
  try {
    const task = liveDraft({
      type: "background-command",
      payload: { command: "pnpm build", cwd: "/workspace" },
    })
    task.config = { ...task.config, maxRetries: 1, retryDelay: 20, maxRetryDelay: 20 }
    await schedulerDb.createTask(task)
    const outputs = async () =>
      (await schedulerDb.getTaskExecutions(task.id)).flatMap((run) => run.output?.jobId ?? [])
    await scheduler.runTaskNow(task.id)
    await until(async () => (await outputs()).length === 1, "the retry was answered")
    expect(started.size).toBe(1)
    await scheduler.runTaskNow(task.id)
    await until(async () => (await outputs()).length === 2, "the next run was answered")
    expect((await outputs()).sort()).toEqual(["job-1", "job-2"])
  } finally {
    delete globals.__COGNIA_HEADLESS__
    unregisterTaskExecutor("background-command")
  }
})

describe("scheduler command boundaries", () => {
  it.each(["stop before replace", "stop during insert", "switch during insert"])(
    "T001 rolls back task, history and loop changes on %s",
    async (event) => {
      const { activateAccountDatabase, clearAccountDatabaseSelection } =
        await import("@/lib/db/schema")
      registerTaskExecutor("test", async () => ({ success: true }))
      const task = await scheduler.createTask(liveDraft({ id: "before-import" }))
      await scheduler.runTaskNow(task.id)
      const db = getDb()
      const { scheduledTasks, scheduledTaskRuns } = db
      const loop = {
        id: "import-loop",
        mode: "interval",
        status: "running",
        scheduledTaskId: task.id,
      }
      await db.table("loops").put(loop)
      const before = await scheduledTasks.toArray()
      const history = await scheduledTaskRuns.toArray()
      expect(history).toHaveLength(1)
      const interrupt = jest.fn(() => {
        if (event === "switch during insert") activateAccountDatabase("scheduler-final-import")
        else scheduler.stop()
      })
      const interruptBeforeWrite = <T>(row: T) => {
        interrupt()
        return row
      }
      const inserted = jest.fn(() => {
        if (event !== "stop before replace") interrupt()
      })
      if (event === "stop before replace") scheduledTasks.hook("reading", interruptBeforeWrite)
      scheduledTasks.hook("creating", inserted)
      try {
        const result = await scheduler
          .importTasks({ version: 1, tasks: [liveDraft({ id: "replacement" })] }, "replace")
          .finally(() => {
            scheduledTasks.hook("reading").unsubscribe(interruptBeforeWrite)
            scheduledTasks.hook("creating").unsubscribe(inserted)
            clearAccountDatabaseSelection()
          })
        expect(interrupt).toHaveBeenCalled()
        expect(await getDb().scheduledTasks.toArray()).toEqual(before)
        expect(await getDb().scheduledTaskRuns.toArray()).toEqual(history)
        expect(await getDb().loops.get(loop.id)).toEqual(loop)
        expect(result).toMatchObject({ imported: 0, skipped: 1, errors: [expect.any(String)] })
        if (event === "stop before replace") expect(inserted).not.toHaveBeenCalled()
      } finally {
        await getDb().loops.delete(loop.id)
      }
    }
  )

  it("keeps tasks, run history and alarms on a rejected replacement", async () => {
    const current = await scheduler.createTask(liveDraft())
    registerTaskExecutor("test", async () => ({ success: true }))
    const run = await scheduler.runTaskNow(current.id)
    const before = await scheduler.getTask(current.id)
    for (const invalid of [
      liveDraft({ id: "invalid", name: "" }),
      liveDraft({ id: "bad-workflow", type: "workflow", payload: {} }),
      liveDraft({ id: "missing-deployment", type: "workflow", payload: { workflowId: "absent" } }),
      liveDraft({ id: "bad-plan", type: "plan", payload: { planId: "   " } }),
      liveDraft({ id: "bad-plugin", type: "plugin", payload: { pluginId: "declared" } }),
      liveDraft({ id: "bad-bot", type: "bot", payload: { triggerId: "pulse" } }),
      liveDraft({ id: "expired", trigger: { type: "once", runAt: new Date(0) } }),
      liveDraft({ id: "dangling", onSuccessTaskIds: ["missing"] }),
      liveDraft({ id: "bad-budget", config: { ...draft().config, maxRuns: -1 } }),
      liveDraft({ id: "bad-type", type: "unknown" as ScheduledTask["type"] }),
      liveDraft({
        id: "bad-trigger",
        trigger: { type: "event", eventType: "signal", dependsOn: "other" as unknown as string[] },
      }),
    ]) {
      const result = await scheduler.importTasks(
        { version: 1, tasks: [liveDraft({ id: "valid" }), invalid] },
        "replace"
      )
      expect(result.imported).toBe(0)
      expect(result.errors.length).toBeGreaterThan(0)
      expect(await schedulerDb.getAllTasks()).toEqual([before])
      expect(await schedulerDb.getExecution(run!.id)).toMatchObject({ status: "completed" })
      expect(scheduler.getStatus().scheduledCount).toBe(1)
    }
  })

  it("T001/T041 refuses unusable scripts before replacing a shell host's schedule", async () => {
    const current = await scheduler.createTask(liveDraft())
    registerTaskExecutor("test", async () => ({ success: true }))
    const run = await scheduler.runTaskNow(current.id)
    const before = await scheduler.getTask(current.id)
    const host = globalThis as Record<string, unknown>
    host.__COGNIA_HEADLESS__ = true
    try {
      const script = liveDraft({
        id: "script",
        type: "script",
        payload: { language: "bash", code: "fixture" },
      })
      for (const invalid of [{ language: "rust" }, { args: [123] }, { memory_mb: 512 }]) {
        const result = await scheduler.importTasks(
          {
            version: 1,
            tasks: [
              liveDraft({ id: "valid" }),
              { ...script, payload: { ...script.payload, ...invalid } },
            ],
          },
          "replace"
        )
        expect(result).toMatchObject({
          imported: 0,
          skipped: 2,
          errors: [expect.stringContaining("payload.")],
        })
        expect(await schedulerDb.getAllTasks()).toEqual([before])
        expect(await schedulerDb.getExecution(run!.id)).toMatchObject({ status: "completed" })
        expect(scheduler.getStatus().scheduledCount).toBe(1)
      }
      expect(await scheduler.importTasks({ version: 1, tasks: [script] }, "replace")).toMatchObject(
        {
          imported: 1,
          errors: [],
        }
      )
    } finally {
      delete host.__COGNIA_HEADLESS__
    }
  })

  it("T034 stamps every import with one batch operation and keeps migration provenance", async () => {
    const first = [liveDraft({ id: "import-first" }), liveDraft({ id: "import-second" })]
    expect(await scheduler.importTasks({ version: 1, tasks: first })).toMatchObject({
      imported: 2,
      errors: [],
    })
    const initial = (await schedulerDb.getTask(first[0].id))?.provenance
    expect(initial).toMatchObject({ kind: "import", operationId: expect.stringMatching(/\S/) })
    expect((await schedulerDb.getTask(first[1].id))?.provenance).toEqual(initial)
    const later = liveDraft({ id: "another-import", provenance: initial })
    expect(await scheduler.importTasks({ version: 1, tasks: [later] })).toMatchObject({
      imported: 1,
      errors: [],
    })
    const second = (await schedulerDb.getTask(later.id))?.provenance
    expect(second?.operationId).toEqual(expect.stringMatching(/\S/))
    expect(second?.operationId).not.toBe(initial?.operationId)
    const moved = liveDraft({ id: "moved" })
    const provenance = {
      kind: "migration" as const,
      operationId: "transfer-op",
      sourceLabel: "Desktop",
    }
    expect(
      await scheduler.importTasks({ version: 1, tasks: [moved] }, "merge", { provenance })
    ).toMatchObject({ imported: 1, errors: [] })
    expect((await schedulerDb.getTask(moved.id))?.provenance).toMatchObject(provenance)
  })

  it("round trips dates and rejects stale replacement previews", async () => {
    const endAt = new Date(Date.now() + 120_000)
    const current = await scheduler.createTask(liveDraft({ endAt }))
    const data = JSON.parse(JSON.stringify(await scheduler.exportTasks()))
    const expectedTaskVersions = [{ id: current.id, updatedAt: current.updatedAt.toISOString() }]
    await scheduler.updateTask(current.id, { name: "renamed" })
    const conflict = await scheduler.importTasks(data, "replace", { expectedTaskVersions })
    expect(conflict.errors).toHaveLength(1)
    expect((await scheduler.getTask(current.id))?.name).toBe("renamed")
    expect(await scheduler.importTasks(data, "replace")).toMatchObject({ imported: 1, errors: [] })
    expect((await scheduler.getTask(current.id))?.endAt).toEqual(endAt)
  })

  it("T002 round trips completed one-shots without reactivating them", async () => {
    await scheduler.createTask(liveDraft({ id: "alive" }))
    const oneShot = liveDraft({
      id: "done",
      status: "expired",
      trigger: { type: "once", runAt: new Date(Date.now() - 3600000) },
      nextRunAt: undefined,
      lastTerminalReason: "completed",
      runCount: 1,
      successCount: 1,
    })
    await schedulerDb.createTask(oneShot)
    const data = JSON.parse(JSON.stringify(await scheduler.exportTasks()))
    expect(await scheduler.importTasks(data, "replace")).toEqual({
      imported: 2,
      skipped: 0,
      errors: [],
    })
    expect(await scheduler.getTask(oneShot.id)).toMatchObject({
      status: "expired",
      trigger: oneShot.trigger,
    })
    await restartScheduler()
    expect(scheduler.getStatus().scheduledCount).toBe(1)
  })

  it("T035 never persists a runnable import before the timing driver accepts it", async () => {
    const driver = timing()
    await restartScheduler(driver)
    const seen: Array<string | undefined> = []
    jest.spyOn(driver, "arm").mockImplementationOnce(async (id) => {
      seen.push((await schedulerDb.getTask(id))?.status)
      throw new Error("alarm unavailable")
    })
    jest
      .spyOn(SchedulerDatabase.prototype, "mutateTask")
      .mockRejectedValueOnce(new Error("database unavailable after commit"))
    const result = await scheduler.importTasks({ version: 1, tasks: [liveDraft()] })
    expect(result).toMatchObject({
      imported: 1,
      skipped: 0,
      errors: [expect.stringContaining("paused")],
    })
    expect(seen).toEqual(["paused"])
    expect((await schedulerDb.getTask("audit-task"))?.status).toBe("paused")
    jest.restoreAllMocks()
    await restartScheduler()
    expect(scheduler.getStatus().scheduledCount).toBe(0)
  })

  it("T035 releases a confirmed alarm when activating the saved task fails", async () => {
    const driver = timing()
    await restartScheduler(driver)
    const disarm = jest.spyOn(driver, "disarm")
    const task = liveDraft()
    jest
      .spyOn(SchedulerDatabase.prototype, "mutateTask")
      .mockRejectedValueOnce(new Error("read-only disk"))
    const result = await scheduler.importTasks({ version: 1, tasks: [task] })
    expect(result).toMatchObject({
      imported: 1,
      skipped: 0,
      errors: [expect.stringContaining("read-only disk")],
    })
    expect(await schedulerDb.getTask(task.id)).toMatchObject({ status: "paused" })
    expect(disarm).toHaveBeenCalledWith(task.id)
    expect(scheduler.getStatus().scheduledCount).toBe(0)
    jest.restoreAllMocks()
  })

  it("T035 preserves a user edit made while arming a saved import", async () => {
    const driver = timing()
    await restartScheduler(driver)
    const task = liveDraft()
    jest.spyOn(driver, "arm").mockImplementationOnce(async (id) => {
      await schedulerDb.mutateTask(id, () => ({ status: "disabled", name: "user edit" }))
    })
    const result = await scheduler.importTasks({ version: 1, tasks: [task] })
    expect(result).toMatchObject({
      imported: 1,
      skipped: 0,
      errors: [expect.stringContaining("changed")],
    })
    expect(await schedulerDb.getTask(task.id)).toMatchObject({
      status: "disabled",
      name: "user edit",
    })
    expect(scheduler.getStatus().scheduledCount).toBe(0)
  })

  it("records a saved import as paused when the timing driver refuses it", async () => {
    const driver = timing()
    await restartScheduler(driver)
    jest.spyOn(driver, "arm").mockRejectedValueOnce(new Error("alarm unavailable"))
    const result = await scheduler.importTasks({ version: 1, tasks: [liveDraft()] })
    expect(result.imported).toBe(1)
    expect(result.errors).toHaveLength(1)
    await restartScheduler()
    expect((await schedulerDb.getTask("audit-task"))?.status).toBe("paused")
    expect(scheduler.getStatus().scheduledCount).toBe(0)
  })

  it("T107 creates a paused task without briefly enabling it", async () => {
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", executor)
    const initial: string[] = []
    const { scheduledTasks } = getDb()
    const recordStatus = (_id: unknown, row: { status: string }) => {
      initial.push(row.status)
    }
    scheduledTasks.hook("creating", recordStatus)
    let task: ScheduledTask
    try {
      task = await scheduler.createTask({
        name: "paused",
        type: "test",
        status: "paused",
        trigger: { type: "event", eventType: "ready" },
      })
    } finally {
      scheduledTasks.hook("creating").unsubscribe(recordStatus)
    }
    expect(initial).toEqual(["paused"])
    expect(task.status).toBe("paused")
    expect(await scheduler.fireEventTasks("ready")).toBe(0)
    expect(executor).not.toHaveBeenCalled()
    await restartScheduler()
    expect(await scheduler.fireEventTasks("ready")).toBe(0)
    expect(executor).not.toHaveBeenCalled()
    expect(await scheduler.resumeTask(task.id)).toBe(true)
    expect(await scheduler.fireEventTasks("ready")).toBe(1)
    await until(
      async () => (await schedulerDb.getTask(task.id))?.successCount === 1,
      "first resumed run"
    )
    expect(executor).toHaveBeenCalledTimes(1)
  })

  it.each(["pause", "delete", "transfer", "reconfigure"])(
    "does not use an event snapshot after %s",
    async (action) => {
      const task = await scheduler.createTask({
        name: "event",
        type: "test",
        trigger: { type: "event", eventType: "ready" },
      })
      const entered = latch(),
        hold = latch()
      const executor = jest.fn(async () => ({ success: true }))
      registerTaskExecutor("test", executor)
      registerEventFireGate("test", async () => {
        entered.release()
        await hold.promise
        return { fire: true }
      })
      const fire = scheduler.fireEventTasks("ready")
      await entered.promise
      if (action === "pause") await scheduler.pauseTask(task.id)
      if (action === "delete") await scheduler.deleteTask(task.id)
      if (action === "transfer")
        await schedulerDb.mutateTask(task.id, () => ({
          status: "disabled",
          owner: {
            kind: "remote-host",
            hostId: "other",
            hostLabel: "Other",
            remoteItemId: task.id,
            operationId: "move",
            movedAt: Date.now(),
          },
        }))
      if (action === "reconfigure")
        await scheduler.updateTask(task.id, { trigger: { eventType: "different" } })
      hold.release()
      expect(await fire).toBe(0)
      expect(await schedulerDb.getTaskExecutions(task.id)).toHaveLength(0)
      expect(executor).not.toHaveBeenCalled()
    }
  )

  it("binds a cancellation to the running or queued task", async () => {
    const task = await scheduler.createTask({
      name: "queued",
      type: "test",
      trigger: { type: "event", eventType: "ready" },
      config: { overlapPolicy: "queue-all" },
    })
    const entered = latch(),
      hold = latch()
    registerTaskExecutor("test", async () => {
      entered.release()
      await hold.promise
      return { success: true }
    })
    const run = scheduler.runTaskNow(task.id)
    await entered.promise
    try {
      await scheduler.runTaskNow(task.id)
      const rows = await schedulerDb.getTaskExecutions(task.id)
      expect(rows).toHaveLength(2)
      for (const row of rows) {
        expect(await scheduler.cancelExecution(row.id, "other")).toEqual({
          cancelled: false,
          reason: "task-mismatch",
        })
      }
    } finally {
      hold.release()
      await run
    }
    await until(
      async () => (await schedulerDb.getTask(task.id))?.successCount === 2,
      "both accepted runs"
    )
  })

  describe("account changes", () => {
    async function activate(id: string) {
      const { activateAccountDatabase, activeDatabaseName } = await import("@/lib/db/schema")
      const { AccountContentCipher, activateAccountContentCipher } =
        await import("@/lib/accounts/content-cipher")
      activateAccountDatabase(id)
      activateAccountContentCipher(
        await AccountContentCipher.createForTesting(id, activeDatabaseName())
      )
    }
    afterEach(async () => {
      const { clearAccountDatabaseSelection } = await import("@/lib/db/schema")
      const { lockAccountContentCipher } = await import("@/lib/accounts/content-cipher")
      clearAccountDatabaseSelection()
      lockAccountContentCipher()
    })
    it.each(["arm", "undo"])(
      "T005 a create hook belongs to the account that started the %s",
      async (phase) => {
        const driver = timing()
        await restartScheduler(driver)
        const entered = latch()
        const hold = latch()
        const delay = async () => {
          entered.release()
          await hold.promise
        }
        if (phase === "arm") jest.spyOn(driver, "arm").mockImplementationOnce(delay)
        else {
          jest.spyOn(driver, "arm").mockImplementationOnce(() => {
            throw new Error("arm failed")
          })
          jest.spyOn(SchedulerDatabase.prototype, "deleteTask").mockImplementationOnce(async () => {
            await delay()
            throw new Error("undo interrupted")
          })
        }
        mockScheduledTaskCreate.mockClear()
        const create = scheduler.createTask(liveDraft())
        try {
          await entered.promise
          await activate(`create-hook-${phase}`)
        } finally {
          hold.release()
          if (phase === "arm") await create
          else await expect(create).rejects.toMatchObject({ code: "TASK_SAVED_NOT_SCHEDULED" })
        }
        expect(mockScheduledTaskCreate).not.toHaveBeenCalled()
      }
    )

    it.each(["setContactLease", "updateContactGuard"])(
      "T005 %s cannot write to a different account with the same migration",
      async (method) => {
        const task = liveDraft({
          provenance: { kind: "migration", at: 1, operationId: "op" },
          owner: {
            kind: "remote-host",
            hostId: "h",
            hostLabel: "Mac",
            remoteItemId: "t",
            operationId: "op",
            movedAt: 1,
          },
        })
        await schedulerDb.createTask(task)
        const write = holdCall("mutateTask", method)
        const update =
          method === "setContactLease"
            ? scheduler.setContactLease(task.id, "op", 60000)
            : scheduler.updateContactGuard(task.id, "op", () => ({
                windowMs: 60000,
                sentAt: 1,
                state: "pending",
              }))
        try {
          await write.entered
          await activate(`migration-${method}`)
          await schedulerDb.clearAll()
          await schedulerDb.createTask(task)
          write.release()
          await expect(update).resolves.toBeFalsy()
          const original = await schedulerDb.getTask(task.id)
          expect(original?.contactLease).toBeUndefined()
          expect(original?.owner).toEqual(task.owner)
        } finally {
          write.release()
          await schedulerDb.clearAll()
        }
      }
    )

    it.each(["switch", "stop", "replace"])(
      "T005 T007 lazy expiry does not follow a task ID after %s",
      async (change) => {
        const task = liveDraft({ endAt: new Date(Date.now() - 1000), definitionRevision: "a" })
        await schedulerDb.createTask(task)
        const onExpiry = jest.fn(async () => {})
        registerTaskExpiryHandler("test", onExpiry)
        const write = holdCall("mutateTask", "expireTask")
        const arming = scheduler.reconcileTimingAuthority()
        try {
          await write.entered
          if (change === "switch") {
            await activate("lazy-expiry-b")
            await schedulerDb.clearAll()
            await schedulerDb.createTask(task)
          } else if (change === "stop") {
            scheduler.stop()
          } else {
            await schedulerDb.deleteTask(task.id)
            await schedulerDb.createTask({ ...task, definitionRevision: "b" })
          }
          write.release()
          await arming
          expect((await schedulerDb.getTask(task.id))?.status).toBe("active")
          expect(onExpiry).not.toHaveBeenCalled()
        } finally {
          write.release()
          await arming
          await schedulerDb.clearAll()
        }
      }
    )

    it("T005 a stopped timing reconciliation cannot start another account's recovery", async () => {
      await scheduler.createTask(liveDraft())
      const read = holdCall("getTask", "reconcileTimingAuthority")
      const reconcile = scheduler.reconcileTimingAuthority()
      try {
        await read.entered
        scheduler.stop()
        await activate("timing-recovery-b")
        const recover = jest.spyOn(SchedulerDatabase.prototype, "listTasksWithPendingStarts")
        read.release()
        await reconcile
        expect(recover).not.toHaveBeenCalled()
      } finally {
        read.release()
        await reconcile
      }
    })

    it.each(
      (["slot", "retry", "queued"] as const).flatMap((kind) =>
        (["hasDispatchedExecution", "listTasksWithPendingStarts"] as const).map((method) => ({
          kind,
          method,
        }))
      )
    )(
      "T037 a $kind recovery held at $method cannot consume a new account’s pending start",
      async ({ kind, method }) => {
        const id = "same-run"
        const task = liveDraft({
          definitionRevision: "same",
          config: { ...draft().config, overlapPolicy: "queue-all" },
        })
        const start = recoveryStart(kind, id)
        const seed = async (marker: string) => {
          await schedulerDb.createTask({ ...task, payload: { marker } })
          await schedulerDb.addPendingStart(task.id, start)
        }
        await seed("A")
        const execution = jest.fn(async () => ({ success: true }))
        registerTaskExecutor("test", execution)
        const completed = method === "hasDispatchedExecution"
        const read = holdCall(
          method,
          "recover",
          completed
            ? async () => {
                await schedulerDb.createExecution({
                  id,
                  taskId: task.id,
                  taskType: task.type,
                  taskName: task.name,
                  status: "completed",
                  retryAttempt: 0,
                  startedAt: new Date(),
                  completedAt: new Date(),
                  logs: [],
                })
              }
            : undefined
        )
        const startup = restartScheduler()
        try {
          await read.entered
          if (completed) scheduler.stop()
          await activate("recovery-" + kind + "-" + method)
          await schedulerDb.clearAll()
          await seed("B")
          const before = await rawPendingStarts(task.id)
          expect(before).toBeDefined()
          read.release()
          await startup
          await settle(40)
          expect(execution).not.toHaveBeenCalled()
          expect(await rawPendingStarts(task.id)).toEqual(before)
        } finally {
          read.release()
          await startup
          scheduler.stop()
          await schedulerDb.clearAll()
        }
      }
    )

    it("cancels a create held on workspace resolution", async () => {
      await activate("create-a")
      const entered = latch(),
        hold = latch()
      jest.mocked(resolveTaskWorkspace).mockImplementationOnce(async () => {
        entered.release()
        await hold.promise
        return undefined
      })
      const creating = scheduler.createTask({
        id: "a",
        type: "test",
        name: "from A",
        trigger: { type: "interval", intervalMs: 60_000 },
        createdBy: { kind: "user", sessionId: "from-a" },
      })
      await entered.promise
      scheduler.stop()
      await activate("create-b")
      hold.release()
      await expect(creating).rejects.toThrow()
      expect(await schedulerDb.getAllTasks()).toEqual([])
    })
    it("keeps event inputs in the account that accepted the event", async () => {
      await activate("event-a")
      const entered = latch(),
        hold = latch()
      registerEventFireGate("test", async () => {
        entered.release()
        await hold.promise
        return { fire: true }
      })
      const executor = jest.fn(async () => ({ success: true }))
      registerTaskExecutor("test", executor)
      await schedulerDb.createTask(liveDraft({ trigger: { type: "event", eventType: "test" } }))
      const firing = scheduler.fireEventTasks("test")
      await entered.promise
      scheduler.stop()
      await activate("event-b")
      hold.release()
      expect(await firing).toBe(0)
      expect(await schedulerDb.getRecentExecutions()).toEqual([])
      expect(executor).not.toHaveBeenCalled()
    })
    it("does not delete the same id in a new database", async () => {
      await activate("delete-a")
      await schedulerDb.createTask(liveDraft())
      const read = holdCall("getTask", "removeTask")
      const deleting = scheduler.deleteTask("audit-task")
      await read.entered
      scheduler.stop()
      await activate("delete-b")
      await schedulerDb.createTask(liveDraft({ name: "B" }))
      read.release()
      expect(await deleting).toBe(false)
      expect((await schedulerDb.getTask("audit-task"))?.name).toBe("B")
    })
    it("does not split one import between accounts", async () => {
      await activate("merge-a")
      const tasks = Array.from({ length: 60 }, (_, i) => liveDraft({ id: "row-" + i }))
      const result = scheduler.importTasks({ version: 1, tasks })
      scheduler.stop()
      await activate("merge-b")
      expect((await result).imported).toBe(0)
      expect(await schedulerDb.getAllTasks()).toEqual([])
    })
  })
})

describe("shared execution ownership", () => {
  it("only the current claimant can cross the dispatch boundary after handoff", async () => {
    const clock = controlledTiming()
    await restartScheduler(clock.driver)
    const first = latch(),
      hold = latch()
    jest.mocked(notifyTaskEvent).mockImplementationOnce(async () => {
      first.release()
      await hold.promise
    })
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", executor)
    const runAt = new Date(Date.now() + 50)
    const task = await scheduler.createTask({
      name: "handoff",
      type: "test",
      trigger: { type: "once", runAt },
      notification: { onStart: true },
      config: { runMissedOnStartup: true, catchupWindowMs: 60_000, maxRetries: 0 },
    })
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: runAt })
    clock.fire(task.id, runAt.getTime())
    await first.promise
    const peer = createTaskScheduler(timing())
    try {
      await peer.initialize()
      await until(
        async () => (await schedulerDb.getTask(task.id))?.successCount === 1,
        "new owner dispatch"
      )
      hold.release()
      await until(() => scheduler.getActiveWorkCount() === 0, "old owner stopped")
      expect(executor).toHaveBeenCalledTimes(1)
      expect((await schedulerDb.getTask(task.id))?.successCount).toBe(1)
      expect(await schedulerDb.getTaskExecutions(task.id)).toMatchObject([{ status: "completed" }])
    } finally {
      hold.release()
      peer.stop()
    }
  })

  it.each([true, false])(
    "never interrupts a peer's live row on startup or sweep, follower = %s",
    async (follower) => {
      const task = liveDraft()
      await schedulerDb.createTask(task)
      const entered = latch(),
        hold = latch()
      const executor = jest.fn(async () => {
        entered.release()
        await hold.promise
        return { success: true }
      })
      registerTaskExecutor("test", executor)
      const first = scheduler.runTaskNow(task.id)
      await entered.promise
      const peer = createTaskScheduler(
        follower
          ? ({
              ...timing(),
              supportsLeaderElection: true,
              isLeader: () => false,
              onLeaderChange: () => () => {},
            } as import("@/types/scheduler").LeaderAwareTimingDriver)
          : timing()
      )
      try {
        await peer.initialize()
        const check = () =>
          (peer as unknown as CorePort & { checkMissedTasks(): Promise<void> }).checkMissedTasks()
        await check()
        await check()
        expect((await schedulerDb.getTaskExecutions(task.id))[0].status).toBe("running")
        expect(await peer.runTaskNow(task.id)).toMatchObject({
          status: "skipped",
          terminalReason: "overlap-skipped",
        })
        expect(executor).toHaveBeenCalledTimes(1)
      } finally {
        hold.release()
        await first
        peer.stop()
      }
    }
  )

  it("shares a host cap and wakes the other instance's queue on release", async () => {
    mockPolicy.maxConcurrentExecutions = 1
    await restartScheduler()
    const peer = createTaskScheduler(timing())
    await peer.initialize()
    const entered = latch(),
      hold = latch()
    const a = liveDraft({ id: "a" })
    const b = liveDraft({ id: "b", config: { ...a.config, overlapPolicy: "queue-all" } })
    await schedulerDb.createTask(a)
    await schedulerDb.createTask(b)
    const calls: string[] = []
    registerTaskExecutor("test", async (task) => {
      calls.push(task.id)
      if (task.id === "a") {
        entered.release()
        await hold.promise
      }
      return { success: true }
    })
    const running = scheduler.runTaskNow("a")
    try {
      await entered.promise
      const queued = await peer.runTaskNow("b")
      expect(queued?.status).toBe("pending")
      expect(calls).toEqual(["a"])
      hold.release()
      await running
      await until(
        async () => (await schedulerDb.getExecution(queued!.id))?.status === "completed",
        "host cap released"
      )
      expect(calls).toEqual(["a", "b"])
    } finally {
      hold.release()
      await running
      peer.stop()
    }
  })

  it("discards an in-memory start cancelled by another scheduler", async () => {
    const peer = createTaskScheduler(timing())
    await peer.initialize()
    const task = liveDraft({ config: { ...draft().config, overlapPolicy: "queue-all" } })
    await schedulerDb.createTask(task)
    const entered = latch(),
      hold = latch()
    const executor = jest.fn(async () => {
      entered.release()
      await hold.promise
      return { success: true }
    })
    registerTaskExecutor("test", executor)
    const first = scheduler.runTaskNow(task.id)
    try {
      await entered.promise
      const queued = await scheduler.runTaskNow(task.id)
      await peer.pauseTask(task.id)
      await until(
        async () => (await schedulerDb.getExecution(queued!.id))?.status === "cancelled",
        "pending withdrawn"
      )
      hold.release()
      await first
      await settle(40)
      expect(await schedulerDb.getExecution(queued!.id)).toMatchObject({ status: "cancelled" })
      expect((await schedulerDb.getTask(task.id))?.failureCount).toBe(0)
      expect(executor).toHaveBeenCalledTimes(1)
    } finally {
      hold.release()
      await first
      peer.stop()
    }
  })

  it("holds the slot until an executor ignoring cancellation exits", async () => {
    const peer = createTaskScheduler(timing())
    await peer.initialize()
    const task = liveDraft()
    await schedulerDb.createTask(task)
    const entered = latch(),
      hold = latch()
    let calls = 0
    registerTaskExecutor("test", async () => {
      if (++calls === 1) {
        entered.release()
        await hold.promise
      }
      return { success: true }
    })
    const first = scheduler.runTaskNow(task.id)
    try {
      await entered.promise
      const [row] = await schedulerDb.getTaskExecutions(task.id)
      await scheduler.cancelExecution(row.id)
      expect((await first)?.status).toBe("cancelled")
      expect((await peer.runTaskNow(task.id))?.status).toBe("skipped")
      expect(calls).toBe(1)
      hold.release()
      await until(
        async () => (await schedulerDb.listLiveTaskExecutionIds(task.id)).length === 0,
        "executor exited"
      )
      expect((await peer.runTaskNow(task.id))?.status).toBe("completed")
    } finally {
      hold.release()
      await first
      peer.stop()
    }
  })
})

describe("scheduler cascades", () => {
  const event = (id: string, overrides: Partial<ScheduledTask> = {}) =>
    liveDraft({ id, trigger: { type: "event", eventType: id }, nextRunAt: undefined, ...overrides })

  it("separates completion from custom events and retains the ancestry across event hops", async () => {
    const emitter = jest.mocked(emitSchedulerEvent)
    emitter.mockImplementation((type, data, source, lineage) =>
      scheduler.triggerEventTask(type, source, data, lineage)
    )
    const observed: string[] = []
    registerTaskExecutor("test", async (task) => {
      observed.push(task.id)
      return { success: observed.length < 6 }
    })
    try {
      await schedulerDb.createTask(event("custom"))
      await schedulerDb.createTask(
        event("listener", {
          trigger: { type: "event", eventType: "task:completed", eventSource: "custom" },
        })
      )
      await scheduler.runTaskNow("custom")
      await until(() => observed.length >= 2, "listener")
      await settle(40)
      expect(observed).toEqual(["custom", "listener"])
      expect(emitter).toHaveBeenCalledWith(
        "task:completed",
        expect.objectContaining({ taskId: "custom", rootExecutionId: expect.any(String) }),
        "custom",
        ["custom"]
      )
    } finally {
      emitter.mockImplementation(async () => {})
    }
  })

  it("rejects mixed dependency cycles when writing and contains legacy cycles at runtime", async () => {
    await scheduler.createTask(event("a"))
    await scheduler.createTask(
      event("b", { trigger: { type: "event", eventType: "b", dependsOn: ["a"] } })
    )
    await expect(scheduler.updateTask("b", { onFailureTaskIds: ["a"] })).rejects.toThrow(/cycle/i)
    expect((await scheduler.getTask("b"))?.onFailureTaskIds).toBeUndefined()
    await getDb().scheduledTasks.update("a", { onSuccessTaskIds: JSON.stringify(["b"]) })
    await getDb().scheduledTasks.update("b", {
      trigger: JSON.stringify({ type: "event", eventType: "b" }),
      onSuccessTaskIds: JSON.stringify(["a"]),
    })
    const calls: string[] = []
    registerTaskExecutor("test", async (task) => {
      calls.push(task.id)
      return { success: calls.length < 6 }
    })
    await scheduler.runTaskNow("a")
    await until(() => calls.length === 2, "first fan-out")
    await settle(60)
    expect(calls).toEqual(["a", "b"])
  })

  it("consumes each parent's success at most once on automatic starts across restart", async () => {
    const calls: string[] = []
    registerTaskExecutor("test", async (task) => {
      calls.push(task.id)
      return { success: true }
    })
    for (const id of ["a", "b"]) await schedulerDb.createTask(event(id))
    await schedulerDb.createTask(
      event("c", { trigger: { type: "event", eventType: "c", dependsOn: ["a", "b"] } })
    )
    await scheduler.fireEventTasks("c")
    await until(
      async () => Boolean((await schedulerDb.getTaskExecutions("c"))[0]?.completedAt),
      "dependency gate"
    )
    expect(calls).toEqual([])
    expect((await schedulerDb.getTaskExecutions("c"))[0]).toMatchObject({
      status: "skipped",
      terminalReason: "dependencies-unmet",
    })
    for (const count of [1, 2]) {
      await scheduler.runTaskNow("a")
      await settle(30)
      expect(calls.filter((id) => id === "c")).toHaveLength(count - 1)
      await scheduler.runTaskNow("b")
      await until(
        async () => (await schedulerDb.getTask("c"))?.successCount === count,
        "fresh success of each parent"
      )
      await restartScheduler()
    }
    expect(calls).toEqual(["a", "b", "c", "a", "b", "c"])
  })

  it("atomically reserves the last event run even when concurrent starts are allowed", async () => {
    const entered = latch(),
      hold = latch()
    const executor = jest.fn(async () => {
      entered.release()
      await hold.promise
      return { success: true }
    })
    registerTaskExecutor("test", executor)
    await schedulerDb.createTask(
      event("once", { config: { ...draft().config, overlapPolicy: "allow", maxRuns: 1 } })
    )
    await Promise.all([scheduler.fireEventTasks("once"), scheduler.fireEventTasks("once")])
    await entered.promise
    await settle(30)
    hold.release()
    await until(() => scheduler.getActiveWorkCount() === 0, "concurrent execution")
    expect(executor).toHaveBeenCalledTimes(1)
    expect(await scheduler.getTask("once")).toMatchObject({ runCount: 1, successCount: 1 })
  })
})

// O19, O24 / ADR-0288 §9: what follows a run hears how it ended, once, and not
// before a person decided about work that needs them.
describe("what follows a run", () => {
  const listener = (id: string, trigger: Partial<ScheduledTask["trigger"]> = {}) =>
    liveDraft({
      id,
      nextRunAt: undefined,
      trigger: { type: "event", eventType: "task:completed", eventSource: "source", ...trigger },
    })
  const source = (overrides: Partial<ScheduledTask> = {}) =>
    liveDraft({
      id: "source",
      nextRunAt: undefined,
      trigger: { type: "event", eventType: "custom" },
      ...overrides,
    })
  const verdict = (executionId: string, outcome: "accepted" | "ended" | "rework") =>
    getDb().agentTaskAttempts.put({
      id: `attempt-${executionId}`,
      taskId: "card",
      attempt: 1,
      schedulerExecutionId: executionId,
      verdict: { outcome, at: 1 },
    } as never)
  /** Every task that ran, in order. The source answers with `result`. */
  const watch = (result: (execution: TaskExecution) => Promise<TaskExecutorResult>) => {
    const ran: string[] = []
    registerTaskExecutor("test", async (task, execution) => {
      ran.push(task.id)
      return task.id === "source" ? result(execution) : { success: true }
    })
    return ran
  }

  beforeEach(() => {
    jest
      .mocked(emitSchedulerEvent)
      .mockImplementation((type, data, from, lineage) =>
        scheduler.triggerEventTask(type, from, data, lineage)
      )
    jest.mocked(dispatchScheduledTaskSettled).mockClear()
  })
  afterEach(async () => {
    jest.mocked(emitSchedulerEvent).mockImplementation(async () => {})
    await getDb().agentTaskAttempts.clear()
    await getDb().chatGoals.clear()
  })

  it.each([
    ["success", { success: true }, ["by-default", "on-success"]],
    ["failure", { success: false, error: "no" }, ["on-failure"]],
    [
      "cancelled",
      { success: false, error: "stopped", terminalReason: "user-cancelled" },
      ["on-cancelled"],
    ],
  ] as const)("starts only the tasks that asked for %s", async (_outcome, result, expected) => {
    await schedulerDb.createTask(source())
    await schedulerDb.createTask(listener("by-default"))
    for (const outcome of ["success", "failure", "cancelled"] as const)
      await schedulerDb.createTask(listener(`on-${outcome}`, { outcomes: [outcome] }))
    const ran = watch(async () => result)
    await scheduler.runTaskNow("source")
    await until(() => ran.length > expected.length, "the listeners")
    await settle(40)
    expect(ran.slice(1).sort()).toEqual([...expected])
  })

  it.each(["skip", "allow"] as const)(
    "does not let a goal start itself again, with overlapPolicy %s",
    async (overlapPolicy) =>
      withCompletionBridge(async () => {
        const config = { ...draft().config, overlapPolicy }
        await schedulerDb.createTask({
          ...listener("goal", {
            eventType: "goal:completed",
            eventSource: undefined,
            outcomes: ["success", "failure", "cancelled"],
          }),
          config,
        })
        await schedulerDb.createTask(
          listener("after-goal", { eventType: "goal:completed", eventSource: undefined })
        )
        const ran: string[] = []
        registerTaskExecutor("test", async (task, execution) => {
          ran.push(task.id)
          // The goal tells its own end, with the chain its scheduled run gave it.
          if (task.id === "goal") {
            await emitRunCompleted({
              type: "goal:completed",
              runId: `goal-${ran.length}`,
              outcome: "success",
              source: "goal",
              cause: execution.cause,
            })
          }
          return { success: true }
        })
        await scheduler.runTaskNow("goal")
        await until(() => ran.length >= 2, "the other listener")
        await settle(80)
        expect(ran).toEqual(["goal", "after-goal"])
      })
  )

  it("starts a task once for a Squad run it follows in two ways, and is told of twice", async () =>
    withCompletionBridge(async () => {
      await schedulerDb.createTask(source({ onSuccessTaskIds: ["next"] }))
      await schedulerDb.createTask({
        ...listener("next", { eventType: "agent-team:completed", eventSource: undefined }),
        config: { ...draft().config, overlapPolicy: "allow" },
      })
      const ran: string[] = []
      registerTaskExecutor("test", async (task, execution) => {
        ran.push(task.id)
        if (task.id === "source") {
          const end = {
            type: "agent-team:completed",
            runId: "squad-1",
            outcome: "success",
            source: "agent-team",
            cause: execution.cause,
          } as const
          // The run ends, and the issue it is for records it.
          await emitRunCompleted(end)
          await emitRunCompleted(end)
        }
        return { success: true }
      })
      await scheduler.runTaskNow("source")
      await until(() => ran.length >= 2, "the task that follows")
      await settle(80)
      expect(ran).toEqual(["source", "next"])
    }))

  it("does not ask an event that tells no outcome for one", async () => {
    await schedulerDb.createTask(
      listener("on-custom", { eventType: "custom", eventSource: undefined })
    )
    await schedulerDb.createTask(
      listener("on-sync", { eventType: "sync:failed", eventSource: undefined })
    )
    const ran = watch(async () => ({ success: true }))
    // A custom event may use the word for a purpose of its own.
    await scheduler.triggerEventTask("custom", undefined, { outcome: "failure" })
    await scheduler.triggerEventTask("sync:failed")
    await until(() => ran.length === 2, "both listeners")
    expect(ran.sort()).toEqual(["on-custom", "on-sync"])
  })

  const waiting = async () => {
    await schedulerDb.createTask(
      source({ onSuccessTaskIds: ["linked"], onFailureTaskIds: ["remedy"] })
    )
    for (const id of ["linked", "remedy"])
      await schedulerDb.createTask(source({ id, trigger: { type: "event", eventType: id } }))
    await schedulerDb.createTask(listener("heard"))
    await schedulerDb.createTask(listener("alarm", { outcomes: ["failure"] }))
  }

  it("holds everything until the result is accepted, then tells it once", async () => {
    await waiting()
    const ran = watch(async () => ({ success: true, acceptance: "pending" }))
    const run = (await scheduler.runTaskNow("source"))!
    await settle(40)
    expect(ran).toEqual(["source"])
    expect(dispatchScheduledTaskSettled).not.toHaveBeenCalled()
    expect(await schedulerDb.getExecution(run.id)).toMatchObject({ acceptance: "pending" })
    // Nobody decided yet, so asking changes nothing.
    expect(await scheduler.settleAcceptance(run.id)).toBe(false)

    await verdict(run.id, "accepted")
    expect(
      await Promise.all([scheduler.settleAcceptance(run.id), scheduler.settleAcceptance(run.id)])
    ).toEqual(expect.arrayContaining([true, false]))
    await until(() => ran.length === 3, "what follows")
    expect(await scheduler.settleAcceptance(run.id)).toBe(false)
    await settle(40)
    expect(ran.slice(1).sort()).toEqual(["heard", "linked"])
    expect(await schedulerDb.getExecution(run.id)).toMatchObject({
      acceptance: "accepted",
      status: "completed",
    })
    const told = jest
      .mocked(dispatchScheduledTaskSettled)
      .mock.calls.filter(([task]) => task.id === "source")
    expect(told).toEqual([[expect.anything(), expect.objectContaining({ status: "completed" })]])
  })

  it("treats a rejected result as a failure for what follows", async () => {
    await waiting()
    const ran = watch(async () => ({ success: true, acceptance: "pending" }))
    const run = (await scheduler.runTaskNow("source"))!
    await verdict(run.id, "ended")
    await scheduler.settleAcceptance(run.id)
    await until(() => ran.length === 3, "what follows")
    await settle(40)
    expect(ran.slice(1).sort()).toEqual(["alarm", "remedy"])
    expect(dispatchScheduledTaskSettled).toHaveBeenCalledWith(
      expect.objectContaining({ id: "source" }),
      expect.objectContaining({ status: "failed", terminalReason: "result-rejected" })
    )
    // The run itself did finish.
    expect(await schedulerDb.getExecution(run.id)).toMatchObject({
      acceptance: "rejected",
      status: "completed",
    })
  })

  it("tells nothing of work sent back for another attempt", async () => {
    await waiting()
    const ran = watch(async () => ({ success: true, acceptance: "pending" }))
    const run = (await scheduler.runTaskNow("source"))!
    await verdict(run.id, "rework")
    await scheduler.settleAcceptance(run.id)
    await settle(60)
    expect(await schedulerDb.getExecution(run.id)).toMatchObject({ acceptance: "rejected" })
    expect(ran).toEqual(["source"])
    expect(dispatchScheduledTaskSettled).not.toHaveBeenCalled()
  })

  it("hears a verdict that was given before the run was settled", async () => {
    await waiting()
    const ran = watch(async (execution) => {
      await verdict(execution.id, "accepted")
      return { success: true, acceptance: "pending" }
    })
    await scheduler.runTaskNow("source")
    await until(() => ran.length === 3, "what follows")
    expect(ran.slice(1).sort()).toEqual(["heard", "linked"])
  })

  it("hears a verdict that was given while no scheduler ran", async () => {
    await waiting()
    const ran = watch(async () => ({ success: true, acceptance: "pending" }))
    const run = (await scheduler.runTaskNow("source"))!
    await settle(40)
    scheduler.stop()
    await verdict(run.id, "accepted")
    await restartScheduler()
    await scheduler.settleAcceptances()
    await until(() => ran.length === 3, "what follows")
    await scheduler.settleAcceptances()
    await settle(40)
    expect(ran.slice(1).sort()).toEqual(["heard", "linked"])
  })

  it("does not take a result that waits for a person as a dependency", async () => {
    await schedulerDb.createTask(source())
    await schedulerDb.createTask(
      source({ id: "after", trigger: { type: "event", eventType: "after", dependsOn: ["source"] } })
    )
    const ran = watch(async () => ({ success: true, acceptance: "pending" }))
    const run = (await scheduler.runTaskNow("source"))!
    await scheduler.fireEventTasks("after")
    await until(
      async () => (await schedulerDb.getTaskExecutions("after")).length > 0,
      "the refusal"
    )
    expect(ran).toEqual(["source"])
    await verdict(run.id, "accepted")
    await scheduler.settleAcceptance(run.id)
    await until(() => ran.length === 2, "the dependent task")
    expect(ran).toEqual(["source", "after"])
  })

  it("completes the run of a goal once a person accepts the goal", async () => {
    await waiting()
    const goal = (status: string) => getDb().chatGoals.put({ id: "goal-1", status } as never)
    await goal("awaiting_acceptance")
    const ran = watch(async () => ({
      success: false,
      error: "The goal waits for a person",
      output: { goalId: "goal-1", awaitingAcceptance: true },
      acceptance: "pending",
      retryable: false,
    }))
    const run = (await scheduler.runTaskNow("source"))!
    await settle(40)
    // Waiting is no failure: "on failure" has nothing to do yet.
    expect(ran).toEqual(["source"])
    await goal("active")
    expect(await scheduler.settleAcceptance(run.id)).toBe(false)
    await goal("completed")
    expect(await scheduler.settleAcceptance(run.id)).toBe(true)
    await until(() => ran.length === 3, "what follows")
    expect(ran.slice(1).sort()).toEqual(["heard", "linked"])
    expect(await schedulerDb.getExecution(run.id)).toMatchObject({
      status: "completed",
      acceptance: "accepted",
      error: undefined,
    })
    expect((await schedulerDb.getTask("source"))?.lastTerminalReason).toBe("completed")
  })
})

// O29 / ADR-0288 §11
describe("who gets the next free slot", () => {
  const started: string[] = []
  // Agent tasks need the desktop app.
  const desktop = globalThis as { window?: unknown; __TAURI_INTERNALS__?: unknown }
  const noWindow = desktop.window === undefined
  const card = async (id: string, priority: "low" | "normal" | "high" | "critical") => {
    await getDb().agentTasks.put({ id: `card-${id}`, priority } as never)
    await schedulerDb.createTask(
      liveDraft({
        id,
        type: "agent",
        payload: { prompt: "x", agentTaskId: `card-${id}` },
        config: { ...draft().config, overlapPolicy: "skip" },
      })
    )
  }
  let busy: ReturnType<typeof latch>
  let running: Promise<unknown>

  beforeEach(async () => {
    started.length = 0
    busy = latch()
    const entered = latch()
    const execute = async (task: ScheduledTask) => {
      if (task.id === "busy") {
        entered.release()
        await busy.promise
      } else started.push(task.id)
      return { success: true }
    }
    registerTaskExecutor("test", execute)
    registerTaskExecutor("agent", execute)
    if (noWindow) desktop.window = globalThis
    ;(desktop.window as typeof desktop).__TAURI_INTERNALS__ = {}
    mockPolicy.maxConcurrentExecutions = 1
    await restartScheduler()
    await schedulerDb.createTask(liveDraft({ id: "busy" }))
    running = scheduler.runTaskNow("busy")
    await entered.promise
  })
  afterEach(async () => {
    busy.release()
    await running
    unregisterTaskExecutor("agent")
    delete (desktop.window as typeof desktop).__TAURI_INTERNALS__
    if (noWindow) delete desktop.window
    await getDb().agentTasks.clear()
  })

  it("lets a card wait instead of dropping its start, and starts the urgent one first", async () => {
    for (const [id, priority] of [
      ["low", "low"],
      ["first", "normal"],
      ["critical", "critical"],
      ["second", "normal"],
    ] as const) {
      await card(id, priority)
      expect(await scheduler.runTaskNow(id)).toMatchObject({ status: "pending" })
      await settle(3)
    }
    // Another task without a priority counts as normal, and comes after the two before it.
    await schedulerDb.createTask(
      liveDraft({ id: "plain", config: { ...draft().config, overlapPolicy: "queue-one" } })
    )
    await scheduler.runTaskNow("plain")
    expect(started).toEqual([])

    busy.release()
    await until(() => started.length === 5, "every start")
    expect(started).toEqual(["critical", "first", "second", "plain", "low"])
  })

  it("reads the priority a card has when the slot is free", async () => {
    await card("a", "high")
    await card("b", "low")
    await scheduler.runTaskNow("a")
    await scheduler.runTaskNow("b")
    await getDb().agentTasks.update("card-b", { priority: "critical" })
    busy.release()
    await until(() => started.length === 2, "both starts")
    expect(started).toEqual(["b", "a"])
  })

  it("starts what waited long before newer, more urgent work", async () => {
    await card("old", "low")
    await card("new", "high")
    await scheduler.runTaskNow("old")
    await scheduler.runTaskNow("new")
    const queues = (scheduler as unknown as { queues: Map<string, { queuedAt: Date }[]> }).queues
    queues.get("old")![0]!.queuedAt = new Date(Date.now() - 3 * 30 * 60_000)
    busy.release()
    await until(() => started.length === 2, "both starts")
    expect(started).toEqual(["old", "new"])
  })

  it("keeps one start of a card, in its place, and gives it up on request", async () => {
    await card("a", "normal")
    const waiting = (await scheduler.runTaskNow("a"))!
    expect(await schedulerDb.getWaitingStarts(["a", "busy"])).toEqual(new Map([["a", waiting.id]]))
    expect(await scheduler.runTaskNow("a")).toMatchObject({
      status: "skipped",
      terminalReason: "overlap-skipped",
    })
    expect((await schedulerDb.getWaitingStarts(["a"])).get("a")).toBe(waiting.id)

    expect(await scheduler.cancelExecution(waiting.id, "a")).toMatchObject({ cancelled: true })
    expect((await schedulerDb.getWaitingStarts(["a"])).size).toBe(0)
    busy.release()
    await settle(60)
    expect(started).toEqual([])
  })

  it("still drops a start of an ordinary task that is set to skip", async () => {
    await schedulerDb.createTask(
      liveDraft({ id: "plain", config: { ...draft().config, overlapPolicy: "skip" } })
    )
    expect(await scheduler.runTaskNow("plain")).toMatchObject({
      status: "skipped",
      terminalReason: "concurrency-blocked",
    })
  })
})

describe("run conditions (ADR-0288 §16)", () => {
  const SLOT_MS = 60_000
  let ran: string[]
  let branch: string
  let clock: ReturnType<typeof controlledTiming>
  let outcome: TaskExecutorResult

  /** The reader against a branch that only moves forward. */
  const readBranch = async (_projectId: string, seen?: string) => ({
    head: branch,
    fresh: seen !== branch,
  })
  const conditional = (overrides: Partial<ScheduledTask> = {}) =>
    scheduler.createTask(
      liveDraft({
        projectId: "ws",
        trigger: { type: "interval", intervalMs: SLOT_MS },
        ...overrides,
        config: {
          ...draft().config,
          conditions: [{ kind: "new-commits" }],
          ...overrides.config,
        },
      })
    )
  const history = (id = "audit-task") => schedulerDb.getTaskExecutions(id)
  /** Fire the task's armed slot and wait for its row. */
  const fire = async (id = "audit-task") => {
    const task = (await schedulerDb.getTask(id))!
    const before = (await history(id)).length
    jest.setSystemTime(task.nextRunAt!)
    clock.fire(id, task.nextRunAt!.getTime())
    await until(async () => {
      const rows = await history(id)
      return rows.length > before && rows.every((row) => row.completedAt)
    }, "the slot")
    await until(() => scheduler.getActiveWorkCount() === 0, "the slot's work")
    return (await history(id))[0]!
  }

  beforeEach(async () => {
    ran = []
    branch = "c1"
    outcome = { success: true }
    mockNewCommits.mockReset().mockImplementation(readBranch)
    mockMatchingIssues.mockReset().mockResolvedValue(true)
    jest.mocked(notifyTaskEvent).mockClear()
    registerTaskExecutor("test", async (task) => {
      ran.push(task.id)
      return outcome
    })
    clock = controlledTiming()
    await restartScheduler(clock.driver)
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: new Date() })
  })

  it("skips without running, says why, and gives the run back", async () => {
    await conditional({ config: { ...draft().config, maxRuns: 2 } })
    // The first has nothing to compare with.
    expect(await fire()).toMatchObject({ status: "completed", observedCommit: "c1" })
    expect(await fire()).toMatchObject({
      status: "skipped",
      terminalReason: "no-new-commits",
      logs: [expect.objectContaining({ message: expect.stringContaining("c1") })],
    })
    expect(ran).toHaveLength(1)
    const waiting = (await schedulerDb.getTask("audit-task"))!
    expect(waiting).toMatchObject({ status: "active", runCount: 1, successCount: 1 })
    expect(waiting.nextRunAt!.getTime()).toBe(Date.now() + SLOT_MS)

    branch = "c2"
    expect(await fire()).toMatchObject({ status: "completed", observedCommit: "c2" })
    expect(await schedulerDb.getTask("audit-task")).toMatchObject({
      conditionState: { seenCommit: "c2" },
      runCount: 2,
    })
  })

  it("keeps asking about the same commits until a run succeeds", async () => {
    outcome = { success: false, error: "no" }
    await conditional()
    expect(await fire()).toMatchObject({ status: "failed" })
    expect((await schedulerDb.getTask("audit-task"))?.conditionState).toBeUndefined()
    outcome = { success: true }
    expect(await fire()).toMatchObject({ status: "completed" })
    expect(ran).toHaveLength(2)
  })

  it("lets a person start it regardless, and remembers what that run saw", async () => {
    await conditional()
    await fire()
    expect(await scheduler.runTaskNow("audit-task")).toMatchObject({ status: "completed" })
    branch = "c2"
    expect(await scheduler.runTaskNow("audit-task")).toMatchObject({ status: "completed" })
    expect(await fire()).toMatchObject({ terminalReason: "no-new-commits" })
    expect(ran).toHaveLength(3)
  })

  it("lets a retry go on with work it has begun", async () => {
    outcome = { success: false, error: "no" }
    mockNewCommits.mockResolvedValueOnce({ head: "c1", fresh: true })
    mockNewCommits.mockResolvedValue({ head: "c1", fresh: false })
    await conditional({ config: { ...draft().config, maxRetries: 1, retryDelay: 1 } })
    const task = (await schedulerDb.getTask("audit-task"))!
    jest.setSystemTime(task.nextRunAt!)
    clock.fire(task.id, task.nextRunAt!.getTime())
    let failed: TaskExecution | undefined
    await until(async () => {
      failed = (await history()).find((row) => row.terminalReason === "retry-scheduled")
      return failed !== undefined && scheduler.getActiveWorkCount() === 0
    }, "the failed attempt")
    outcome = { success: true }
    jest.setSystemTime(Date.now() + 1_000)
    clock.fire("retry:" + task.id, failed!.retryScheduledAt!.getTime())
    await until(
      async () => (await history()).some((row) => row.status === "completed"),
      "the retry"
    )
    expect(ran).toHaveLength(2)
  })

  it("tells apart what it could not read, and says so once after the third time", async () => {
    await conditional()
    mockNewCommits.mockRejectedValue(new Error("not a repository"))
    for (let start = 1; start <= 4; start++) {
      expect(await fire()).toMatchObject({ status: "skipped", terminalReason: "condition-unknown" })
      expect((await schedulerDb.getTask("audit-task"))?.conditionState).toEqual({
        undecided: start,
      })
    }
    const notices = () =>
      jest
        .mocked(notifyTaskEvent)
        .mock.calls.filter(([, , kind]) => kind === "conditions-unreadable")
    expect(notices()).toHaveLength(1)
    expect(ran).toEqual([])

    // One readable answer, and a new fault is a new one.
    mockNewCommits.mockImplementation(readBranch)
    await fire()
    expect((await schedulerDb.getTask("audit-task"))?.conditionState).toEqual({ seenCommit: "c1" })
    mockNewCommits.mockRejectedValue(new Error("locked"))
    for (let start = 0; start < 3; start++) await fire()
    expect(notices()).toHaveLength(2)
    expect((await schedulerDb.getTask("audit-task"))?.conditionState).toEqual({
      seenCommit: "c1",
      undecided: 3,
    })
    // An unchanged branch is an answer too.
    mockNewCommits.mockImplementation(readBranch)
    expect(await fire()).toMatchObject({ terminalReason: "no-new-commits" })
    expect((await schedulerDb.getTask("audit-task"))?.conditionState).toEqual({ seenCommit: "c1" })
  })

  it("ends a one-off whose condition did not hold instead of asking again", async () => {
    mockMatchingIssues.mockResolvedValue(false)
    const runAt = new Date(Date.now() + SLOT_MS)
    await conditional({
      trigger: { type: "once", runAt },
      nextRunAt: runAt,
      config: {
        ...draft().config,
        conditions: [{ kind: "matching-issues", viewId: "assigned" }],
      },
    })
    expect(await fire()).toMatchObject({ status: "skipped", terminalReason: "no-matching-issues" })
    await until(
      async () => (await schedulerDb.getTask("audit-task"))?.status === "expired",
      "the one-off's end"
    )
    expect(await schedulerDb.getTask("audit-task")).toMatchObject({
      lastTerminalReason: "no-matching-issues",
      runCount: 0,
    })
    expect(await history()).toHaveLength(1)
    expect(mockMatchingIssues).toHaveBeenCalledWith("ws", {
      kind: "matching-issues",
      viewId: "assigned",
    })
  })

  it("does not stop a run for one that has nothing to do", async () => {
    const entered = latch()
    const go = latch()
    let stopped = false
    registerTaskExecutor("test", async (_task, _execution, signal) => {
      signal.addEventListener("abort", () => {
        stopped = true
      })
      entered.release()
      await go.promise
      return { success: true }
    })
    await conditional({ config: { ...draft().config, overlapPolicy: "cancel-previous" } })
    const running = scheduler.runTaskNow("audit-task")
    await entered.promise
    mockNewCommits.mockResolvedValue({ head: "c1", fresh: false })
    const task = (await schedulerDb.getTask("audit-task"))!
    jest.setSystemTime(task.nextRunAt!)
    clock.fire(task.id, task.nextRunAt!.getTime())
    await until(
      async () => (await history()).some((row) => row.terminalReason === "no-new-commits"),
      "the skipped slot"
    )
    expect(stopped).toBe(false)
    go.release()
    await running
  })

  it("asks a start that waited again when its turn comes", async () => {
    const entered = latch()
    const go = latch()
    registerTaskExecutor("test", async (task) => {
      ran.push(task.id)
      if (ran.length === 1) {
        entered.release()
        await go.promise
      }
      return { success: true }
    })
    await conditional({ config: { ...draft().config, overlapPolicy: "queue-one" } })
    const running = scheduler.runTaskNow("audit-task")
    await entered.promise
    const task = (await schedulerDb.getTask("audit-task"))!
    jest.setSystemTime(task.nextRunAt!)
    clock.fire(task.id, task.nextRunAt!.getTime())
    await until(async () => (await history()).length === 2, "the waiting start")
    go.release()
    await running
    // The run it waited for has seen the commit by then.
    await until(
      async () => (await history()).some((row) => row.terminalReason === "no-new-commits"),
      "the waiting start's answer"
    )
    expect(ran).toHaveLength(1)
    expect((await schedulerDb.getWaitingStarts([task.id])).size).toBe(0)
  })

  it("forgets the commit with the workspace, and the faults with the conditions", async () => {
    await conditional()
    await schedulerDb.mutateTask("audit-task", () => ({
      conditionState: { seenCommit: "c1", undecided: 2 },
    }))
    const task = (await schedulerDb.getTask("audit-task"))!
    await scheduler.updateTask(task.id, { name: "Renamed" }, { source: "user" })
    expect((await schedulerDb.getTask(task.id))?.conditionState).toEqual({
      seenCommit: "c1",
      undecided: 2,
    })
    await scheduler.updateTask(
      task.id,
      {
        config: {
          conditions: [{ kind: "new-commits" }, { kind: "matching-issues", viewId: "all" }],
        },
      },
      { source: "user" }
    )
    expect((await schedulerDb.getTask(task.id))?.conditionState).toEqual({ seenCommit: "c1" })
    await schedulerDb.mutateTask(task.id, () => ({ projectId: undefined }))
    expect((await schedulerDb.getTask(task.id))?.conditionState).toBeUndefined()
  })
})

describe("promoted schedule authority", () => {
  it.each(["deadline", "maxRuns"] as const)(
    "refuses a wake at the %s bound and stops the OS clock",
    async (bound) => {
      const disable = jest.fn(async () => true)
      scheduler.setSystemSchedulerPort({
        createSystemTask: jest.fn(),
        disableSystemTask: disable,
        enableSystemTask: jest.fn(),
        deleteSystemTask: jest.fn(),
        getSchedulerCapabilities: jest.fn(),
      })
      const task = liveDraft({
        nextRunAt: new Date(Date.now() - 15_000),
        promotion: { systemTaskId: "mirror", token: "verified", promotedAt: new Date() },
        ...(bound === "deadline"
          ? { endAt: new Date(Date.now() - 1) }
          : { runCount: 1, config: { ...draft().config, maxRuns: 1 } }),
      })
      await schedulerDb.createTask(task)
      const executor = jest.fn(async () => ({ success: true }))
      registerTaskExecutor("test", executor)
      expect(await scheduler.runPromotedTask(task.id, "verified")).toBeNull()
      expect(executor).not.toHaveBeenCalled()
      expect((await scheduler.getTask(task.id))?.status).toBe("expired")
      expect(disable).toHaveBeenCalledWith("mirror")
    }
  )
})

describe.each(["native", "local"])("shared wake policy / %s", (driver) => {
  it.each([
    { policy: "skip", expected: [] },
    { policy: "latest", expected: [1] },
    { policy: "bounded-all", expected: [2, 1] },
    { policy: "bounded-all", expected: [1], window: 3_620_000 },
    { policy: "latest", expected: [], window: 3_605_000 },
  ] as const)(
    "classifies the wake independently of older $policy slots (window $window)",
    async ({ policy, expected, ...options }) => {
      const hour = 3600000
      const live = Date.now() + 3 * hour
      const task = liveDraft({
        nextRunAt: new Date(live - 2 * hour),
        trigger: { type: "interval", intervalMs: hour },
        ...(driver === "native" && {
          promotion: {
            systemTaskId: "periodic",
            token: "wake",
            promotedAt: new Date(live - 3 * hour),
          },
        }),
        config: {
          ...draft().config,
          missedRunPolicy: policy,
          maxMissedRuns: 2,
          ...("window" in options && { catchupWindowMs: options.window }),
        },
      })
      await schedulerDb.createTask(task)
      const fired: Array<[number, string | undefined]> = []
      registerTaskExecutor("test", async (_task, run) => {
        fired.push([run.scheduledFor!.getTime(), run.triggerSource])
        return { success: true }
      })
      if (driver === "local") await scheduler.reconcileTimingAuthority()
      jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: live + 10_000 })
      const wake = driver === "native" ? () => scheduler.runPromotedTask(task.id, "wake") : sweep
      await wake()
      await wake()
      expect(fired).toEqual([
        ...expected.map((n) => [live - n * hour, "catch-up"]),
        [live, "schedule"],
      ])
      const saved = await scheduler.getTask(task.id)
      expect(saved?.nextRunAt).toEqual(new Date(live + hour))
      expect(saved?.missedSummary).toMatchObject({ missedCount: 2, replayedCount: expected.length })
    }
  )
})
describe("missed OS slots", () => {
  it.each([
    { missedRunPolicy: "skip", lag: 305_000, count: 0 },
    { missedRunPolicy: "latest", lag: 5_000, count: 0, catchupWindowMs: 1_000 },
    { missedRunPolicy: "bounded-all", lag: 305_000, count: 3 },
  ] as const)("OS wake applies $missedRunPolicy after $lag ms", async (item) => {
    const task = liveDraft({
      nextRunAt: new Date(Date.now() - item.lag),
      trigger: { type: "interval", intervalMs: 60_000 },
      promotion: { systemTaskId: "periodic", token: "wake", promotedAt: new Date() },
      config: {
        ...draft().config,
        missedRunPolicy: item.missedRunPolicy,
        maxMissedRuns: 3,
        ...("catchupWindowMs" in item && { catchupWindowMs: item.catchupWindowMs }),
      },
    })
    await schedulerDb.createTask(task)
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", executor)
    await scheduler.runPromotedTask(task.id, "wake")
    await scheduler.runPromotedTask(task.id, "wake")
    expect(executor).toHaveBeenCalledTimes(item.count)
    const latest = await scheduler.getTask(task.id)
    expect(latest?.nextRunAt?.getTime()).toBeGreaterThan(Date.now())
    expect(latest?.runCount).toBe(item.count)
    const runs = await schedulerDb.getTaskExecutions(task.id)
    expect(runs.filter((row) => row.status === "completed")).toHaveLength(item.count)
    if (!item.count) expect(runs.some((row) => row.status === "skipped")).toBe(true)
  })

  it("finishes a one-shot lost by the timer once its delivery grace has expired", async () => {
    const clock = controlledTiming()
    await restartScheduler(clock.driver)
    const runAt = new Date(Date.now() + 5_000)
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", executor)
    const task = await scheduler.createTask({
      name: "lost",
      type: "test",
      trigger: { type: "once", runAt },
      payload: {},
    })
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: runAt.getTime() + 86400_000 })
    try {
      await sweep()
      await sweep()
      clock.fire(task.id, runAt.getTime())
      expect((await scheduler.getTask(task.id))?.status).toBe("expired")
      expect(await schedulerDb.getTaskExecutions(task.id)).toMatchObject([
        { status: "skipped", terminalReason: "once-expired" },
      ])
      expect(executor).not.toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  })
})

describe("editing the schedule independently of the last run", () => {
  const repeating = () =>
    scheduler.createTask({
      type: "test",
      name: "recurring",
      trigger: { type: "interval", intervalMs: 60_000 },
      payload: {},
    })
  it("leaves alarms intact on refused edits and failed pauses", async () => {
    const task = await repeating()
    await expect(scheduler.updateTask(task.id, { trigger: { intervalMs: 0 } })).rejects.toThrow()
    jest
      .spyOn(SchedulerDatabase.prototype, "mutateTask")
      .mockRejectedValueOnce(new Error("disk unavailable"))
    await expect(scheduler.pauseTask(task.id)).rejects.toThrow("disk unavailable")
    expect(scheduler.getStatus().scheduledCount).toBe(1)
    expect(await scheduler.getTask(task.id)).toMatchObject({
      status: "active",
      nextRunAt: task.nextRunAt,
    })
  })
  it("preserves an override when a complete edit form submitted the unchanged trigger", async () => {
    const task = await repeating()
    const at = new Date(Date.now() + 180_000)
    await scheduler.rescheduleNextOccurrence(task.id, at)
    const edited = await scheduler.updateTask(task.id, {
      name: "edited",
      trigger: { type: "interval", intervalMs: 60_000 },
    })
    expect(edited?.trigger.nextRunOverride?.runAt).toEqual(at)
    expect(edited?.nextRunAt).toEqual(at)
  })
  it.each(["skip", "reschedule", "normal"])(
    "manual execution respects the %s cursor",
    async (mode) => {
      registerTaskExecutor("test", async () => ({ success: true }))
      const task = await repeating()
      const before =
        mode === "skip"
          ? await scheduler.skipNextOccurrence(task.id)
          : mode === "reschedule"
            ? await scheduler.rescheduleNextOccurrence(task.id, new Date(Date.now() + 180_000))
            : task
      await settle(10)
      expect((await scheduler.runTaskNow(task.id))?.status).toBe("completed")
      expect((await scheduler.getTask(task.id))?.nextRunAt).toEqual(before?.nextRunAt)
    }
  )
  it("distinguishes an explicit replacement from an ordinary payload and event patch", async () => {
    const task = await scheduler.createTask({
      name: "event",
      type: "test",
      trigger: { type: "event", eventType: "old", eventSource: "previous" },
      payload: { prompt: "first", sessionId: "s", model: "m" },
    })
    const patch = await scheduler.updateTask(task.id, { payload: { prompt: "second" } })
    expect(patch?.payload).toMatchObject({ prompt: "second", sessionId: "s", model: "m" })
    const replacement = await scheduler.updateTask(
      task.id,
      { trigger: { type: "event", eventType: "new" }, payload: { prompt: "last" } },
      { replace: true }
    )
    expect(replacement?.payload).toEqual({ prompt: "last" })
    expect(replacement?.trigger.eventSource).toBeUndefined()
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", executor)
    await scheduler.triggerEventTask("new", "different", {})
    await until(() => executor.mock.calls.length === 1, "new event source")
  })
  it("clears fields explicitly even when transported through JSON", async () => {
    const parent = await repeating()
    const task = await scheduler.createTask({
      type: "test",
      name: "child",
      description: "old",
      trigger: {
        type: "interval",
        intervalMs: 60_000,
        dependsOn: [parent.id],
        excludedDates: ["2040-01-02"],
      },
      notification: { imTarget: { conversationKey: "old" } },
      config: { maxRuns: 3, stopCondition: { mode: "on-success" } },
    })
    const patch = JSON.parse(
      JSON.stringify({
        clearFields: [
          "description",
          "trigger.dependsOn",
          "trigger.excludedDates",
          "notification.imTarget",
          "config.maxRuns",
          "config.stopCondition",
        ],
      })
    )
    await scheduler.updateTask(task.id, patch)
    const updated = await scheduler.getTask(task.id)
    expect([
      updated?.description,
      updated?.trigger.dependsOn,
      updated?.trigger.excludedDates,
      updated?.notification.imTarget,
      updated?.config.maxRuns,
      updated?.config.stopCondition,
    ]).toEqual(Array(6).fill(undefined))
  })
  it("rejects a future backfill at the engine and preview boundaries", async () => {
    const task = await repeating()
    const range = { start: task.nextRunAt!, end: new Date(Date.now() + 180_000) }
    await expect(scheduler.previewBackfill(task.id, range)).rejects.toThrow("backfill_future_slots")
    await expect(scheduler.backfillTask(task.id, range)).rejects.toThrow("backfill_future_slots")
    expect(await schedulerDb.getTaskExecutions(task.id)).toHaveLength(0)
  })
  it("closes a paused one-shot if its only occurrence elapsed", async () => {
    const slot = new Date(Date.now() - 30_000)
    const task = liveDraft({
      status: "paused",
      trigger: { type: "once", runAt: slot },
      nextRunAt: slot,
    })
    await schedulerDb.createTask(task)
    expect(await scheduler.resumeTask(task.id)).toBe(false)
    expect(await scheduler.getTask(task.id)).toMatchObject({
      status: "expired",
      lastTerminalReason: "once-expired",
    })
  })
})

it.each([
  ["latest", 15, undefined],
  ["skip", 15, undefined],
  ["latest", 40, 1_800_000],
  ["bounded-all", 40, 1_800_000],
] as const)(
  "T082 %s missed cron at minute %d preserves original fold anchor",
  async (policy, minute, catchupWindowMs) => {
    const now = Date.UTC(2026, 10, 1, 6, minute)
    const trigger = {
      type: "cron",
      cronExpression: "30 1 * * *",
      timezone: "America/New_York",
    } as const
    const head = new Date("2026-11-01T05:30:00Z")
    const task = liveDraft({
      nextRunAt: head,
      trigger,
      config: { ...draft().config, missedRunPolicy: policy, catchupWindowMs },
    })
    const result = (
      scheduler as unknown as {
        collectMissedRunSlots(
          task: ScheduledTask,
          now: Date
        ): { dueSlots: Date[]; nextFutureSlot?: Date }
      }
    ).collectMissedRunSlots(task, new Date(now))
    expect(result.dueSlots).toEqual(!catchupWindowMs && policy === "latest" ? [head] : [])
    expect(result.nextFutureSlot).toEqual(new Date("2026-11-02T06:30:00Z"))
  }
)

describe("OS mirror lifecycle", () => {
  function mirror() {
    const port = {
      createSystemTask: jest.fn(async () => ({ status: "success", task: { id: "new" } })),
      deleteSystemTask: jest.fn(async () => true),
      disableSystemTask: jest.fn(async () => true),
      enableSystemTask: jest.fn(async () => true),
      getSchedulerCapabilities: jest.fn(async () => ({ available: true, backend: "launchd" })),
      getSystemTask: jest.fn<Promise<{ status: string } | null>, [string]>(async () => ({
        status: "enabled",
      })),
    }
    scheduler.setSystemSchedulerPort(port as never)
    return port
  }
  const managed = () =>
    liveDraft({ promotion: { systemTaskId: "mirror", token: "test", promotedAt: new Date() } })
  it("T090 pauses and removes an owned legacy systemd mirror by its registered ID", async () => {
    const port = mirror()
    const task = managed()
    task.promotion = { ...task.promotion!, backend: "systemd", systemTaskId: "Cognia_Daily-Job" }
    await schedulerDb.createTask(task)
    const registration = {
      status: "enabled",
      action: { type: "open_url" as const, url: `cognia://scheduler/task/${task.id}?run=test` },
      registration_revision: "enabled-version",
      metadata_state: "full",
    }
    port.getSystemTask.mockResolvedValue(registration)
    expect(await scheduler.pauseTask(task.id)).toBe(true)
    expect(port.disableSystemTask).toHaveBeenCalledWith("cognia_daily-job", "enabled-version")
    registration.status = "disabled"
    registration.registration_revision = "disabled-version"
    expect(await scheduler.unpromoteTask(task.id)).toMatchObject({ id: task.id })
    expect(port.deleteSystemTask).toHaveBeenCalledWith("cognia_daily-job", "disabled-version")
    expect(port.getSystemTask.mock.calls.map(([id]) => id)).toEqual([
      "cognia_daily-job",
      "cognia_daily-job",
    ])
    expect(port.enableSystemTask).not.toHaveBeenCalled()
    expect((await schedulerDb.getTask(task.id))?.promotion).toBeUndefined()
  })

  it.each(["pause", "resume", "unpromote"] as const)(
    "T069/T080 binds a reviewed mirror %s to its native registration even after dispatch",
    async (action) => {
      const port = mirror()
      const task = managed()
      if (action === "resume") task.status = "paused"
      await schedulerDb.createTask(task)
      const registration = {
        status: action === "resume" ? "disabled" : "enabled",
        action: { type: "open_url" as const, url: `cognia://scheduler/task/${task.id}?run=test` },
        registration_revision: "reviewed",
      }
      port.getSystemTask.mockResolvedValue(registration)
      const saved = { ...taskPrecondition(task), expectedRegistrationRevision: "reviewed" }
      if (action === "unpromote") {
        expect(await scheduler.unpromoteTask(task.id, saved)).toMatchObject({ id: task.id })
        expect(port.deleteSystemTask).toHaveBeenCalledWith("mirror", "reviewed")
      } else if (action === "pause") {
        expect(await scheduler.pauseTask(task.id, saved)).toBe(true)
        expect(port.disableSystemTask).toHaveBeenCalledWith("mirror", "reviewed")
      } else {
        expect(await scheduler.resumeTask(task.id, saved)).toBe(true)
        expect(port.enableSystemTask).toHaveBeenCalledWith("mirror", "reviewed")
      }
    }
  )
  it.each(["pause", "resume", "unpromote"] as const)(
    "T069/T080 rejects %s after the reviewed OS registration changes even with identical app timestamps",
    async (action) => {
      const port = mirror()
      const task = managed()
      if (action === "resume") task.status = "paused"
      await schedulerDb.createTask(task)
      const registration = {
        status: action === "resume" ? "disabled" : "enabled",
        action: { type: "open_url" as const, url: `cognia://scheduler/task/${task.id}?run=test` },
        registration_revision: "newer",
      }
      port.getSystemTask.mockResolvedValue(registration)
      const stale = { ...taskPrecondition(task), expectedRegistrationRevision: "old" }
      if (action === "pause") expect(await scheduler.pauseTask(task.id, stale)).toBe(false)
      else if (action === "resume") expect(await scheduler.resumeTask(task.id, stale)).toBe(false)
      else expect(await scheduler.unpromoteTask(task.id, stale)).toBeNull()
      expect(await schedulerDb.getTask(task.id)).toMatchObject({
        status: task.status,
        promotion: { systemTaskId: "mirror" },
      })
      for (const op of [port.deleteSystemTask, port.disableSystemTask, port.enableSystemTask])
        expect(op).not.toHaveBeenCalled()
    }
  )
  it.each([
    ["pause", false],
    ["resume", false],
    ["pause", true],
    ["resume", true],
  ] as const)(
    "T081 failed native %s never replays on a newer registration and reconciles applied=%s",
    async (action, applied) => {
      const port = mirror()
      const task = managed()
      task.promotion = { ...task.promotion!, registrationIdentity: "stable" }
      if (action === "resume") task.status = "paused"
      await schedulerDb.createTask(task)
      const registration = {
        status: action === "resume" ? "disabled" : "enabled",
        action: { type: "open_url" as const, url: `cognia://scheduler/task/${task.id}?run=test` },
        registration_revision: "old",
        registration_identity: "stable",
      }
      port.getSystemTask.mockResolvedValue(registration)
      const change = action === "pause" ? port.disableSystemTask : port.enableSystemTask
      change.mockImplementationOnce(async () => {
        registration.registration_revision = "new"
        if (applied) registration.status = action === "pause" ? "disabled" : "enabled"
        throw new Error(applied ? "reply lost" : "registration changed")
      })
      const reviewed = { ...taskPrecondition(task), expectedRegistrationRevision: "old" }
      if (action === "pause") expect(await scheduler.pauseTask(task.id, reviewed)).toBe(false)
      else expect(await scheduler.resumeTask(task.id, reviewed)).toBe(false)
      await sweep()
      expect(change).toHaveBeenCalledTimes(1)
      expect(change).toHaveBeenCalledWith("mirror", "old")
      const reconciled = await schedulerDb.getTask(task.id)
      if (applied) {
        expect(reconciled).toMatchObject({
          status: action === "pause" ? "paused" : "active",
          promotion: { desiredEnabled: action === "resume", confirmedEnabled: action === "resume" },
        })
        expect(reconciled?.promotion?.syncError).toBeUndefined()
        expect(reconciled?.promotion?.pendingRegistrationRevision).toBeUndefined()
      } else {
        expect(reconciled).toMatchObject({
          status: "paused",
          promotion: { syncError: expect.any(String), pendingRegistrationRevision: "old" },
        })
      }
    }
  )

  it.each(["startup", "periodic", "repeat", "legacy", "failed", "unknown"] as const)(
    "T080 leaves the stale OS definition untouched and restores the local clock on %s",
    async (phase) => {
      const port = mirror()
      const task = managed()
      const registration = {
        status: phase === "failed" || phase === "unknown" ? phase : "enabled",
        registration_revision: "new-revision",
        registration_identity: "new-definition",
        metadata_state: phase === "legacy" ? "degraded" : "full",
        action: {
          type: "open_url" as const,
          url: "cognia://scheduler/task/" + task.id + "?run=test",
        },
      }
      const expected =
        phase === "failed" || phase === "unknown" ? registration.registration_identity : "original"
      if (phase !== "legacy")
        task.promotion = { ...task.promotion!, registrationIdentity: expected }
      await schedulerDb.createTask(task)
      if (phase === "periodic") {
        const original = { ...registration, registration_identity: expected }
        port.getSystemTask.mockResolvedValueOnce(original)
        await scheduler.reconcileTimingAuthority()
        expect((await scheduler.getTask(task.id))?.promotion).toBeDefined()
      }
      port.getSystemTask.mockResolvedValue(registration)
      if (phase === "repeat") {
        const result = await scheduler.promoteTask(task.id)
        expect(result.status).toBe("error")
        expect(port.createSystemTask).not.toHaveBeenCalled()
      } else if (phase === "periodic") await sweep()
      else await scheduler.reconcileTimingAuthority()
      expect((await scheduler.getTask(task.id))?.promotion).toBeUndefined()
      expect(scheduler.getStatus().scheduledCount).toBe(1)
      expect(await scheduler.runPromotedTask(task.id, "test")).toBeNull()
      for (const call of [port.deleteSystemTask, port.disableSystemTask, port.enableSystemTask])
        expect(call).not.toHaveBeenCalled()
    }
  )
  it("T080 persists the approved native definition through Dexie and never removes an edited trigger", async () => {
    const port = mirror()
    const task = await scheduler.createTask(liveDraft())
    const promotion = {
      systemTaskId: "mirror",
      token: "test",
      registrationRevision: "before",
      registrationIdentity: "approved",
    }
    await scheduler.recordPromotion(task.id, promotion, task)
    const after = await new SchedulerDatabase().getTask(task.id)
    expect(after?.promotion?.registrationIdentity).toBe("approved")
    const changed = {
      status: "enabled",
      registration_revision: "after",
      registration_identity: "external",
      action: { type: "open_url", url: "cognia://scheduler/task/" + task.id + "?run=test" },
    }
    port.getSystemTask.mockResolvedValue(changed)
    expect(await scheduler.unpromoteTask(task.id)).toBeNull()
    expect(port.deleteSystemTask).not.toHaveBeenCalled()
  })
  it.each([
    ["active", true],
    ["paused", true],
    ["active", false],
    ["paused", false],
  ] as const)(
    "T081 reconciles an externally switched %s registration before reporting promotion with applied=%s",
    async (status, applied) => {
      const port = mirror()
      const task = managed()
      task.status = status
      const expected = status === "active"
      task.promotion = {
        ...task.promotion!,
        registrationIdentity: "daily",
        desiredEnabled: expected,
        confirmedEnabled: expected,
      }
      await schedulerDb.createTask(task)
      const registration = {
        status: expected ? "disabled" : "enabled",
        registration_identity: "daily",
        registration_revision: "external",
        action: { type: "open_url", url: "cognia://scheduler/task/" + task.id + "?run=test" },
      }
      port.getSystemTask.mockResolvedValue(registration)
      const apply = expected ? port.enableSystemTask : port.disableSystemTask
      apply.mockResolvedValueOnce(applied)
      const result = await scheduler.promoteTask(task.id)
      expect(apply).toHaveBeenCalledWith("mirror", "external")
      expect(port.createSystemTask).not.toHaveBeenCalled()
      expect(result.status).toBe(applied ? "promoted" : "error")
      const current = await schedulerDb.getTask(task.id)
      expect(current?.status).toBe(status)
      if (applied) expect(current?.promotion?.confirmedEnabled).toBe(expected)
      else expect(current?.promotion?.syncError).toBeTruthy()
    }
  )
  it("T080 a foreign wake action at a reused native id cannot be removed by the old app task", async () => {
    const port = mirror()
    const task = managed()
    await schedulerDb.createTask(task)
    const foreign = {
      status: "enabled",
      action: { type: "open_url" as const, url: `cognia://scheduler/task/${task.id}?run=reused` },
      registration_revision: "foreign",
    }
    port.getSystemTask.mockResolvedValue(foreign)
    expect(await scheduler.unpromoteTask(task.id)).toBeNull()
    expect(port.deleteSystemTask).not.toHaveBeenCalled()
    expect((await schedulerDb.getTask(task.id))?.promotion).toMatchObject({
      systemTaskId: "mirror",
    })
  })
  it.each(["before", "during"] as const)(
    "T005/T069 a host switch %s recording a confirmed promotion retracts only the reviewed registration",
    async (when) => {
      const port = mirror()
      const task = await scheduler.createTask(liveDraft())
      const promotion = {
        systemTaskId: "reviewed-id",
        token: "approved",
        registrationRevision: "original",
      }
      const row = {
        status: "enabled",
        registration_revision: "original",
        action: {
          type: "open_url" as const,
          url: `cognia://scheduler/task/${task.id}?run=approved`,
        },
      }
      port.getSystemTask.mockResolvedValue(row)
      const read = jest.spyOn(SchedulerDatabase.prototype, "getTask")
      let current = when === "during"
      const store = SchedulerDatabase.prototype.setTaskPromotion
      const write = jest
        .spyOn(SchedulerDatabase.prototype, "setTaskPromotion")
        .mockImplementationOnce(async function (this: SchedulerDatabase, ...args) {
          current = false
          return store.apply(this, args)
        })
      const result = await scheduler.recordPromotion(task.id, promotion, task, () => current)
      expect(result).toBeNull()
      if (when === "before") {
        expect(read).not.toHaveBeenCalled()
        expect(write).not.toHaveBeenCalled()
      }
      expect(port.deleteSystemTask).toHaveBeenCalledWith("reviewed-id", "original")
      expect((await schedulerDb.getTask(task.id))?.promotion).toBeUndefined()
    }
  )
  it.each(["promote", "unpromote"] as const)(
    "T005/T069 host selection changes while %s loads native state",
    async (action) => {
      const port = mirror()
      let current = true
      const isCurrentHost = () => current
      if (action === "promote") {
        const task = await scheduler.createTask(liveDraft())
        port.getSchedulerCapabilities.mockImplementationOnce(async () => {
          current = false
          return { available: true, backend: "launchd" }
        })
        const options = { expectedTask: task, isCurrentHost }
        expect(await scheduler.promoteTask(task.id, options)).toMatchObject({ status: "error" })
        expect(port.createSystemTask).not.toHaveBeenCalled()
      } else {
        const task = managed()
        await schedulerDb.createTask(task)
        port.getSystemTask.mockImplementationOnce(async () => {
          current = false
          return { status: "enabled" }
        })
        expect(
          await scheduler.unpromoteTask(task.id, taskPrecondition(task), isCurrentHost)
        ).toBeNull()
        expect(port.deleteSystemTask).not.toHaveBeenCalled()
        expect((await schedulerDb.getTask(task.id))?.promotion).toBeDefined()
      }
    }
  )
  it("T080 stale promotion compensation cannot delete a newer native registration", async () => {
    const port = mirror()
    const task = liveDraft()
    await schedulerDb.createTask(task)
    await scheduler.updateTask(task.id, { name: "changed" })
    const other = {
      status: "enabled",
      action: { type: "open_url" as const, url: `cognia://scheduler/task/${task.id}?run=other` },
      registration_revision: "other",
    }
    port.getSystemTask.mockResolvedValue(other)
    const promotion = { systemTaskId: "stale", token: "former", registrationRevision: "former" }
    await expect(scheduler.recordPromotion(task.id, promotion, task)).resolves.toBeNull()
    expect(port.deleteSystemTask).not.toHaveBeenCalled()
  })
  it.each(["pause", "resume", "unpromote"] as const)(
    "T080 refuses an old %s command when a new timer owns the same app task",
    async (action) => {
      const port = mirror()
      const task = { ...managed(), definitionRevision: "same-definition" }
      if (action === "resume") task.status = "paused"
      await schedulerDb.createTask(task)
      const prior = taskPrecondition(task)
      const current = await schedulerDb.setTaskPromotion(
        task.id,
        { ...task.promotion!, systemTaskId: "replacement" },
        () => true
      )
      expect(current?.updatedAt.getTime()).toBeGreaterThan(task.updatedAt.getTime())
      if (action === "resume") expect(await scheduler.resumeTask(task.id, prior)).toBe(false)
      if (action === "pause") expect(await scheduler.pauseTask(task.id, prior)).toBe(false)
      if (action === "unpromote") expect(await scheduler.unpromoteTask(task.id, prior)).toBeNull()
      expect(await schedulerDb.getTask(task.id)).toMatchObject({
        status: task.status,
        promotion: { systemTaskId: "replacement" },
      })
      for (const op of [port.enableSystemTask, port.disableSystemTask, port.deleteSystemTask])
        expect(op).not.toHaveBeenCalled()
    }
  )
  it("T089 keeps the existing Windows timer and rejects an impossible catch-up window", async () => {
    const port = mirror()
    port.getSchedulerCapabilities.mockResolvedValue({ available: true, backend: "Task Scheduler" })
    const nextRunAt = new Date(Math.floor(Date.now() / 1000) * 1000 + 3_600_100)
    const task = liveDraft({
      trigger: { type: "interval", intervalMs: 3_600_000 },
      config: { ...draft().config, catchupWindowMs: 500 },
      nextRunAt,
    })
    await schedulerDb.createTask(task)
    await expect(scheduler.promoteTask(task.id)).resolves.toMatchObject({
      status: "not_promotable",
      reason: expect.stringMatching(/900 ms.*500 ms/),
    })
    expect(port.createSystemTask).not.toHaveBeenCalled()
    await scheduler.updateTask(task.id, { config: { catchupWindowMs: 0 } })
    await expect(scheduler.promoteTask(task.id)).resolves.toMatchObject({ status: "promoted" })
    await scheduler.updateTask(task.id, { config: { catchupWindowMs: 900 } })
    await expect(
      scheduler.updateTask(task.id, { config: { catchupWindowMs: 500 } })
    ).rejects.toMatchObject({
      code: "INVALID_TRIGGER",
      message: expect.stringMatching(/900 ms.*500 ms/),
    })
    expect(await schedulerDb.getTask(task.id)).toMatchObject({
      config: { catchupWindowMs: 900 },
      nextRunAt,
      promotion: { systemTaskId: "new" },
    })
    expect(port.deleteSystemTask).not.toHaveBeenCalled()
    expect(scheduler.getStatus().scheduledCount).toBe(0)
  })
  it("leaves a precise systemd timer in place when the window changes", async () => {
    const port = mirror()
    const task = managed()
    await schedulerDb.createTask({
      ...task,
      promotion: { ...task.promotion!, backend: "systemd" },
      trigger: { type: "interval", intervalMs: 3_600_000 },
      nextRunAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 3_600_100),
    })
    const updated = await scheduler.updateTask(task.id, { config: { catchupWindowMs: 500 } })
    expect(updated?.promotion?.systemTaskId).toBe("mirror")
    expect(port.deleteSystemTask).not.toHaveBeenCalled()
  })
  it.each(["enabled", "disabled"])(
    "T081 honors desired enable after error, observed %s",
    async (status) => {
      const port = mirror()
      const task = managed()
      await schedulerDb.createTask(task)
      expect(await scheduler.pauseTask(task.id)).toBe(true)
      port.enableSystemTask.mockResolvedValueOnce(false)
      expect(await scheduler.resumeTask(task.id)).toBe(false)
      expect((await scheduler.getTask(task.id))?.promotion?.desiredEnabled).toBe(true)
      port.getSystemTask.mockResolvedValue({ status })
      await sweep()
      expect(port.disableSystemTask).toHaveBeenCalledTimes(1)
      expect(port.enableSystemTask).toHaveBeenCalledTimes(status === "disabled" ? 2 : 1)
      expect((await scheduler.getTask(task.id))?.promotion?.syncError).toBeUndefined()
      expect(await scheduler.getTask(task.id)).toMatchObject({
        status: "active",
        promotion: { desiredEnabled: true, confirmedEnabled: true },
      })
    }
  )
  it.each([true, false])(
    "T080/T081 an obsolete unhealthy OS list cannot detach a later resume (applied=%s)",
    async (applied) => {
      const port = mirror()
      const task = managed()
      await schedulerDb.createTask(task)
      expect(await scheduler.pauseTask(task.id)).toBe(true)
      const held = latch()
      const listed = latch()
      const listSystemTasks = jest.fn(async () => {
        listed.release()
        await held.promise
        return [{ id: "mirror", status: "unknown" }]
      })
      scheduler.setSystemSchedulerPort({ ...port, listSystemTasks } as never)
      const checking = sweep()
      await listed.promise
      try {
        port.getSystemTask.mockResolvedValue({ status: "disabled" })
        port.enableSystemTask.mockResolvedValueOnce(applied)
        expect(await scheduler.resumeTask(task.id)).toBe(applied)
      } finally {
        held.release()
        await checking
      }
      expect(await schedulerDb.getTask(task.id)).toMatchObject({
        status: applied ? "active" : "paused",
        promotion: { systemTaskId: "mirror", desiredEnabled: true, confirmedEnabled: applied },
      })
      expect(scheduler.getStatus().scheduledCount).toBe(0)
    }
  )
  it("T081 an older OS list cannot settle a later failed resume", async () => {
    const port = mirror()
    const task = managed()
    const observed = {
      id: "mirror",
      action: { type: "open_url", url: `cognia://scheduler/task/${task.id}?run=test` },
      status: "enabled",
      registration_revision: "E",
    }
    const held = latch()
    const listed = latch()
    const listSystemTasks = jest.fn(async () => {
      const snapshot = { ...observed }
      listed.release()
      await held.promise
      return [snapshot]
    })
    port.getSystemTask.mockImplementation(async () => ({ ...observed }))
    port.disableSystemTask.mockImplementation(async () => {
      observed.status = "disabled"
      observed.registration_revision = "D"
      return true
    })
    port.enableSystemTask.mockImplementation(async () => {
      observed.status = "enabled"
      observed.registration_revision = "E"
      return true
    })
    await schedulerDb.createTask(task)
    expect(await scheduler.pauseTask(task.id)).toBe(true)
    expect(await scheduler.resumeTask(task.id)).toBe(true)
    port.getSystemTask.mockClear()
    scheduler.setSystemSchedulerPort({ ...port, listSystemTasks } as never)
    const checking = sweep()
    await listed.promise
    try {
      expect(await scheduler.pauseTask(task.id)).toBe(true)
      port.enableSystemTask.mockResolvedValue(false)
      expect(await scheduler.resumeTask(task.id)).toBe(false)
    } finally {
      held.release()
      await checking
    }
    expect(observed.status).toBe("disabled")
    expect(await schedulerDb.getTask(task.id)).toMatchObject({
      status: "paused",
      promotion: { desiredEnabled: true, confirmedEnabled: false, syncError: expect.any(String) },
    })
    expect(listSystemTasks).toHaveBeenCalledTimes(1)
  })

  it.each(["read", "write"])(
    "T081 a newer pause wins over a pending OS resume during the %s",
    async (stage) => {
      const port = mirror()
      const task = managed()
      task.status = "paused"
      task.promotion = { ...task.promotion!, desiredEnabled: false, confirmedEnabled: false }
      await schedulerDb.createTask(task)
      const held = latch()
      const entered = latch()
      const observed = {
        id: "mirror",
        action: { type: "open_url", url: `cognia://scheduler/task/${task.id}?run=test` },
        status: "disabled",
        registration_revision: "D",
      }
      port.getSystemTask.mockImplementation(async () => ({ ...observed }))
      if (stage === "read")
        port.getSystemTask.mockImplementationOnce(async () => {
          const prior = { ...observed }
          entered.release()
          await held.promise
          return prior
        })
      port.enableSystemTask.mockImplementation(async () => {
        if (stage === "write") {
          entered.release()
          await held.promise
        }
        observed.status = "enabled"
        observed.registration_revision = "E"
        return true
      })
      port.disableSystemTask.mockImplementation(async (...args: unknown[]) => {
        if (args[1] !== observed.registration_revision) return false
        observed.status = "disabled"
        observed.registration_revision = "D"
        return true
      })
      const resuming = scheduler.resumeTask(task.id)
      await entered.promise
      const pausing = scheduler.pauseTask(task.id)
      try {
        await until(
          async () => (await scheduler.getTask(task.id))?.promotion?.desiredEnabled === false,
          "the new pause intent"
        )
        await settle(10)
      } finally {
        held.release()
      }
      expect(await resuming).toBe(false)
      expect(await pausing).toBe(true)
      if (stage === "read") expect(port.enableSystemTask).not.toHaveBeenCalled()
      expect(port.disableSystemTask).toHaveBeenCalledWith("mirror", stage === "read" ? "D" : "E")
      expect(observed.status).toBe("disabled")
      expect(await schedulerDb.getTask(task.id)).toMatchObject({
        status: "paused",
        promotion: { desiredEnabled: false, confirmedEnabled: false },
      })
    }
  )

  it("T080 continues polling a new registration when a stale batch prunes the old one", async () => {
    const port = mirror()
    const task = managed()
    task.nextRunAt = new Date((Math.ceil(Date.now() / 60_000) + 1) * 60_000)
    await schedulerDb.createTask(task)
    await scheduler.reconcileTimingAuthority()
    await schedulerDb.mutateTask(task.id, () => ({ promotion: undefined }))
    const held = latch()
    const listed = latch()
    const listSystemTasks = jest.fn(async () => {
      listed.release()
      await held.promise
      return []
    })
    scheduler.setSystemSchedulerPort({ ...port, listSystemTasks } as never)
    const checking = sweep()
    await listed.promise
    try {
      expect(await scheduler.promoteTask(task.id)).toMatchObject({
        status: "promoted",
        systemTaskId: "new",
      })
    } finally {
      held.release()
      await checking
    }
    expect((await scheduler.getTask(task.id))?.promotion?.systemTaskId).toBe("new")
    port.getSystemTask.mockResolvedValue(null)
    await sweep()
    expect(listSystemTasks).toHaveBeenCalledTimes(2)
    expect((await scheduler.getTask(task.id))?.promotion).toBeUndefined()
    expect(scheduler.getStatus().scheduledCount).toBe(1)
  })
  it("T036/T081 retries a failed mirror batch without breaking the sweep", async () => {
    const port = mirror()
    const task = managed()
    await schedulerDb.createTask(task)
    await scheduler.pauseTask(task.id)
    port.getSystemTask.mockClear()
    const batch = jest
      .spyOn(SchedulerDatabase.prototype, "getTasksByIds")
      .mockRejectedValueOnce(new Error("read unavailable"))
    await expect(sweep()).resolves.toBeUndefined()
    expect(port.getSystemTask).not.toHaveBeenCalled()
    await sweep()
    expect(batch).toHaveBeenCalledTimes(2)
    expect(port.getSystemTask).toHaveBeenCalledTimes(1)
  })
  it("T081 clears failed disable state after observing externally disabled", async () => {
    const port = mirror()
    const task = managed()
    await schedulerDb.createTask(task)
    port.disableSystemTask.mockResolvedValueOnce(false)
    expect(await scheduler.pauseTask(task.id)).toBe(false)
    port.getSystemTask.mockResolvedValue({ status: "disabled" })
    await sweep()
    expect((await scheduler.getTask(task.id))?.promotion?.syncError).toBeUndefined()
  })
  it("reclaims a missing mirror despite a failed registry scan only after confirming absence", async () => {
    const port = mirror()
    scheduler.setSystemSchedulerPort({
      ...port,
      listSystemTasks: jest.fn(async () => {
        throw new Error("another timer failed")
      }),
    } as never)
    port.getSystemTask.mockRejectedValueOnce(new Error("unavailable"))
    const task = managed()
    await schedulerDb.createTask(task)
    await scheduler.reconcileTimingAuthority()
    expect((await scheduler.getTask(task.id))?.promotion?.systemTaskId).toBe("mirror")
    expect(scheduler.getStatus().scheduledCount).toBe(0)
    port.getSystemTask.mockResolvedValue(null)
    await sweep()
    expect(port.getSystemTask).toHaveBeenCalledWith("mirror")
    expect((await scheduler.getTask(task.id))?.promotion).toBeUndefined()
    expect(scheduler.getStatus().scheduledCount).toBe(1)
  })
  it("declines a stale conditional edit after the task was renamed", async () => {
    const task = liveDraft({ updatedAt: new Date(Date.now() - 10000) })
    await schedulerDb.createTask(task)
    await scheduler.updateTask(task.id, { name: "renamed" })
    const write = await scheduler.updateTask(
      task.id,
      { name: "stale" },
      { expectedUpdatedAt: task.updatedAt.toISOString() }
    )
    expect(write).toBeNull()
    expect((await scheduler.getTask(task.id))?.name).toBe("renamed")
  })
  it("does not finish a pending resume past endAt", async () => {
    const port = mirror()
    const task = { ...managed(), status: "paused" as const, endAt: new Date(Date.now() - 1) }
    task.promotion = { ...task.promotion!, desiredEnabled: true, syncError: "previous failure" }
    await schedulerDb.createTask(task)
    await scheduler.reconcileTimingAuthority()
    expect(await scheduler.getTask(task.id)).toMatchObject({
      status: "expired",
      lastTerminalReason: "ended",
      promotion: { desiredEnabled: false, confirmedEnabled: false },
    })
    expect(port.enableSystemTask).not.toHaveBeenCalled()
    expect(port.disableSystemTask).toHaveBeenCalledWith("mirror")
  })
  it.each(["lost", "legacy", "late", "ended", "exhausted"] as const)(
    "T085 settles an active OS schedule without a timely wake (%s)",
    async (reason) => {
      const port = mirror()
      const slot = new Date(Date.now() - 300000)
      const task = liveDraft({
        ...managed(),
        trigger: { type: "once", runAt: slot },
        nextRunAt: reason === "legacy" ? undefined : slot,
        ...(reason === "ended" && { endAt: new Date(Date.now() - 1000) }),
        ...(reason === "exhausted" && { runCount: 1, config: { ...draft().config, maxRuns: 1 } }),
      })
      const executor = jest.fn(async () => ({ success: true }))
      registerTaskExecutor("test", executor)
      await schedulerDb.createTask(task)
      if (reason === "late") await scheduler.runPromotedTask(task.id, "test")
      await scheduler.reconcileTimingAuthority()
      await sweep()
      await sweep()
      const expired = await schedulerDb.getTask(task.id)
      const bounded = reason === "ended" || reason === "exhausted"
      expect(expired).toMatchObject({
        status: "expired",
        lastTerminalReason: bounded
          ? reason === "ended"
            ? "ended"
            : "max-runs-reached"
          : "once-expired",
        promotion: { desiredEnabled: false, confirmedEnabled: false },
      })
      expect(await scheduler.runPromotedTask(task.id, "test")).toBeNull()
      expect(executor).not.toHaveBeenCalled()
      expect(port.disableSystemTask).toHaveBeenCalledWith("mirror")
      const history = await schedulerDb.getTaskExecutions(task.id)
      if (bounded) expect(history).toHaveLength(0)
      else
        expect(history).toMatchObject([
          { terminalReason: "once-expired", status: "skipped", scheduledFor: slot },
        ])
    }
  )

  it("T085 leaves an OS one-shot in grace available until it runs once", async () => {
    const port = mirror()
    const slot = new Date(Date.now() - 20_000)
    const task = { ...managed(), trigger: { type: "once" as const, runAt: slot }, nextRunAt: slot }
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", executor)
    await schedulerDb.createTask(task)
    await scheduler.reconcileTimingAuthority()
    await sweep()
    expect((await scheduler.getTask(task.id))?.status).toBe("active")
    expect(await scheduler.runPromotedTask(task.id, "test")).toMatchObject({ status: "completed" })
    expect(await scheduler.runPromotedTask(task.id, "test")).toBeNull()
    expect(executor).toHaveBeenCalledTimes(1)
    expect(port.disableSystemTask).toHaveBeenCalledWith("mirror")
  })
  it("reclaims an externally removed mirror and ignores its old wake", async () => {
    const port = mirror()
    port.getSystemTask.mockResolvedValue(null)
    const task = managed()
    await schedulerDb.createTask(task)
    await scheduler.reconcileTimingAuthority()
    expect((await scheduler.getTask(task.id))?.promotion).toBeUndefined()
    expect(scheduler.getStatus().scheduledCount).toBe(1)
    expect(await scheduler.runPromotedTask(task.id, "test")).toBeNull()
  })
  it("does not discard an OS handle on failed removal or failed delete", async () => {
    const port = mirror()
    port.deleteSystemTask.mockResolvedValue(false)
    const task = managed()
    await schedulerDb.createTask(task)
    await expect(scheduler.unpromoteTask(task.id)).rejects.toThrow()
    await expect(scheduler.deleteTask(task.id)).rejects.toThrow()
    expect((await scheduler.getTask(task.id))?.promotion?.systemTaskId).toBe("mirror")
    expect(scheduler.getStatus().scheduledCount).toBe(0)
  })
  it("requires confirmation before a paused timer is reported as enabled", async () => {
    const port = mirror()
    port.disableSystemTask.mockResolvedValueOnce(false)
    port.enableSystemTask.mockResolvedValueOnce(false)
    const task = managed()
    await schedulerDb.createTask(task)
    expect(await scheduler.pauseTask(task.id)).toBe(false)
    expect(await scheduler.getTask(task.id)).toMatchObject({
      status: "paused",
      promotion: { desiredEnabled: false, syncError: expect.any(String) },
    })
    expect(await scheduler.pauseTask(task.id)).toBe(true)
    expect(await scheduler.resumeTask(task.id)).toBe(false)
    expect(await scheduler.getTask(task.id)).toMatchObject({
      status: "paused",
      promotion: { desiredEnabled: true, confirmedEnabled: false, syncError: expect.any(String) },
    })
    expect(await scheduler.resumeTask(task.id)).toBe(true)
    expect(await scheduler.getTask(task.id)).toMatchObject({
      status: "active",
      promotion: { desiredEnabled: true, confirmedEnabled: true },
    })
  })
  it("removes a stale confirmation after an edit, even when the task was deleted", async () => {
    const port = mirror()
    const task = liveDraft()
    await schedulerDb.createTask(task)
    const before = task
    await scheduler.updateTask(task.id, { name: "new" })
    expect(
      await scheduler.recordPromotion(task.id, { systemTaskId: "stale", token: "old" }, before)
    ).toBeNull()
    expect(port.deleteSystemTask).toHaveBeenCalledWith("stale")
    await scheduler.deleteTask(task.id)
    expect(
      await scheduler.recordPromotion(task.id, { systemTaskId: "missing", token: "old" }, before)
    ).toBeNull()
    expect(port.deleteSystemTask).toHaveBeenCalledWith("missing")
  })
  it.each([
    "skipNextOccurrence",
    "rescheduleNextOccurrence",
    "updateTask",
    "unpromoteTask",
  ] as const)(
    "T079/T080 rechecks the OS registration after %s read a stale snapshot",
    async (method) => {
      const port = mirror()
      const current = { ...managed(), definitionRevision: "first" }
      await schedulerDb.createTask(current)
      const pending = holdCall("getTask", method)
      const slot = taskOccurrenceTarget(current)
      const request =
        method === "skipNextOccurrence"
          ? scheduler.skipNextOccurrence(current.id, slot)
          : method === "rescheduleNextOccurrence"
            ? scheduler.rescheduleNextOccurrence(current.id, new Date(Date.now() + 120_000), slot)
            : method === "updateTask"
              ? scheduler.updateTask(
                  current.id,
                  { trigger: { type: "interval", intervalMs: 120000 } },
                  taskActionTarget(current)
                )
              : scheduler.unpromoteTask(current.id, taskActionTarget(current))
      await pending.entered
      try {
        await schedulerDb.mutateTask(current.id, () => ({ payload: { edited: true } }))
      } finally {
        pending.release()
      }
      const result = await request
      expect(port.deleteSystemTask).not.toHaveBeenCalled()
      expect(result).toBeNull()
      expect(await schedulerDb.getTask(current.id)).toMatchObject({
        promotion: current.promotion,
        nextRunAt: current.nextRunAt,
        payload: { edited: true },
      })
    }
  )
  it.each(["skip", "move", "edit"] as const)(
    "T055/T079 refuses a stale %s before removing a replacement's OS registration",
    async (action) => {
      const port = mirror()
      const current = { ...managed(), definitionRevision: "replacement" }
      await schedulerDb.createTask(current)
      const stamp = {
        ...taskPrecondition(current),
        expectedCreatedAt: current.createdAt.toISOString(),
        expectedDefinitionRevision: "original",
      }
      const expected = { ...stamp, expectedNextRunAt: current.nextRunAt!.toISOString() }
      const moved = new Date(Date.now() + 120_000)
      const result = await (action === "move"
        ? scheduler.rescheduleNextOccurrence(current.id, moved, expected)
        : action === "skip"
          ? scheduler.skipNextOccurrence(current.id, expected)
          : scheduler.updateTask(
              current.id,
              { trigger: { type: "interval", intervalMs: 120000 } },
              { source: "user", ...stamp }
            ))
      expect(port.deleteSystemTask).not.toHaveBeenCalled()
      expect(result).toBeNull()
      expect(await schedulerDb.getTask(current.id)).toMatchObject({
        promotion: current.promotion,
        nextRunAt: current.nextRunAt,
        trigger: current.trigger,
        definitionRevision: "replacement",
      })
      expect(await schedulerDb.getTaskExecutions(current.id)).toEqual([])
    }
  )
  it.each(["skip", "move"] as const)(
    "T055/T079 refuses %s if only the selected time has advanced",
    async (action) => {
      const port = mirror()
      const current = { ...managed(), definitionRevision: "same" }
      await schedulerDb.createTask(current)
      const expected = {
        ...taskPrecondition(current),
        expectedCreatedAt: current.createdAt.toISOString(),
        expectedNextRunAt: new Date(current.nextRunAt!.getTime() - 60_000).toISOString(),
      }
      const moved = new Date(Date.now() + 120_000)
      const apply = () =>
        action === "move"
          ? scheduler.rescheduleNextOccurrence(current.id, moved, expected)
          : scheduler.skipNextOccurrence(current.id, expected)
      expect(await apply()).toBeNull()
      expect(port.deleteSystemTask).not.toHaveBeenCalled()
      expect((await schedulerDb.getTask(current.id))?.nextRunAt).toEqual(current.nextRunAt)
      expected.expectedNextRunAt = current.nextRunAt!.toISOString()
      expect(await apply()).not.toBeNull()
      expect(port.deleteSystemTask).toHaveBeenCalledTimes(1)
    }
  )
  it.each(["once", "interval"] as const)(
    "T066 refuses moving %s to the deadline before removing the mirror or replacing the slot",
    async (kind) => {
      const port = mirror()
      const endAt = new Date(Date.now() + 180_000)
      const task = { ...managed(), endAt }
      if (kind === "once") task.trigger = { type: "once", runAt: task.nextRunAt }
      await schedulerDb.createTask(task)
      for (const when of [endAt, new Date(+endAt + 1)]) {
        await expect(scheduler.rescheduleNextOccurrence(task.id, when)).rejects.toThrow(/endAt/)
      }
      expect(port.deleteSystemTask).not.toHaveBeenCalled()
      expect(await schedulerDb.getTask(task.id)).toMatchObject({
        nextRunAt: task.nextRunAt,
        promotion: task.promotion,
      })
      const justBefore = new Date(+endAt - 1)
      const updated = await scheduler.rescheduleNextOccurrence(task.id, justBefore)
      expect(updated?.nextRunAt).toEqual(justBefore)
      expect(port.deleteSystemTask).toHaveBeenCalledTimes(1)
    }
  )

  it("hands a moved one-shot back to the local clock only after native removal succeeds", async () => {
    const port = mirror()
    const task = managed()
    task.trigger = { type: "once", runAt: task.nextRunAt }
    await schedulerDb.createTask(task)
    const moved = new Date(Date.now() + 120_000)
    port.deleteSystemTask.mockRejectedValueOnce(new Error("OS busy"))
    await expect(scheduler.rescheduleNextOccurrence(task.id, moved)).rejects.toThrow("OS busy")
    expect((await scheduler.getTask(task.id))?.nextRunAt).toEqual(task.nextRunAt)
    const updated = await scheduler.rescheduleNextOccurrence(task.id, moved)
    expect(updated?.promotion).toBeUndefined()
    expect(updated?.nextRunAt).toEqual(moved)
    expect(port.deleteSystemTask).toHaveBeenCalledTimes(2)
    expect(scheduler.getStatus().scheduledCount).toBe(1)
  })
})

it.each(["background-command", "monitor"] as const)(
  "T005 T033 %s jobs survive edits but never belong to the imported task",
  async (type) => {
    registerTaskExecutor(type, async () => ({ success: true }))
    const host = globalThis as Record<string, unknown>
    host.__COGNIA_HEADLESS__ = true
    try {
      const input = liveDraft({
        type,
        status: "paused",
        payload:
          type === "background-command"
            ? { command: "fixture", cwd: "/workspace", maxRuntimeMs: 1000 }
            : { condition: { kind: "jobExit", jobId: "selected-job" } },
      })
      const task = await scheduler.createTask(input)
      expect(task.processRevision).toEqual(expect.any(String))
      const owner = scheduledProcessOwner(task, schedulerDb.accountScope)
      const edited = await scheduler.updateTask(task.id, { name: "renamed" })
      expect(edited?.processRevision).toBe(task.processRevision)
      expect(scheduledProcessOwner(edited!, schedulerDb.accountScope)).toBe(owner)
      const file = await scheduler.exportTasks([task.id])
      expect(file.tasks[0]).not.toHaveProperty("processRevision")
      const result = await scheduler.importTasks(
        { ...file, tasks: [{ ...file.tasks[0], processRevision: task.processRevision }] },
        "replace"
      )
      expect(result).toMatchObject({ imported: 1, errors: [] })
      const current = await schedulerDb.getTask(task.id)
      expect(current?.createdAt).toEqual(task.createdAt)
      expect(current?.processRevision).toEqual(expect.any(String))
      expect(scheduledProcessOwner(current!, schedulerDb.accountScope)).not.toBe(owner)
    } finally {
      delete host.__COGNIA_HEADLESS__
      unregisterTaskExecutor(type)
    }
  }
)

it.each(["follower", "handoff", "concurrent", "repeated"] as const)(
  "T044 a process overrun has one stop and one receipt (%s)",
  async (scenario) => {
    await withSchedulingPair(async (peer, _arm, _clock, handoff) => {
      const task = liveDraft({ type: "background-command", payload: { maxRuntimeMs: 1000 } })
      await schedulerDb.createTask(task)
      const job = {
        id: "overrun-once",
        owner: {
          kind: "scheduledTask",
          taskId: scheduledProcessOwner(task, schedulerDb.accountScope),
        },
        status: "running",
        startedAtMs: Date.now() - 10000,
      }
      const sweep = (runner: typeof scheduler) =>
        (runner as unknown as { reapOverrunProcesses(): Promise<void> }).reapOverrunProcesses()
      const before = mockKillJob.mock.calls.length
      const list = mockListJobs.getMockImplementation()
      const kill = mockKillJob.getMockImplementation()
      try {
        mockListJobs.mockResolvedValue([job])
        mockKillJob.mockResolvedValue({ ...job, status: "killed", stopInitiated: true })
        if (scenario === "handoff") {
          mockListJobs.mockImplementationOnce(async () => {
            await handoff()
            return [job]
          })
          await sweep(scheduler)
          expect(mockKillJob.mock.calls).toHaveLength(before)
          await sweep(peer)
        } else if (scenario === "follower") {
          await sweep(peer)
          expect(mockKillJob.mock.calls).toHaveLength(before)
          await sweep(scheduler)
        } else if (scenario === "concurrent") {
          await Promise.all([sweep(scheduler), sweep(scheduler)])
        } else {
          await sweep(scheduler)
          await handoff()
          await sweep(peer)
        }
        expect(mockKillJob.mock.calls).toHaveLength(before + 1)
        expect(
          (await schedulerDb.getTaskExecutions(task.id)).filter(
            (execution) => execution.terminalReason === "runtime-exceeded"
          )
        ).toHaveLength(1)
      } finally {
        mockListJobs.mockImplementation(list!)
        mockKillJob.mockImplementation(kill!)
      }
    })
  }
)

it.each(["removed", "new-owner", "disabled", "extended"] as const)(
  "T005 T033 the process cap is rechecked after the supervisor read (%s)",
  async (action) => {
    const task = liveDraft({ type: "background-command", payload: { maxRuntimeMs: 1000 } })
    await schedulerDb.createTask(task)
    const job = {
      id: "first-job",
      owner: {
        kind: "scheduledTask",
        taskId: scheduledProcessOwner(task, schedulerDb.accountScope),
      },
      status: "running",
      startedAtMs: Date.now() - 10000,
    }
    mockListJobs.mockImplementationOnce(async () => {
      if (action === "removed" || action === "new-owner") {
        expect(await schedulerDb.deleteTask(task.id)).toBe(true)
        if (action === "new-owner")
          await schedulerDb.createTask({
            ...task,
            createdAt: new Date(task.createdAt.getTime() + 1),
          })
      } else {
        await schedulerDb.updateTask({
          ...task,
          payload: action === "disabled" ? {} : { maxRuntimeMs: 60000 },
        })
      }
      return [job]
    })
    const count = mockKillJob.mock.calls.length
    await (scheduler as unknown as { reapOverrunProcesses(): Promise<void> }).reapOverrunProcesses()
    expect(mockKillJob.mock.calls).toHaveLength(count)
    expect(await schedulerDb.getTaskExecutions(task.id)).toHaveLength(0)
  }
)

it.each(["recreate", "same-date replacement", "pause", "edit", "claimed one-shot"])(
  "T005 T033 T044 records a confirmed stop only for the same process owner during %s",
  async (change) => {
    const task = liveDraft({
      processRevision: "first",
      definitionRevision: "before",
      type: "background-command",
      payload: { command: "test", cwd: "/workspace", maxRuntimeMs: 1000 },
      ...(change === "claimed one-shot"
        ? { trigger: { type: "once" as const, runAt: new Date() }, nextRunAt: undefined }
        : {}),
    })
    await schedulerDb.createTask(task)
    const job = {
      id: "stopping-job",
      owner: {
        kind: "scheduledTask",
        taskId: scheduledProcessOwner(task, schedulerDb.accountScope),
      },
      status: "running",
      startedAtMs: Date.now() - 20000,
    }
    mockListJobs.mockResolvedValueOnce([job])
    mockKillJob.mockImplementationOnce(async () => {
      if (change === "pause") await scheduler.pauseTask(task.id)
      else if (change === "edit")
        await scheduler.updateTask(task.id, {
          name: "edited",
          trigger: { type: "interval", intervalMs: 120_000 },
        })
      else if (change !== "claimed one-shot") {
        await schedulerDb.deleteTask(task.id)
        await schedulerDb.createTask(
          change === "recreate"
            ? { ...task, createdAt: new Date(task.createdAt.getTime() + 1) }
            : { ...task, processRevision: "replacement" }
        )
      }
      return { ...job, status: "killed", stopInitiated: true }
    })
    await (scheduler as unknown as { reapOverrunProcesses(): Promise<void> }).reapOverrunProcesses()
    expect(mockKillJob).toHaveBeenCalledWith(job.id)
    const current = await schedulerDb.getTask(task.id)
    const executions = await schedulerDb.getTaskExecutions(task.id)
    if (change === "edit" || change === "pause" || change === "claimed one-shot") {
      if (change !== "claimed one-shot")
        expect(current?.definitionRevision).not.toBe(task.definitionRevision)
      expect(current?.processRevision).toBe(task.processRevision)
      if (change === "edit") expect(current?.name).toBe("edited")
      else expect(current?.status).toBe(change === "pause" ? "paused" : "active")
      expect(executions).toEqual([
        expect.objectContaining({
          id: "runtime-exceeded:stopping-job",
          status: "cancelled",
          terminalReason: "runtime-exceeded",
        }),
      ])
    } else expect(executions).toHaveLength(0)
    expect(current?.runCount).toBe(0)
  }
)

it.each([
  ["exited", false, 0],
  ["running", true, 0],
  ["interrupted", false, 0],
  ["failed", false, 0],
  ["killed", true, 1],
  ["killed", false, 0],
  ["killed", undefined, 0],
] as const)(
  "T044 records a runtime limit only after confirmed kill (received %s, stop initiated %s)",
  async (status, stopInitiated, expected) => {
    const task = liveDraft({ type: "background-command", payload: { maxRuntimeMs: 1000 } })
    await schedulerDb.createTask(task)
    const job = {
      id: "fake-job",
      owner: {
        kind: "scheduledTask",
        taskId: scheduledProcessOwner(task, schedulerDb.accountScope),
      },
      status: "running",
      startedAtMs: Date.now() - 10000,
    }
    mockListJobs.mockResolvedValueOnce([job])
    mockKillJob.mockResolvedValueOnce({
      ...job,
      status,
      stopInitiated,
      exitCode: status === "exited" ? 0 : undefined,
    })
    await (scheduler as unknown as { reapOverrunProcesses(): Promise<void> }).reapOverrunProcesses()
    expect(mockKillJob).toHaveBeenCalledWith("fake-job")
    const history = await schedulerDb.getTaskExecutions(task.id)
    expect(history.filter((run) => run.terminalReason === "runtime-exceeded")).toHaveLength(
      expected
    )
  }
)

it("records a process that the Host stopped at its limit, once", async () => {
  const task = liveDraft({ type: "background-command", payload: { maxRuntimeMs: 60_000 } })
  await schedulerDb.createTask(task)
  const endedAtMs = Date.now() - 5_000
  const job = {
    id: "stopped-by-host",
    owner: { kind: "scheduledTask", taskId: scheduledProcessOwner(task, schedulerDb.accountScope) },
    status: "killed",
    stoppedBy: "expired",
    startedAtMs: endedAtMs - 60_000,
    endedAtMs,
  }
  const sweep = () =>
    (scheduler as unknown as { reapOverrunProcesses(): Promise<void> }).reapOverrunProcesses()
  const list = mockListJobs.getMockImplementation()
  const kills = mockKillJob.mock.calls.length
  try {
    mockListJobs.mockResolvedValue([job])
    await sweep()
    await sweep()
    const history = await schedulerDb.getTaskExecutions(task.id)
    expect(history).toEqual([
      expect.objectContaining({
        id: "runtime-exceeded:stopped-by-host",
        status: "cancelled",
        terminalReason: "runtime-exceeded",
      }),
    ])
    expect(mockKillJob.mock.calls).toHaveLength(kills)
  } finally {
    mockListJobs.mockImplementation(list!)
  }
})

describe("reserved starts and durable retries", () => {
  const retryTask = async (overrides: Partial<ScheduledTask> = {}) => {
    const task = liveDraft({ payload: { target: "stored" }, ...overrides })
    Object.assign(task.config, { maxRetries: 1, retryDelay: 60_000, maxRetryDelay: 60_000 })
    await schedulerDb.createTask(task)
    return task
  }
  const pendingRetry = async (id: string) => {
    const rows = await schedulerDb.listTasksWithPendingStarts()
    const retry = rows
      .find((row) => row.task.id === id)
      ?.pending.find((row) => row.kind === "retry")
    if (!retry) throw new Error("Missing pending retry")
    return retry
  }
  it("T007 a stale authority lookup leaves a replacement retry armed", async () => {
    const clock = controlledTiming()
    await restartScheduler(clock.driver)
    const disarm = jest.spyOn(clock.driver, "disarm")
    const task = await retryTask({ definitionRevision: "original" })
    const execute = jest.fn(async () => ({ success: false, error: "transient" }))
    registerTaskExecutor("test", execute)
    await scheduler.runTaskNow(task.id)
    await pendingRetry(task.id)
    await schedulerDb.deleteTask(task.id)
    const read = holdCall("getTask", "reconcileTimingAuthority")
    const reconcile = scheduler.reconcileTimingAuthority()
    try {
      await read.entered
      await scheduler.createTask(task)
      await scheduler.runTaskNow(task.id)
      disarm.mockClear()
    } finally {
      read.release()
      await reconcile
    }
    expect(disarm).not.toHaveBeenCalledWith("retry:" + task.id)
    const retry = await pendingRetry(task.id)
    clock.fire("retry:" + task.id, retry.availableAt.getTime())
    await until(
      async () => (await schedulerDb.getExecution(retry.executionId))?.status === "failed",
      "replacement retry completed"
    )
    expect(execute).toHaveBeenCalledTimes(3)
  })

  it("runs both reserved starts before closing the exhausted schedule", async () => {
    const clock = controlledTiming()
    await restartScheduler(clock.driver)
    const hold = latch(),
      entered = latch()
    const task = liveDraft({
      config: { ...draft().config, maxRuns: 2, overlapPolicy: "queue-all" },
    })
    await schedulerDb.createTask(task)
    const executor = jest.fn(async () => {
      entered.release()
      await hold.promise
      return { success: true }
    })
    registerTaskExecutor("test", executor)
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: task.nextRunAt! })
    clock.fire(task.id, task.nextRunAt!.getTime())
    try {
      await entered.promise
      const second = (await schedulerDb.getTask(task.id))!.nextRunAt!
      jest.setSystemTime(second)
      clock.fire(task.id, second.getTime())
      await until(
        async () => (await schedulerDb.getTask(task.id))?.runCount === 2,
        "second slot reserved"
      )
      await until(
        () =>
          (scheduler as unknown as { queues: Map<string, unknown[]> }).queues.get(task.id)
            ?.length === 1,
        "reserved slot queued"
      )
    } finally {
      hold.release()
    }
    await until(
      async () => (await schedulerDb.getTask(task.id))?.status === "expired",
      "both reservations finished"
    )
    clock.fire(task.id, task.nextRunAt!.getTime() + 120_000)
    await sweep()
    expect(await scheduler.getTask(task.id)).toMatchObject({
      runCount: 2,
      successCount: 2,
      status: "expired",
    })
    expect(executor).toHaveBeenCalledTimes(2)
  })
  it.each(["queue-all", "skip"] as const)(
    "keeps one retry runnable under %s at full capacity",
    async (overlapPolicy) => {
      mockPolicy.maxConcurrentExecutions = 1
      const clock = controlledTiming()
      await restartScheduler(clock.driver)
      const a = await retryTask({ config: { ...draft().config, overlapPolicy } })
      const b = liveDraft({ id: "busy" })
      await schedulerDb.createTask(b)
      const started: string[] = []
      const entered = latch(),
        hold = latch()
      registerTaskExecutor("test", async (task, run) => {
        started.push(task.id + "/" + run.retryAttempt)
        if (task.id === b.id) {
          entered.release()
          await hold.promise
        }
        return { success: started.length > 1 }
      })
      const failed = await scheduler.runTaskNow(a.id)
      const busy = scheduler.runTaskNow(b.id)
      try {
        await entered.promise
        clock.fire("retry:" + a.id, failed!.retryScheduledAt!.getTime())
        await settle(35)
        expect(started).toHaveLength(2)
      } finally {
        hold.release()
        await busy
      }
      await until(
        async () =>
          (await schedulerDb.getTaskExecutions(a.id)).some(
            (run) => run.status === "completed" && run.retryAttempt === 1
          ),
        "deferred retry admitted"
      )
      await until(() => scheduler.getActiveWorkCount() === 0, "retry released")
      expect((await scheduler.runTaskNow(a.id))?.status).toBe("completed")
      expect(started).toEqual([a.id + "/0", b.id + "/0", a.id + "/1", a.id + "/0"])
      expect(await rawPendingStarts(a.id)).toBeUndefined()
    }
  )
  it.each(["event", "run-now"] as const)(
    "replays the same %s inputs across a restart",
    async (type) => {
      const task = await retryTask(
        type === "event" ? { trigger: { type: "event", eventType: "audit" } } : {}
      )
      const inputs: ScheduledTask["payload"][] = []
      registerTaskExecutor("test", async (t) => {
        inputs.push(t.payload)
        return { success: inputs.length > 1 }
      })
      if (type === "event")
        await scheduler.fireEventTasks("audit", "source", { eventId: "event-1" })
      else await scheduler.runTaskNow(task.id, { payload: { target: "requested" } })
      await until(
        async () => !!(await rawPendingStarts(task.id))?.includes('"kind":"retry"'),
        "retry persisted"
      )
      const retry = await pendingRetry(task.id)
      const clock = controlledTiming()
      await restartScheduler(clock.driver)
      clock.fire("retry:" + task.id, retry.availableAt.getTime())
      await until(
        async () => (await schedulerDb.getExecution(retry.executionId))?.status === "completed",
        "recovered retry completed"
      )
      if (type === "event") expect(inputs[0]?.event).toBeDefined()
      else expect(inputs[0]?.target).toBe("requested")
      expect(inputs[1]).toEqual(inputs[0])
    }
  )
  it.each(["lossy", "oversize", "persistence"] as const)(
    "marks retry unavailable for %s inputs without blocking future runs",
    async (reason) => {
      const clock = controlledTiming()
      await restartScheduler(clock.driver)
      const arm = jest.spyOn(clock.driver, "arm")
      const task = await retryTask()
      if (reason === "persistence")
        jest
          .spyOn(SchedulerDatabase.prototype, "addPendingStart")
          .mockRejectedValueOnce(new Error("disk full"))
      const executor = jest.fn(async () => ({ success: false, error: "transient" }))
      registerTaskExecutor("test", executor)
      const payload = {
        target:
          reason === "lossy" ? new Date() : reason === "oversize" ? "档".repeat(6000) : "valid",
      }
      const failed = await scheduler.runTaskNow(task.id, { payload })
      expect(failed).toMatchObject({ status: "failed", terminalReason: "retry-unavailable" })
      expect(failed?.retryScheduledAt).toBeUndefined()
      expect(await rawPendingStarts(task.id)).toBeUndefined()
      expect(arm).not.toHaveBeenCalledWith("retry:" + task.id, expect.anything())
      expect((await schedulerDb.getExecution(failed!.id))?.terminalReason).toBe("retry-unavailable")
      await scheduler.runTaskNow(task.id)
      expect(executor).toHaveBeenCalledTimes(2)
    }
  )
  it("hands a retry created in a follower to the existing timing leader", async () => {
    await withSchedulingPair(async (follower, arm, clock) => {
      const task = await retryTask()
      const executor = jest.fn(async (_t: ScheduledTask, run: TaskExecution) => ({
        success: run.retryAttempt !== 0,
      }))
      registerTaskExecutor("test", executor)
      const failed = await follower.runTaskNow(task.id)
      const start = await pendingRetry(task.id)
      expect(arm).toHaveBeenCalledWith("retry:" + task.id, failed?.retryScheduledAt?.getTime())
      clock.fire("retry:" + task.id, start.availableAt.getTime())
      await until(
        async () => (await schedulerDb.getExecution(start.executionId))?.status === "completed",
        "retry on timing leader"
      )
      expect(executor).toHaveBeenCalledTimes(2)
    })
  })
  it("keeps the original retry arguments if the executor mutates a nested input", async () => {
    const clock = controlledTiming()
    await restartScheduler(clock.driver)
    const task = await retryTask()
    const inputs: string[] = []
    registerTaskExecutor("test", async (current) => {
      const args = current.payload!.args as { operation: string }
      inputs.push(args.operation)
      args.operation = "modified"
      return { success: inputs.length > 1 }
    })
    const first = await scheduler.runTaskNow(task.id, {
      payload: { args: { operation: "original" } },
    })
    clock.fire("retry:" + task.id, first!.retryScheduledAt!.getTime())
    await until(() => inputs.length === 2, "follow-up admitted")
    expect(inputs).toEqual(["original", "original"])
  })
  it("T045 T108 binds a delayed retry cancellation to its revision after restart", async () => {
    const task = await retryTask()
    registerTaskExecutor("test", async () => ({ success: false, error: "transient" }))
    await scheduler.runTaskNow(task.id)
    const retry = await pendingRetry(task.id)
    expect(retry.runRevision).toEqual(expect.any(String))
    expect(retry.runRevision).not.toBe(retry.originRunRevision)
    await restartScheduler(controlledTiming().driver)
    for (const revision of [null, "another"]) {
      await expect(
        scheduler.cancelExecution(retry.executionId, task.id, revision)
      ).resolves.toEqual({
        cancelled: false,
        reason: "not-found",
      })
    }
    await expect(
      scheduler.cancelExecution(retry.executionId, task.id, retry.runRevision)
    ).resolves.toEqual({ cancelled: true })
    expect(await schedulerDb.getExecution(retry.executionId)).toMatchObject({
      status: "cancelled",
      runRevision: retry.runRevision,
    })
  })

  it("withdraws a delayed retry by its execution id including after restart", async () => {
    const task = await retryTask()
    const executor = jest.fn(async () => ({ success: false, error: "transient" }))
    registerTaskExecutor("test", executor)
    await scheduler.runTaskNow(task.id)
    const retry = await pendingRetry(task.id)
    expect(await scheduler.cancelExecution(retry.executionId, "other")).toMatchObject({
      cancelled: false,
      reason: "task-mismatch",
    })
    expect(await scheduler.cancelExecution(retry.executionId, task.id)).toEqual({ cancelled: true })
    const clock = controlledTiming()
    await restartScheduler(clock.driver)
    clock.fire("retry:" + task.id, retry.availableAt.getTime())
    await sweep()
    expect(await schedulerDb.getExecution(retry.executionId)).toMatchObject({
      status: "cancelled",
      terminalReason: "user-cancelled",
    })
    expect(await rawPendingStarts(task.id)).toBeUndefined()
    expect(executor).toHaveBeenCalledTimes(1)
  })
  it("recovers a previously declined retry on gaining authority, once", async () => {
    const task = await retryTask()
    registerTaskExecutor("test", async () => ({ success: false, error: "transient" }))
    await scheduler.runTaskNow(task.id)
    const retry = await pendingRetry(task.id)
    scheduler.stop()
    const clock = controlledTiming()
    const arms = jest.spyOn(clock.driver, "arm")
    scheduler = createTaskScheduler(clock.driver)
    let authority = false
    jest
      .spyOn(
        scheduler as unknown as { isTimingAuthorityFor(task: ScheduledTask): boolean },
        "isTimingAuthorityFor"
      )
      .mockImplementation(() => authority)
    await scheduler.initialize()
    expect(arms).not.toHaveBeenCalledWith("retry:" + task.id, expect.any(Number))
    authority = true
    await scheduler.reconcileTimingAuthority()
    await scheduler.reconcileTimingAuthority()
    await sweep()
    expect(arms.mock.calls.filter(([id]) => id === "retry:" + task.id)).toEqual([
      ["retry:" + task.id, retry.availableAt.getTime()],
    ])
  })
  it("settles a held reservation whose first dispatch would cross endAt", async () => {
    const slot = new Date(Date.now() - 10)
    const task = liveDraft({ nextRunAt: slot, endAt: new Date(Date.now() + 1000) })
    await schedulerDb.createTask(task)
    await schedulerDb.claimTaskSlot(task.id, slot, new Date(slot.getTime() + 60_000), {
      executionId: "undispatched",
      triggerSource: "schedule",
    })
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: task.endAt!.getTime() + 1 })
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", executor)
    await restartScheduler()
    await settle(60)
    expect(await schedulerDb.getExecution("undispatched")).toMatchObject({
      terminalReason: "ended",
    })
    expect(await rawPendingStarts(task.id)).toBeUndefined()
    expect(executor).not.toHaveBeenCalled()
  })
  it("closes a one-shot blocked by capacity before and after a restart", async () => {
    mockPolicy.maxConcurrentExecutions = 1
    const clock = controlledTiming()
    await restartScheduler(clock.driver)
    const entered = latch(),
      hold = latch()
    registerTaskExecutor("test", async () => {
      entered.release()
      await hold.promise
      return { success: true }
    })
    const b = liveDraft({ id: "busy" })
    await schedulerDb.createTask(b)
    const busy = scheduler.runTaskNow(b.id)
    const slot = new Date(Date.now() - 1)
    const task = liveDraft({ trigger: { type: "once", runAt: slot }, nextRunAt: slot })
    try {
      await entered.promise
      await schedulerDb.createTask(task)
      clock.fire(task.id, slot.getTime())
      await until(
        async () => (await schedulerDb.getTaskExecutions(task.id)).length > 0,
        "slot answered"
      )
      expect((await schedulerDb.getTaskExecutions(task.id))[0]).toMatchObject({
        status: "skipped",
        terminalReason: "concurrency-blocked",
        runRevision: expect.any(String),
      })
      expect(await rawPendingStarts(task.id)).toBeUndefined()
    } finally {
      hold.release()
      await busy
    }
    await sweep()
    expect(await scheduler.getTask(task.id)).toMatchObject({
      status: "expired",
      lastTerminalReason: "concurrency-blocked",
    })
    await restartScheduler()
    expect(await scheduler.getTask(task.id)).toMatchObject({
      status: "expired",
      nextRunAt: undefined,
    })
  })
})

describe("monitor rule revisions", () => {
  const matches = (pattern: string, matchCount = 2) => ({
    mode: "output-matches" as const,
    pattern,
    matchCount,
  })
  const monitored = async () => {
    const task = liveDraft({
      payload: { site: "first" },
      config: { ...draft().config, stopCondition: matches("alpha") },
    })
    await schedulerDb.createTask(task)
    return task
  }
  it("keeps hits across a rename and resets them on a rule edit", async () => {
    const task = await monitored()
    let text = "alpha"
    registerTaskExecutor("test", async () => ({ success: true, output: { text } }))
    await scheduler.runTaskNow(task.id)
    expect(
      (await scheduler.updateTask(task.id, { name: "renamed" }))?.monitorState?.stopConditionMatches
    ).toBe(1)
    await scheduler.updateTask(task.id, { config: { stopCondition: matches("beta") } })
    text = "beta"
    await scheduler.runTaskNow(task.id)
    expect(await scheduler.getTask(task.id)).toMatchObject({
      status: "active",
      monitorState: { stopConditionMatches: 1 },
    })
    await scheduler.runTaskNow(task.id)
    expect(await scheduler.getTask(task.id)).toMatchObject({
      status: "paused",
      lastTerminalReason: "condition-met",
      monitorState: { stopConditionMatches: 2 },
    })
  })
  it("announces the first identical reading of a different target", async () => {
    const task = await monitored()
    await scheduler.updateTask(task.id, {
      notification: { onComplete: true, notifyOnlyOnChange: true },
    })
    registerTaskExecutor("test", async () => ({ success: true, output: { text: "online" } }))
    const spy = jest.mocked(notifyTaskEvent)
    spy.mockClear()
    await scheduler.runTaskNow(task.id)
    const same = await scheduler.runTaskNow(task.id)
    expect(same?.delivery?.channels[0].reason).toBe("unchanged")
    await scheduler.updateTask(task.id, { payload: { site: "second" } })
    const changed = await scheduler.runTaskNow(task.id)
    expect(changed?.delivery?.channels[0]?.reason).not.toBe("unchanged")
    expect(spy.mock.calls.filter(([, , type]) => type === "complete")).toHaveLength(2)
  })
  it("keeps an old response in history without letting it settle against a new target", async () => {
    const task = await monitored()
    const entered = latch(),
      hold = latch()
    registerTaskExecutor("test", async (t) => {
      entered.release()
      await hold.promise
      return { success: true, output: { text: "beta", site: t.payload?.site } }
    })
    const first = scheduler.runTaskNow(task.id)
    await entered.promise
    try {
      await scheduler.updateTask(task.id, {
        payload: { site: "second" },
        config: { stopCondition: matches("beta", 1) },
      })
    } finally {
      hold.release()
    }
    const result = await first
    expect((await schedulerDb.getExecution(result!.id))?.output).toMatchObject({ site: "first" })
    expect(await scheduler.getTask(task.id)).toMatchObject({
      status: "active",
      monitorState: undefined,
    })
    await scheduler.runTaskNow(task.id)
    expect(await scheduler.getTask(task.id)).toMatchObject({
      status: "paused",
      monitorState: { stopConditionMatches: 1 },
    })
  })
  it("atomically counts two overlapping successful readings, once per execution", async () => {
    const task = await monitored()
    const updated = await scheduler.updateTask(task.id, {
      config: { stopCondition: { mode: "on-success", matchCount: 2 }, overlapPolicy: "allow" },
    })
    const entered = latch(),
      hold = latch()
    let calls = 0
    registerTaskExecutor("test", async () => {
      if (++calls === 2) entered.release()
      await hold.promise
      return { success: true, output: { text: "test" } }
    })
    const running = Promise.all([scheduler.runTaskNow(task.id), scheduler.runTaskNow(task.id)])
    await entered.promise
    hold.release()
    const [a, b] = await running
    expect([a?.status, b?.status]).toEqual(["completed", "completed"])
    const check = async () =>
      expect(await scheduler.getTask(task.id)).toMatchObject({
        status: "paused",
        successCount: 2,
        runCount: 2,
        lastTerminalReason: "condition-met",
        monitorState: { stopConditionMatches: 2 },
      })
    await check()
    const runtime = scheduler as unknown as {
      updateTaskStats(task: ScheduledTask, run: TaskExecution): Promise<unknown>
    }
    await runtime.updateTaskStats(updated!, b!)
    await check()
  })
})

describe("missed-run admission and accounting", () => {
  const lagging = (id: string, late: number) =>
    liveDraft({
      id,
      nextRunAt: new Date(Date.now() - late),
      config: { ...draft().config, missedRunPolicy: "latest", catchupWindowMs: 1000 },
    })
  it("finds the latest eligible second beyond 10,000 intervals with a distant exclusion", async () => {
    const now = Date.now()
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now })
    const first = new Date(now - 12345_200)
    const task = liveDraft({
      nextRunAt: first,
      createdAt: new Date(first.getTime() - 1000),
      trigger: { type: "interval", intervalMs: 1000, excludedDates: ["2040-01-01"] },
      config: { ...draft().config, missedRunPolicy: "latest", maxMissedRuns: 1 },
    })
    await schedulerDb.createTask(task)
    const times: number[] = []
    registerTaskExecutor("test", async (_task, run) => {
      times.push(run.scheduledFor!.getTime())
      return { success: true }
    })
    await sweep()
    expect(times).toEqual([now - 200])
    expect((await scheduler.getTask(task.id))?.nextRunAt?.getTime()).toBe(now + 800)
  })
  it("records 10 missed, 2 replayed and 8 dropped without 8 extra history rows", async () => {
    const task = lagging("ten", 548_000)
    Object.assign(task.config, {
      missedRunPolicy: "bounded-all",
      maxMissedRuns: 2,
      catchupWindowMs: 86400_000,
    })
    await schedulerDb.createTask(task)
    registerTaskExecutor("test", async () => ({ success: true }))
    await sweep()
    const current = await scheduler.getTask(task.id)
    const { toUnified } = await import("./sources/app-task-mapper")
    expect(toUnified(current!).missedSummary).toMatchObject({
      missedCount: 10,
      replayedCount: 2,
      skippedCount: 8,
      expiredCount: 0,
      policy: "bounded-all",
      startAt: task.nextRunAt!.getTime(),
      endAt: task.nextRunAt!.getTime() + 540_000,
    })
    expect(await schedulerDb.getTaskExecutions(task.id)).toHaveLength(2)
  })
  it.each([1, 5])(
    "uses the available %i slots and rechecks the next task's window",
    async (cap) => {
      mockPolicy.maxConcurrentExecutions = cap
      await restartScheduler()
      const now = Date.now()
      jest.useFakeTimers({ ...FAKE_DATE_ONLY, now })
      const a = lagging("a", 15_000),
        b = lagging("b", 220)
      a.config.catchupWindowMs = 120_000
      await schedulerDb.createTask(a)
      await schedulerDb.createTask(b)
      const waitA = latch(),
        started = latch()
      const calls: string[] = []
      registerTaskExecutor("test", async (t) => {
        calls.push(t.id)
        if (t.id === "a") {
          started.release()
          await waitA.promise
        }
        return { success: true }
      })
      const scan = sweep()
      try {
        await started.promise
        await settle(70)
        expect(calls).toEqual(cap === 1 ? ["a"] : ["a", "b"])
      } finally {
        jest.setSystemTime(now + 1100)
        waitA.release()
        await scan
      }
      const [run] = await schedulerDb.getTaskExecutions("b")
      if (cap === 1) {
        expect(calls).toEqual(["a"])
        expect(run).toMatchObject({ status: "skipped", terminalReason: "catchup-window-expired" })
      } else expect(run.status).toBe("completed")
    }
  )
  it("T129 a replacement that ages out while reading its targets cannot cancel another run", async () => {
    const now = Date.now()
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now })
    const task = lagging("expired-replacement", 300)
    task.config.overlapPolicy = "cancel-previous"
    await schedulerDb.createTask(task)
    const release = latch()
    let signal: AbortSignal | undefined
    registerTaskExecutor("test", async (_task, _run, abort) => {
      signal = abort
      abort.addEventListener("abort", release.release, { once: true })
      await release.promise
      return { success: true }
    })
    const active = scheduler.runTaskNow(task.id)
    try {
      await until(() => !!signal, "live executor")
      const db = SchedulerDatabase.prototype
      const read = db.getReplacementTargets
      jest.spyOn(db, "getReplacementTargets").mockImplementationOnce(async function (
        this: SchedulerDatabase,
        ...args
      ) {
        const result = await read.apply(this, args)
        jest.setSystemTime(now + 1200)
        return result
      })
      await sweep()
      expect(signal?.aborted).toBe(false)
      expect(await schedulerDb.getTaskExecutions(task.id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ status: "skipped", terminalReason: "catchup-window-expired" }),
        ])
      )
    } finally {
      release.release()
      await active
    }
    expect((await active)?.status).toBe("completed")
  })

  it("rejects a slot that aged past the limit during the start gate", async () => {
    const now = Date.now()
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now })
    const task = lagging("aging", 300)
    task.config.maxRuns = 1
    task.notification.onStart = true
    await schedulerDb.createTask(task)
    jest.mocked(notifyTaskEvent).mockImplementationOnce(async () => {
      jest.setSystemTime(now + 1200)
    })
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", executor)
    await sweep()
    expect(executor).not.toHaveBeenCalled()
    expect((await schedulerDb.getTaskExecutions(task.id))[0]).toMatchObject({
      status: "skipped",
      terminalReason: "catchup-window-expired",
    })
    expect(await scheduler.getTask(task.id)).toMatchObject({
      runCount: 0,
      status: "active",
      nextRunAt: new Date(now + 59_700),
      missedSummary: { missedCount: 1, expiredCount: 1, replayedCount: 0, skippedCount: 0 },
    })
  })
})

it.each(["legacy", "admitted", "reopen"] as const)(
  "T022/T026 recovers undispatched interrupted retry (%s)",
  async (phase) => {
    const task = liveDraft()
    await schedulerDb.createTask(task)
    const retry = {
      kind: "retry" as const,
      executionId: "stale-retry",
      failedExecutionId: "first",
      attempt: 1,
      availableAt: new Date(Date.now() + 60_000),
    }
    await schedulerDb.addPendingStart(task.id, retry)
    const startBeforeCrash = await rawPendingStarts(task.id)
    const now = new Date()
    await schedulerDb.createExecution(
      {
        id: retry.executionId,
        runRevision: phase === "legacy" ? undefined : "assigned-before-restart",
        taskId: task.id,
        taskType: "test",
        taskName: "review",
        retryAttempt: 1,
        startedAt: now,
        triggerSource: "retry",
        status: "running",
        logs: [],
      },
      { preDispatch: true, admission: { id: "dead:former", task, limit: 1 } }
    )
    if (phase === "reopen") {
      await getDb().scheduledTasks.update(task.id, { pendingStarts: startBeforeCrash })
    }
    if (phase === "admitted") {
      expect((await schedulerDb.listTasksWithPendingStarts(task.id))[0].pending).toMatchObject([
        { runRevision: "assigned-before-restart" },
      ])
    }
    await getDb().scheduledTaskRuns.update(retry.executionId, { leaseUntil: 0 })
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", executor)
    const clock = controlledTiming()
    await restartScheduler(clock.driver)
    clock.fire("retry:" + task.id, retry.availableAt.getTime())
    await settle(80)
    await sweep()
    await settle(30)
    const row = await getDb().scheduledTaskRuns.get(retry.executionId)
    if (phase !== "legacy") expect(row?.runRevision).toBe("assigned-before-restart")
    expect({
      status: row?.status,
      dispatch: row?.dispatch,
      count: executor.mock.calls.length,
      pending: !!(await rawPendingStarts(task.id)),
    }).toMatchObject({ status: "completed", count: 1, pending: false })
  }
)
it.each(["slot", "retry", "queued"] as const)(
  "T037 a recovered %s preserves the run another scheduler is now following",
  async (kind) => {
    const task = liveDraft({ config: { ...draft().config, overlapPolicy: "queue-all" } })
    const id = "shared-run"
    await schedulerDb.createTask(task)
    await schedulerDb.addPendingStart(task.id, recoveryStart(kind, id))
    const peer = createTaskScheduler(timing())
    const following = latch()
    const finish = latch()
    const executor = jest.fn(
      async (_task: ScheduledTask, _run: TaskExecution, signal: AbortSignal) => {
        const host = followedRunHost(signal)
        if (await host.follow("peer-run")) following.release()
        await finish.promise
        return { success: true }
      }
    )
    registerTaskExecutor("test", executor)
    const read = holdCall("hasDispatchedExecution", "recover", async () => {
      await peer.initialize()
      await following.promise
    })
    const startup = restartScheduler()
    try {
      await read.entered
      const before = await rawPendingStarts(task.id)
      expect(before).toContain('"runId":"peer-run"')
      read.release()
      await startup
      expect(await rawPendingStarts(task.id)).toEqual(before)
      finish.release()
      await until(
        async () => (await schedulerDb.getExecution(id))?.status === "completed",
        "peer completion"
      )
      expect(executor).toHaveBeenCalledTimes(1)
      expect((await schedulerDb.getTask(task.id))?.successCount).toBe(1)
    } finally {
      finish.release()
      read.release()
      await startup
      await until(() => peer.getActiveWorkCount() === 0, "peer release")
      peer.stop()
    }
  }
)

it.each(["cancelled", "deleted", "completed", "unknown"] as const)(
  "T042/T043 retains only script exit metadata in the compact receipt after %s",
  async (mode) => {
    const task = liveDraft({ type: "script", config: { ...draft().config, maxRetries: 0 } })
    const entered = latch()
    const hold = latch()
    const cancelling = mode === "cancelled" || mode === "deleted"
    const metadata = {
      ...(mode !== "unknown" && { exit_code: cancelling ? 143 : 0 }),
      exit_unknown: mode === "unknown",
      cancelled: cancelling,
      stdout_truncated: true,
      stderr_truncated: false,
      duration_ms: 315,
      ...(mode === "unknown" && { job_id: "job-9" }),
    }
    const output = { ...metadata, stdout: "local script log", stderr: "local diagnostics" }
    registerTaskExecutor("script", async () => {
      entered.release()
      await hold.promise
      return { success: mode === "completed", output, retryable: false }
    })
    await schedulerDb.createTask(task)
    const globals = globalThis as Record<string, unknown>
    globals.__COGNIA_HEADLESS__ = true
    const running = scheduler.runTaskNow(task.id, { requestId: "receipt" })
    const id = "manual-receipt"
    try {
      await Promise.race([entered.promise, running])
      if (cancelling) {
        expect(await scheduler.cancelExecution(id, task.id)).toEqual({ cancelled: true })
        expect((await running)?.status).toBe("cancelled")
        expect(scheduler.getActiveWorkCount()).toBe(1)
        if (mode === "deleted") await scheduler.deleteTask(task.id)
      }
      hold.release()
      await running
      await until(() => scheduler.getActiveWorkCount() === 0, "script exit recorded")
      if (mode === "deleted") {
        expect(await getDb().scheduledTaskRuns.get(id)).toBeUndefined()
        expect(await schedulerDb.getTask(task.id)).toBeNull()
        return
      }
      const status = mode === "unknown" ? "failed" : mode
      expect(await schedulerDb.getExecution(id)).toMatchObject({ status, output })
      await getDb().scheduledTaskRuns.clear()
      const compact = await schedulerDb.getExecution(id)
      expect(compact?.status).toBe(status)
      expect(compact?.output).toEqual(metadata)
    } finally {
      hold.release()
      await running
      delete globals.__COGNIA_HEADLESS__
      unregisterTaskExecutor("script")
    }
  }
)
it("T001/T013 replacement retains the draining admission", async () => {
  const task = liveDraft()
  await schedulerDb.createTask(task)
  const entered = latch(),
    hold = latch()
  registerTaskExecutor("test", async () => {
    entered.release()
    await hold.promise
    return { success: true }
  })
  const first = scheduler.runTaskNow(task.id)
  try {
    await entered.promise
    const [run] = await schedulerDb.getTaskExecutions(task.id)
    expect(await scheduler.cancelExecution(run.id, task.id)).toEqual({ cancelled: true })
    await first
    expect((await getDb().scheduledTaskRuns.get(run.id))?.status).toBe("draining")
    const imported = await scheduler.importTasks({ version: 1, tasks: [task] }, "replace")
    expect({
      imported: imported.imported,
      live: await schedulerDb.listLiveTaskExecutionIds(task.id),
    }).toEqual({ imported: 0, live: [run.id] })
  } finally {
    hold.release()
    await first
    await settle(15)
  }
})
it("T011 recovers an interrupted queued start on restart", async () => {
  const task = liveDraft({ config: { ...draft().config, overlapPolicy: "queue-all" } })
  await schedulerDb.createTask(task)
  const queued = {
    kind: "queued" as const,
    executionId: "stale-queued",
    triggerSource: "run-now" as const,
    queuedAt: new Date(),
    expiresAt: new Date(Date.now() + 60_000),
  }
  await schedulerDb.addPendingStart(task.id, queued)
  await schedulerDb.createExecution(
    {
      id: queued.executionId,
      taskId: task.id,
      taskType: "test",
      taskName: "review",
      retryAttempt: 0,
      startedAt: new Date(),
      triggerSource: "run-now",
      status: "running",
      logs: [],
    },
    { preDispatch: true, admission: { id: "dead:former", task, limit: 1 } }
  )
  await getDb().scheduledTaskRuns.update(queued.executionId, { leaseUntil: 0 })
  const executor = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", executor)
  await restartScheduler()
  await settle(40)
  await sweep()
  await settle(40)
  const row = await getDb().scheduledTaskRuns.get(queued.executionId)
  expect({
    status: row?.status,
    dispatch: row?.dispatch,
    count: executor.mock.calls.length,
    pending: !!(await rawPendingStarts(task.id)),
  }).toMatchObject({ status: "completed", count: 1, pending: false })
})
it("T002/T029 imports the exported recurring override as the next alarm", async () => {
  const task = liveDraft()
  await schedulerDb.createTask(task)
  const moved = new Date(Date.now() + 180_000)
  await scheduler.rescheduleNextOccurrence(task.id, moved)
  const blob = JSON.stringify(await scheduler.exportTasks())
  const saved = await scheduler.importTasks(JSON.parse(blob), "replace")
  expect(saved!.imported).toBe(1)
  expect(await schedulerDb.getTask(task.id)).toMatchObject({
    trigger: { nextRunOverride: { runAt: moved } },
    nextRunAt: moved,
  })
})
it("T008/T077 old leader loses authority before the external dispatch", async () => {
  const clock = controlledTiming()
  let leader = true
  let changed: (leader: boolean) => void = () => {}
  await restartScheduler({
    ...clock.driver,
    supportsLeaderElection: true,
    isLeader: () => leader,
    onLeaderChange: (cb) => {
      changed = cb
      return () => {}
    },
  } as import("@/types/scheduler").LeaderAwareTimingDriver)
  const entered = latch(),
    hold = latch()
  jest.mocked(notifyTaskEvent).mockImplementationOnce(async () => {
    entered.release()
    await hold.promise
  })
  const executor = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", executor)
  const runAt = new Date(Date.now() - 2)
  const task = liveDraft({
    trigger: { type: "once", runAt },
    nextRunAt: runAt,
    notification: { onStart: true, onComplete: false, onError: false },
  })
  await schedulerDb.createTask(task)
  clock.fire(task.id, runAt.getTime())
  await entered.promise
  leader = false
  changed(false)
  hold.release()
  await settle(60)
  const history = await schedulerDb.getTaskExecutions(task.id)
  expect({ calls: executor.mock.calls.length, status: history[0]?.status }).toMatchObject({
    calls: 0,
  })
})
it("T011 drains the persisted item if the submitting page closes", async () => {
  mockPolicy.maxConcurrentExecutions = 1
  await restartScheduler()
  const peer = createTaskScheduler(timing())
  await peer.initialize()
  const a = liveDraft({ id: "a" }),
    b = liveDraft({ id: "b", config: { ...draft().config, overlapPolicy: "queue-all" } })
  await schedulerDb.createTask(a)
  await schedulerDb.createTask(b)
  const entered = latch(),
    hold = latch(),
    calls: string[] = []
  registerTaskExecutor("test", async (task) => {
    calls.push(task.id)
    if (task.id === "a") {
      entered.release()
      await hold.promise
    }
    return { success: true }
  })
  const running = scheduler.runTaskNow("a")
  try {
    await entered.promise
    const queued = await peer.runTaskNow("b")
    expect(queued?.status).toBe("pending")
    expect(await rawPendingStarts("b")).toContain(queued!.id)
    peer.stop()
    hold.release()
    await running
    await sweep()
    await sweep()
    await settle(40)
    expect({ status: (await schedulerDb.getExecution(queued!.id))?.status, calls }).toEqual({
      status: "completed",
      calls: ["a", "b"],
    })
  } finally {
    hold.release()
    await running
    peer.stop()
  }
})
it("T008 revoked starter error cannot steal stats from the new owner", async () => {
  const clock = controlledTiming()
  await restartScheduler(clock.driver)
  const first = latch(),
    hold = latch(),
    next = latch(),
    finish = latch()
  jest.mocked(notifyTaskEvent).mockImplementationOnce(async () => {
    first.release()
    await hold.promise
    throw new Error("notification rejected")
  })
  const executor = jest.fn(async () => {
    next.release()
    await finish.promise
    return { success: true }
  })
  registerTaskExecutor("test", executor)
  const runAt = new Date(Date.now() - 20)
  const task = liveDraft({
    trigger: { type: "once", runAt },
    nextRunAt: runAt,
    notification: { onStart: true, onComplete: false, onError: false },
  })
  await schedulerDb.createTask(task)
  clock.fire(task.id, runAt.getTime())
  await first.promise
  const peer = createTaskScheduler(timing())
  try {
    await peer.initialize()
    await next.promise
    hold.release()
    await until(() => scheduler.getActiveWorkCount() === 0, "old owner released")
    await settle(20)
    finish.release()
    await until(
      async () => (await schedulerDb.getTaskExecutions(task.id))[0].status === "completed",
      "new owner settles"
    )
    const saved = await schedulerDb.getTask(task.id)
    expect({
      success: saved!.successCount,
      failure: saved!.failureCount,
      calls: executor.mock.calls.length,
    }).toEqual({ success: 1, failure: 0, calls: 1 })
  } finally {
    hold.release()
    finish.release()
    peer.stop()
  }
})
it("T008 revoked starter stopping cannot steal stats from the new owner", async () => {
  const clock = controlledTiming()
  await restartScheduler(clock.driver)
  const first = latch(),
    hold = latch(),
    next = latch(),
    finish = latch()
  jest
    .mocked(notifyTaskEvent)
    .mockClear()
    .mockImplementationOnce(async () => {
      first.release()
      await hold.promise
    })
  const executor = jest.fn(async () => {
    next.release()
    await finish.promise
    return { success: true }
  })
  registerTaskExecutor("test", executor)
  const runAt = new Date(Date.now() - 20)
  const task = liveDraft({
    trigger: { type: "once", runAt },
    nextRunAt: runAt,
    notification: { onStart: true, onComplete: false, onError: false },
  })
  await schedulerDb.createTask(task)
  clock.fire(task.id, runAt.getTime())
  await first.promise
  const peer = createTaskScheduler(timing())
  try {
    await peer.initialize()
    await next.promise
    scheduler.stop()
    hold.release()
    await until(() => scheduler.getActiveWorkCount() === 0, "old owner released")
    await settle(20)
    finish.release()
    await until(
      async () => (await schedulerDb.getTaskExecutions(task.id))[0].status === "completed",
      "new owner settles"
    )
    const saved = await schedulerDb.getTask(task.id)
    expect({
      success: saved!.successCount,
      failure: saved!.failureCount,
      calls: executor.mock.calls.length,
    }).toEqual({ success: 1, failure: 0, calls: 1 })
    expect(
      jest.mocked(notifyTaskEvent).mock.calls.filter((call) => call[2] === "start")
    ).toHaveLength(1)
  } finally {
    hold.release()
    finish.release()
    peer.stop()
  }
})
it("T085 a one-shot with a lost due signal and expired endAt closes", async () => {
  const now = Date.now()
  const task = await scheduler.createTask({
    type: "test",
    name: "lost",
    trigger: { type: "once", runAt: new Date(now + 5000) },
    endAt: new Date(now + 8000),
  })
  jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: now + 86400_000 })
  await sweep()
  await sweep()
  const stored = await schedulerDb.getTask(task.id)
  expect({ status: stored?.status, reason: stored?.lastTerminalReason }).toMatchObject({
    status: "expired",
  })
})
it("T011/T014 does not run a buffered manual request after pause commits on another page", async () => {
  const peer = createTaskScheduler(timing())
  await peer.initialize()
  const task = liveDraft({ config: { ...draft().config, overlapPolicy: "queue-all" } })
  await schedulerDb.createTask(task)
  const entered = latch(),
    hold = latch(),
    delay = latch()
  const executor = jest.fn(async () => {
    entered.release()
    await hold.promise
    return { success: true }
  })
  registerTaskExecutor("test", executor)
  const first = scheduler.runTaskNow(task.id)
  try {
    await entered.promise
    const second = await scheduler.runTaskNow(task.id)
    const original = SchedulerDatabase.prototype.listTasksWithPendingStarts
    jest
      .spyOn(SchedulerDatabase.prototype, "listTasksWithPendingStarts")
      .mockImplementationOnce(async function (this: SchedulerDatabase, ...args) {
        await delay.promise
        return original.apply(this, args)
      })
    expect(await peer.pauseTask(task.id)).toBe(true)
    hold.release()
    await first
    await settle(50)
    delay.release()
    await settle(40)
    expect({
      status: (await schedulerDb.getExecution(second!.id))?.status,
      calls: executor.mock.calls.length,
    }).toEqual({ status: "cancelled", calls: 1 })
  } finally {
    delay.release()
    hold.release()
    await first
    peer.stop()
  }
})

it("T007 event queued behind a busy host must not leave an orphan when its definition is deleted", async () => {
  mockPolicy.maxConcurrentExecutions = 1
  await restartScheduler()
  const a = liveDraft({ id: "busy" }),
    b = liveDraft({
      id: "listener",
      trigger: { type: "event", eventType: "incident" },
      config: { ...draft().config, overlapPolicy: "queue-all" },
    })
  await schedulerDb.createTask(a)
  await schedulerDb.createTask(b)
  const entered = latch(),
    release = latch(),
    writing = latch(),
    resume = latch(),
    done = latch()
  const executor = jest.fn(async (task) => {
    if (task.id === a.id) {
      entered.release()
      await release.promise
    }
    return { success: true }
  })
  registerTaskExecutor("test", executor)
  const first = scheduler.runTaskNow(a.id)
  try {
    await entered.promise
    const original = SchedulerDatabase.prototype.recordBufferedStart
    jest
      .spyOn(SchedulerDatabase.prototype, "recordBufferedStart")
      .mockImplementationOnce(async function (this: SchedulerDatabase, ...args) {
        writing.release()
        await resume.promise
        try {
          return await original.apply(this, args)
        } finally {
          done.release()
        }
      })
    await scheduler.fireEventTasks("incident", "sensor", { input: "synthetic" })
    await writing.promise
    expect(await scheduler.deleteTask(b.id)).toBe(true)
    resume.release()
    await done.promise
    release.release()
    await first
    await settle(25)
    expect({
      status: (await schedulerDb.getTaskExecutions(b.id)).map((run) => run.status),
      calls: executor.mock.calls.length,
    }).toEqual({ status: [], calls: 1 })
  } finally {
    release.release()
    resume.release()
    await first
  }
})
it("T007/T014 queued event cannot be rebound to a recreated task with the same id", async () => {
  mockPolicy.maxConcurrentExecutions = 1
  await restartScheduler()
  const peer = createTaskScheduler(timing())
  await peer.initialize()
  const a = liveDraft({ id: "busy" }),
    b = liveDraft({
      id: "listener",
      trigger: { type: "event", eventType: "incident" },
      config: { ...draft().config, overlapPolicy: "queue-all" },
    })
  await schedulerDb.createTask(a)
  await schedulerDb.createTask(b)
  const entered = latch(),
    release = latch(),
    calls: unknown[] = []
  registerTaskExecutor("test", async (task) => {
    calls.push([task.id, (task.payload?.event as { type?: string } | undefined)?.type])
    if (task.id === a.id) {
      entered.release()
      await release.promise
    }
    return { success: true }
  })
  const first = scheduler.runTaskNow(a.id)
  try {
    await entered.promise
    await scheduler.fireEventTasks("incident", "sensor", { input: "synthetic" })
    await until(async () => !!(await rawPendingStarts(b.id)), "queued")
    expect(await peer.deleteTask(b.id)).toBe(true)
    await peer.createTask({
      id: b.id,
      name: "Recreated",
      type: "test",
      trigger: { type: "event", eventType: "new-event" },
    })
    release.release()
    await first
    await settle(60)
    expect(calls).toEqual([[a.id, undefined]])
  } finally {
    release.release()
    await first
    peer.stop()
  }
})
it("T020/T021 event retry uses the same reserved run at the maximum", async () => {
  const task = liveDraft({
    trigger: { type: "event", eventType: "incident" },
    config: { ...draft().config, maxRuns: 1, maxRetries: 1, retryDelay: 60_000 },
  })
  await schedulerDb.createTask(task)
  const clock = controlledTiming()
  await restartScheduler(clock.driver)
  const calls: number[] = []
  registerTaskExecutor("test", async (task, run) => {
    calls.push(run.retryAttempt)
    return { success: run.retryAttempt === 1 }
  })
  await scheduler.fireEventTasks("incident", "sensor")
  await until(async () => !!(await rawPendingStarts(task.id)), "retry queued")
  await until(() => scheduler.getActiveWorkCount() === 0, "first released")
  const retry = (await schedulerDb.listTasksWithPendingStarts(task.id))[0].pending[0]
  if (retry.kind !== "retry") throw new Error("expected retry")
  clock.fire("retry:" + task.id, retry.availableAt.getTime())
  await settle(90)
  const saved = await schedulerDb.getTask(task.id)
  expect({ calls, status: saved!.status, runCount: saved!.runCount }).toEqual({
    calls: [0, 1],
    status: "expired",
    runCount: 1,
  })
})
it("T032/T047 legacy offset cursor is recognized by preview and cannot be backfilled twice", async () => {
  const now = Date.parse("2026-12-27T07:00:00Z")
  jest.useFakeTimers({ ...FAKE_DATE_ONLY, now })
  const task = liveDraft({
    createdAt: new Date(now - 600_000),
    lastRunAt: new Date(now - 103_000),
    nextRunAt: new Date(now - 43_000),
    config: { ...draft().config, missedRunPolicy: "latest" },
  })
  await schedulerDb.createTask(task)
  const calls: string[] = []
  registerTaskExecutor("test", async (t, e) => {
    calls.push(e.scheduledFor!.toISOString())
    return { success: true }
  })
  await sweep()
  const range = { start: new Date(now - 59_000), end: new Date(now) }
  const preview = await scheduler.previewBackfill(task.id, range)
  await scheduler.backfillTask(task.id, range)
  expect({ calls, preview }).toMatchObject({
    calls: [task.nextRunAt!.toISOString()],
    preview: [{ scheduledFor: task.nextRunAt, status: "completed" }],
  })
})
it("T079 effective override cannot be lost by re-promoting before the moved time", async () => {
  const fakeNative = {
    createSystemTask: jest.fn(async () => ({ status: "success", task: { id: "os-stub" } })),
    getSchedulerCapabilities: async () => ({ available: true, backend: "launchd" }),
    getSystemTask: async () => ({ status: "enabled" }),
    deleteSystemTask: async () => true,
  }
  scheduler.setSystemSchedulerPort(
    fakeNative as unknown as Parameters<typeof scheduler.setSystemSchedulerPort>[0]
  )
  const task = liveDraft({
    trigger: { type: "interval", intervalMs: 3600_000 },
    nextRunAt: new Date(Date.now() + 3600_000),
  })
  await schedulerDb.createTask(task)
  const moved = new Date(Date.now() + 60_000)
  await scheduler.rescheduleNextOccurrence(task.id, moved)
  const result = await scheduler.promoteTask(task.id, { token: "local", platform: "linux" })
  expect(fakeNative.createSystemTask).not.toHaveBeenCalled()
  const local = scheduler.getStatus().scheduledCount
  expect({ result: result.status, local }).toMatchObject({ result: "not_promotable", local: 1 })
})
it("T013 reusing a deleted task ID waits for the old executor and cannot expose its input", async () => {
  const peer = createTaskScheduler(timing())
  await peer.initialize()
  const task = liveDraft({ payload: { oldData: "old task's input" } })
  await schedulerDb.createTask(task)
  const entered = latch(),
    hold = latch()
  let calls = 0
  registerTaskExecutor("test", async () => {
    if (++calls === 1) {
      entered.release()
      await hold.promise
    }
    return { success: true }
  })
  const first = scheduler.runTaskNow(task.id)
  try {
    await entered.promise
    const [row] = await schedulerDb.getTaskExecutions(task.id)
    expect(await scheduler.deleteTask(task.id)).toBe(true)
    await peer.createTask({
      id: task.id,
      name: "Recreated",
      type: "test",
      trigger: { type: "event", eventType: "new-event" },
    })
    expect(await schedulerDb.getExecution(row.id)).toBeNull()
    expect(await schedulerDb.getTaskExecutions(task.id)).toEqual([])
    expect((await schedulerDb.getStatistics()).totalExecutions).toBe(0)
    const lease = await getDb().scheduledTaskRuns.get(row.id)
    expect(lease?.input).toBeUndefined()
    expect((await peer.runTaskNow(task.id))?.status).toBe("skipped")
    expect(calls).toBe(1)
    hold.release()
    await first
    await until(
      async () => !(await getDb().scheduledTaskRuns.get(row.id)),
      "deleted execution exited"
    )
    expect((await peer.runTaskNow(task.id))?.status).toBe("completed")
    expect(await schedulerDb.getTask(task.id)).toMatchObject({ successCount: 1, failureCount: 0 })
  } finally {
    hold.release()
    await first
    peer.stop()
  }
})

async function withSchedulingPair(
  run: (
    follower: typeof scheduler,
    arm: jest.SpyInstance,
    clock: ReturnType<typeof controlledTiming>,
    handoff: (arm?: () => Promise<void>) => Promise<void>
  ) => Promise<void>
) {
  const clock = controlledTiming()
  const original = globalThis.BroadcastChannel
  globalThis.BroadcastChannel = (await import("node:worker_threads"))
    .BroadcastChannel as unknown as typeof BroadcastChannel
  let ownsClock = true
  let release: ((leader: boolean) => void) | undefined
  let acquire: ((leader: boolean) => void) | undefined
  const leader = {
    ...clock.driver,
    supportsLeaderElection: true,
    isLeader: () => ownsClock,
    onLeaderChange: (cb) => {
      release = cb
      return () => {
        release = undefined
      }
    },
  } as import("@/types/scheduler").LeaderAwareTimingDriver
  const arm = jest.spyOn(leader, "arm")
  await restartScheduler(leader)
  const followerArm = jest.fn()
  const follower = createTaskScheduler({
    ...leader,
    ...timing(),
    supportsLeaderElection: true,
    isLeader: () => !ownsClock,
    onLeaderChange: (cb) => {
      acquire = cb
      return () => {
        acquire = undefined
      }
    },
    arm: followerArm,
  } as import("@/types/scheduler").LeaderAwareTimingDriver)
  try {
    await follower.initialize()

    await run(follower, arm, clock, async (armNewLeader) => {
      if (armNewLeader) followerArm.mockImplementationOnce(armNewLeader)
      ownsClock = !ownsClock
      release?.(ownsClock)
      acquire?.(!ownsClock)
      await (ownsClock ? scheduler : follower).reconcileTimingAuthority()
    })
  } finally {
    follower.stop()
    globalThis.BroadcastChannel = original
  }
}

describe("plugin start ownership", () => {
  const pluginId = "plugin-starts"
  const pluginTask = (overrides: Partial<ScheduledTask> = {}) =>
    liveDraft({
      type: "plugin",
      payload: { pluginId, handler: "beat" },
      createdBy: { kind: "plugin", pluginId },
      config: { ...draft().config, overlapPolicy: "queue-all" },
      ...overrides,
    })
  const hold = () => detachPluginRuntimeWork(pluginId, captureDatabaseScope(), true)
  const resume = async () =>
    scheduler.releasePluginTasks(pluginId, releasePluginRuntimeWork(pluginId)!)
  afterEach(() => {
    unregisterTaskExecutor("plugin")
    releasePluginRuntimeWork(pluginId)
  })

  it("T119 arms a plugin's immediate first interval durably while registration is held", async () => {
    const clock = controlledTiming()
    const arm = jest.spyOn(clock.driver, "arm")
    await restartScheduler(clock.driver)
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("plugin", executor)
    hold()
    const task = await scheduler.createTask({
      name: "immediate",
      type: "plugin",
      trigger: { type: "interval", intervalMs: 60_000 },
      payload: { pluginId, handler: "beat", startImmediately: true },
      createdBy: { kind: "plugin", pluginId },
    })
    expect(task.nextRunAt).toEqual(task.createdAt)
    expect((await schedulerDb.getTask(task.id))?.nextRunAt).toEqual(task.createdAt)
    const owner = scheduler as unknown as {
      lifecycleVersion: number
      handleTaskDue(id: string, slot: number, version: number): Promise<void>
    }
    const slot = task.createdAt.getTime()
    await owner.handleTaskDue(task.id, slot, owner.lifecycleVersion)
    expect(executor).not.toHaveBeenCalled()
    arm.mockClear()
    await resume()
    expect(arm).toHaveBeenCalledWith(task.id, slot)
    clock.fire(task.id, slot)
    clock.fire(task.id, slot)
    await until(
      async () => (await schedulerDb.getTask(task.id))?.successCount === 1,
      "first interval"
    )
    expect(executor).toHaveBeenCalledTimes(1)
    expect(await schedulerDb.getTask(task.id)).toMatchObject({ nextRunAt: new Date(slot + 60_000) })
    expect(await schedulerDb.getTaskExecutions(task.id)).toMatchObject([
      { triggerSource: "schedule", scheduledFor: task.createdAt, status: "completed" },
    ])
  })

  it.each(["resume", "cancel"] as const)(
    "T007 holds a plugin slot detached after dispatch commits until %s",
    async (mode) => {
      const { registerPluginTaskHandler, unregisterPluginTaskHandler } =
        await import("@/lib/plugin/scheduler/scheduler-plugin-executor")
      const { executePluginTask } = await import("./executors/plugin-executor")
      const clock = controlledTiming()
      await restartScheduler(clock.driver)
      const task = pluginTask()
      Object.assign(task.config, { maxRuns: 1, maxRetries: 0 })
      await schedulerDb.createTask(task)
      const entered = latch()
      const name = pluginId + ":beat"
      const old = jest.fn(async () => ({ success: true }))
      const current = jest.fn(async () => ({ success: true }))
      registerPluginTaskHandler(name, old)
      let id = ""
      registerTaskExecutor("plugin", (source, execution, signal) => {
        id = execution.id
        const running = executePluginTask(source, execution, signal)
        entered.release()
        return running
      })
      const mark = SchedulerDatabase.prototype.markExecutionDispatched
      jest
        .spyOn(SchedulerDatabase.prototype, "markExecutionDispatched")
        .mockImplementationOnce(async function (this: SchedulerDatabase, run, claim) {
          const result = await mark.call(this, run, claim)
          hold()
          unregisterPluginTaskHandler(name)
          return result
        })
      try {
        jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: task.nextRunAt! })
        clock.fire(task.id, task.nextRunAt!.getTime())
        await entered.promise
        if (mode === "cancel") {
          await scheduler.cancelExecution(id)
          await until(
            async () => (await schedulerDb.getExecution(id))?.status === "cancelled",
            "cancel"
          )
        }
        registerPluginTaskHandler(name, current)
        await resume()
        await until(
          async () =>
            ["cancelled", "failed", "completed"].includes(
              (await schedulerDb.getExecution(id))?.status ?? ""
            ),
          "release"
        )
        expect(old).not.toHaveBeenCalled()
        expect(current).toHaveBeenCalledTimes(mode === "resume" ? 1 : 0)
        expect(await schedulerDb.getTaskExecutions(task.id)).toMatchObject([
          { id, status: mode === "resume" ? "completed" : "cancelled" },
        ])
      } finally {
        unregisterPluginTaskHandler(name)
      }
    }
  )

  it.each(["schedule", "retry"] as const)(
    "recovers a deferred %s even when registration finishes before the old call returns",
    async (mode) => {
      const task = pluginTask()
      Object.assign(task.config, { maxRetries: 1, retryDelay: 60_000 })
      const clock = controlledTiming()
      await restartScheduler(clock.driver)
      await schedulerDb.createTask(task)
      let resumedId: string | undefined
      const calls: string[] = []
      registerTaskExecutor("plugin", async (_task, run) => {
        calls.push(run.id)
        return { success: mode === "schedule" || run.retryAttempt === 1 }
      })
      const retry = mode === "retry" ? await scheduler.runTaskNow(task.id) : undefined
      const marked = latch()
      const letReturn = latch()
      const mark = SchedulerDatabase.prototype.markExecutionDispatched
      jest
        .spyOn(SchedulerDatabase.prototype, "markExecutionDispatched")
        .mockImplementationOnce(async function (this: SchedulerDatabase, run, claim) {
          hold()
          const result = await mark.call(this, run, claim)
          resumedId = run.id
          marked.release()
          await letReturn.promise
          return result
        })
      try {
        if (retry) clock.fire("retry:" + task.id, retry.retryScheduledAt!.getTime())
        else {
          jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: task.nextRunAt! })
          clock.fire(task.id, task.nextRunAt!.getTime())
        }
        await marked.promise
        expect((await schedulerDb.getExecution(resumedId!))?.status).toBe("pending")
        await resume()
      } finally {
        letReturn.release()
      }
      await until(
        async () => (await schedulerDb.getTask(task.id))?.successCount === 1,
        "deferred admission released"
      )
      expect(calls.filter((id) => id === resumedId)).toHaveLength(1)
      expect(await rawPendingStarts(task.id)).toBeUndefined()
    }
  )

  it("releases a manual run queued against the still-paused plugin definition", async () => {
    const task = pluginTask({ status: "paused", definitionRevision: "already-paused" })
    await schedulerDb.createTask(task)
    const entered = latch()
    const finish = latch()
    const calls: string[] = []
    registerTaskExecutor("plugin", async (_task, run) => {
      calls.push(run.id)
      entered.release()
      await finish.promise
      return { success: true }
    })
    const first = scheduler.runTaskNow(task.id)
    try {
      await entered.promise
      const pending = await scheduler.runTaskNow(task.id)
      expect(pending?.status).toBe("pending")
      hold()
      finish.release()
      await first
      await settle(35)
      expect(calls).toHaveLength(1)
      expect((await schedulerDb.getTask(task.id))?.status).toBe("paused")
      await resume()
      await until(
        async () => (await schedulerDb.getExecution(pending!.id))?.status === "completed",
        "manual dispatch"
      )
      expect(calls).toEqual([(await first)!.id, pending!.id])
      expect((await schedulerDb.getTask(task.id))?.status).toBe("paused")
    } finally {
      finish.release()
      await first
    }
  })

  it("checks that a plugin still accepts events after its asynchronous fire gate", async () => {
    const event = "test-signal"
    const task = pluginTask({ trigger: { type: "event", eventType: event }, nextRunAt: undefined })
    await schedulerDb.createTask(task)
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("plugin", executor)
    registerEventFireGate("plugin", async () => {
      hold()
      return { fire: true }
    })
    try {
      expect(await scheduler.fireEventTasks(event)).toBe(0)
      expect(await schedulerDb.getTaskExecutions(task.id)).toHaveLength(0)
      expect(executor).not.toHaveBeenCalled()
    } finally {
      unregisterEventFireGate("plugin")
    }
  })

  it.each(["ready", "stopped", "new registration"])(
    "waits for renderer plugin registration before consuming a due slot (%s)",
    async (mode) => {
      const { markBootCapabilityReady, invalidateBootCapability } =
        await import("@/lib/boot/capabilities")
      const initial = window.__cogniaPluginRuntimeReady
      const clock = controlledTiming()
      const arm = jest.spyOn(clock.driver, "arm")
      const task = pluginTask()
      const executor = jest.fn(async () => ({ success: true }))
      try {
        invalidateBootCapability("plugin-runtime")
        window.__cogniaPluginRuntimeReady = false
        await restartScheduler(clock.driver)
        registerTaskExecutor("plugin", executor)
        await schedulerDb.createTask(task)
        const owner = scheduler as unknown as {
          lifecycleVersion: number
          handleTaskDue(id: string, slot: number, version: number): Promise<void>
        }
        const slot = task.nextRunAt!.getTime()
        jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: slot })
        await owner.handleTaskDue(task.id, slot, owner.lifecycleVersion)
        expect((await schedulerDb.getTask(task.id))?.runCount).toBe(0)
        expect(await schedulerDb.getTaskExecutions(task.id)).toEqual([])
        expect(executor).not.toHaveBeenCalled()
        if (mode === "stopped") scheduler.stop()
        if (mode === "new registration") hold()
        window.__cogniaPluginRuntimeReady = true
        markBootCapabilityReady("plugin-runtime")
        if (mode !== "ready") {
          await settle(35)
          expect(arm).not.toHaveBeenCalledWith(task.id, slot)
          if (mode === "stopped") return
          await resume()
        }
        await until(() => arm.mock.calls.some(([id]) => id === task.id), "runtime alarm")
        clock.fire(task.id, slot)
        await until(
          async () => (await schedulerDb.getTask(task.id))?.successCount === 1,
          "ready plugin"
        )
        expect(executor).toHaveBeenCalledTimes(1)
      } finally {
        invalidateBootCapability("plugin-runtime")
        window.__cogniaPluginRuntimeReady = initial
      }
    }
  )

  it.each(["run-now", "retry", "queued"] as const)(
    "yields a %s that loses its handler during approval before dispatch",
    async (kind) => {
      const clock = controlledTiming()
      await restartScheduler(clock.driver)
      const task = pluginTask()
      if (kind === "retry") Object.assign(task.config, { maxRetries: 1, retryDelay: 60_000 })
      await schedulerDb.createTask(task)
      const entered = latch()
      const first = latch()
      const gate = latch()
      const gated = latch()
      const runs: string[] = []
      registerTaskExecutor("plugin", async (_task, execution) => {
        runs.push(execution.id)
        if (kind === "queued" && runs.length === 1) {
          entered.release()
          await first.promise
        }
        return { success: kind !== "retry" || execution.retryAttempt > 0 }
      })
      const original = kind !== "run-now" ? scheduler.runTaskNow(task.id) : undefined
      try {
        let retry: TaskExecution | null | undefined
        if (kind === "queued") await entered.promise
        if (kind === "retry") retry = await original
        mockPreRunGate = async () => {
          gated.release()
          await gate.promise
          return true
        }
        const manual = kind === "run-now" ? scheduler.runTaskNow(task.id) : undefined
        let id: string | undefined
        if (kind === "queued") {
          const queued = await scheduler.runTaskNow(task.id)
          expect(queued?.status).toBe("pending")
          id = queued?.id
          first.release()
          await original
        } else if (kind === "retry") {
          const [row] = await schedulerDb.listTasksWithPendingStarts(task.id)
          id = row.pending[0].executionId
          clock.fire("retry:" + task.id, retry!.retryScheduledAt!.getTime())
        }
        await gated.promise
        hold()
        gate.release()
        const result = await manual
        await until(() => scheduler.getActiveWorkCount() === 0, "dispatch released")
        if (kind === "run-now") {
          expect(runs).toEqual([])
          expect(result?.status).toBe("cancelled")
          expect((await schedulerDb.getTask(task.id))?.failureCount).toBe(0)
          await resume()
          expect(runs).toEqual([])
          return
        }
        expect(runs).toHaveLength(1)
        expect(await schedulerDb.hasDispatchedExecution(id!, task.id)).toBe(false)
        expect(await schedulerDb.getExecution(id!)).toMatchObject({ status: "pending" })
        expect(await rawPendingStarts(task.id)).toContain(id)
        await resume()
        await until(
          async () => (await schedulerDb.getExecution(id!))?.status === "completed",
          "resumed start"
        )
        expect(runs.slice(1)).toEqual([id])
        expect(await rawPendingStarts(task.id)).toBeUndefined()
      } finally {
        first.release()
        gate.release()
        await original
      }
    }
  )

  it("lets a queued task run while a different plugin's retry is held", async () => {
    mockPolicy.maxConcurrentExecutions = 1
    const clock = controlledTiming()
    await restartScheduler(clock.driver)
    const task = pluginTask()
    Object.assign(task.config, { maxRetries: 1, retryDelay: 60_000 })
    const busy = liveDraft({ id: "busy" })
    const queued = liveDraft({
      id: "queued",
      config: { ...draft().config, overlapPolicy: "queue-all" },
    })
    for (const row of [task, busy, queued]) await schedulerDb.createTask(row)
    const entered = latch()
    const free = latch()
    const runs: string[] = []
    registerTaskExecutor("plugin", async (_task, run) => {
      runs.push("attempt-" + run.retryAttempt)
      return { success: run.retryAttempt > 0 }
    })
    registerTaskExecutor("test", async (t) => {
      runs.push(t.id)
      if (t.id === busy.id) {
        entered.release()
        await free.promise
      }
      return { success: true }
    })
    const failed = await scheduler.runTaskNow(task.id)
    const running = scheduler.runTaskNow(busy.id)
    try {
      await entered.promise
      expect((await scheduler.runTaskNow(queued.id))?.status).toBe("pending")
      hold()
      clock.fire("retry:" + task.id, failed!.retryScheduledAt!.getTime())
      await settle(35)
    } finally {
      free.release()
      await running
    }
    await until(
      async () => (await schedulerDb.getTask(queued.id))?.successCount === 1,
      "other task admitted"
    )
    expect(runs).toEqual(["attempt-0", "busy", "queued"])
    await resume()
    await until(
      async () => (await schedulerDb.getTask(task.id))?.successCount === 1,
      "retry admitted"
    )
    expect(runs).toEqual(["attempt-0", "busy", "queued", "attempt-1"])
    expect(await rawPendingStarts(task.id)).toBeUndefined()
  })

  it.each([
    ["legacy", false],
    ["once", false],
    ["legacy", true],
    ["once", true],
    ["paused", true],
    ["replaced", true],
    ["new mirror", true],
    ["paused", false],
    ["replaced", false],
    ["new mirror", false],
  ] as const)(
    "keeps only the original promoted plugin wake when detached (%s, restart %s)",
    async (mode, restart) => {
      const slot = new Date(Date.now() - 10_000)
      const task = pluginTask({
        trigger: { type: "once", runAt: slot },
        nextRunAt: mode === "legacy" ? undefined : slot,
        promotion: { systemTaskId: "os-once", token: "initial", promotedAt: new Date() },
      })
      await schedulerDb.createTask(task)
      const executor = jest.fn(async () => ({ success: true }))
      registerTaskExecutor("plugin", executor)
      hold()
      await scheduler.runPromotedTask(task.id, "initial")
      await scheduler.runPromotedTask(task.id, "initial")
      expect(executor).not.toHaveBeenCalled()
      if (restart) await restartScheduler()
      if (mode === "paused") await scheduler.pauseTask(task.id)
      if (mode === "replaced")
        await schedulerDb.mutateTask(task.id, () => ({ definitionRevision: "new" }))
      if (mode === "new mirror")
        await schedulerDb.mutateTask(task.id, () => ({
          promotion: { ...task.promotion!, token: "replacement" },
        }))
      await resume()
      if (mode === "legacy" || mode === "once") {
        await until(
          async () => (await schedulerDb.getTask(task.id))?.successCount === 1,
          "held OS wake"
        )
        expect(executor).toHaveBeenCalledTimes(1)
      } else {
        expect(executor).not.toHaveBeenCalled()
        expect((await schedulerDb.getTask(task.id))?.runCount).toBe(0)
      }
    }
  )
})

it.each(["claim", "approval"])(
  "retains a claimed plugin slot if its runtime detaches during %s",
  async (step) => {
    const { registerPluginTaskHandler, unregisterPluginTaskHandler } =
      await import("@/lib/plugin/scheduler/scheduler-plugin-executor")
    const { executePluginTask } = await import("./executors/plugin-executor")
    const handler = jest.fn(async () => ({ success: true }))
    const claimed = latch()
    const delayed = latch()
    const original = schedulerDb.claimTaskSlot.bind(schedulerDb)
    const pluginId = "claimed-clock"
    registerTaskExecutor("plugin", executePluginTask)
    registerPluginTaskHandler("claimed-clock:beat", handler)
    try {
      const task = await scheduler.createTask({
        name: "claimed heartbeat",
        type: "plugin",
        trigger: { type: "interval", intervalMs: 60000 },
        payload: { pluginId, handler: "beat" },
        createdBy: { kind: "plugin", pluginId },
        config: { maxRetries: 0 },
      })
      const pause = async () => {
        claimed.release()
        await delayed.promise
        return true
      }
      if (step === "approval") mockPreRunGate = pause
      else
        jest
          .spyOn(SchedulerDatabase.prototype, "claimTaskSlot")
          .mockImplementationOnce(async (...args) => {
            const result = await original(...args)
            await pause()
            return result
          })
      const clock = scheduler as unknown as {
        lifecycleVersion: number
        handleTaskDue(id: string, slot: number, version: number): Promise<void>
        executeTask(...args: unknown[]): Promise<unknown>
      }
      const execute = jest.spyOn(clock, "executeTask")
      jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: task.nextRunAt! })
      const due = clock.handleTaskDue(task.id, task.nextRunAt!.getTime(), clock.lifecycleVersion)
      await claimed.promise
      detachPluginRuntimeWork(pluginId, captureDatabaseScope(), true)
      unregisterPluginTaskHandler("claimed-clock:beat")
      delayed.release()
      await due
      await Promise.all(execute.mock.results.map((item) => item.value))
      const executions = await schedulerDb.getTaskExecutions(task.id)
      if (step === "claim") expect(executions).toHaveLength(0)
      else {
        expect(executions).toHaveLength(1)
        expect(await schedulerDb.hasDispatchedExecution(executions[0].id, task.id)).toBe(false)
      }
      expect(await rawPendingStarts(task.id)).toContain('"kind":"slot"')
      await sweep()
      expect(await rawPendingStarts(task.id)).toContain('"kind":"slot"')
      registerPluginTaskHandler("claimed-clock:beat", handler)
      await scheduler.releasePluginTasks(pluginId, releasePluginRuntimeWork(pluginId)!)
      await until(
        async () => (await schedulerDb.getTask(task.id))?.successCount === 1,
        "slot recovery"
      )
      expect(handler).toHaveBeenCalledTimes(1)
      expect(await schedulerDb.getTask(task.id)).toMatchObject({ runCount: 1, failureCount: 0 })
      const completed = await schedulerDb.getTaskExecutions(task.id)
      expect(completed).toHaveLength(1)
      if (step === "approval") expect(completed[0].id).toEqual(executions[0].id)
      expect(await rawPendingStarts(task.id)).toBeUndefined()
    } finally {
      delayed.release()
      releasePluginRuntimeWork("claimed-clock")
      unregisterPluginTaskHandler("claimed-clock:beat")
      unregisterTaskExecutor("plugin")
    }
  }
)

it.each(["return", "handoff", "pause"] as const)(
  "keeps a detached plugin's due slot until a live owner can run it (%s)",
  async (next) => {
    const { registerPluginTaskHandler, unregisterPluginTaskHandler } =
      await import("@/lib/plugin/scheduler/scheduler-plugin-executor")
    const { executePluginTask } = await import("./executors/plugin-executor")
    const handler = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("plugin", executePluginTask)
    try {
      await withSchedulingPair(async (peer, arm, _clock, handoff) => {
        const pluginId = "owned-clock"
        const task = await scheduler.createTask({
          name: "detached heartbeat",
          type: "plugin",
          trigger: { type: "interval", intervalMs: 60000 },
          payload: { pluginId, handler: "beat" },
          createdBy: { kind: "plugin", pluginId },
        })
        jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: task.nextRunAt! })
        const due = async (owner: typeof scheduler) => {
          const clock = owner as unknown as {
            lifecycleVersion: number
            handleTaskDue(id: string, slot: number, version: number): Promise<void>
          }
          await clock.handleTaskDue(task.id, task.nextRunAt!.getTime(), clock.lifecycleVersion)
        }
        detachPluginRuntimeWork(pluginId, captureDatabaseScope(), true)
        await due(scheduler)
        expect(await scheduler.runTaskNow(task.id)).toBeNull()
        expect(await schedulerDb.getTask(task.id)).toMatchObject({
          status: "active",
          nextRunAt: task.nextRunAt,
          runCount: 0,
        })
        expect(await schedulerDb.getTaskExecutions(task.id)).toHaveLength(0)
        arm.mockClear()
        registerPluginTaskHandler("owned-clock:beat", handler)
        const missed = releasePluginRuntimeWork(pluginId)!
        expect(missed).toEqual(new Map([[task.id, undefined]]))
        if (next === "pause") {
          await scheduler.pauseTask(task.id)
          await scheduler.releasePluginTasks(pluginId, missed)
          expect(arm).not.toHaveBeenCalledWith(task.id, expect.any(Number))
          expect((await schedulerDb.getTask(task.id))?.status).toBe("paused")
          expect(handler).not.toHaveBeenCalled()
          return
        }
        if (next === "handoff") {
          await handoff()
          await due(peer)
        } else {
          await scheduler.releasePluginTasks(pluginId, missed)
          expect(arm).toHaveBeenCalledWith(task.id, task.nextRunAt!.getTime())
          await due(scheduler)
        }
        await until(
          async () => (await schedulerDb.getTask(task.id))?.successCount === 1,
          "heartbeat"
        )
        if (next === "handoff") await scheduler.releasePluginTasks(pluginId, missed)
        await due(scheduler)
        expect(handler).toHaveBeenCalledTimes(1)
        expect(await schedulerDb.getTaskExecutions(task.id)).toHaveLength(1)
      })
    } finally {
      releasePluginRuntimeWork("owned-clock")
      unregisterPluginTaskHandler("owned-clock:beat")
      unregisterTaskExecutor("plugin")
    }
  }
)

it("T001/T010/T035 a handoff during activation moves the staged clock to the current leader", async () => {
  await withSchedulingPair(async (follower, arm, _clock, handoff) => {
    const task = liveDraft({ trigger: { type: "once", runAt: new Date(Date.now() + 60_000) } })
    const base = SchedulerDatabase.prototype.mutateTask
    jest.spyOn(SchedulerDatabase.prototype, "mutateTask").mockImplementationOnce(async function (
      this: SchedulerDatabase,
      ...args
    ) {
      expect(arm).toHaveBeenCalledWith(task.id, task.trigger.runAt!.getTime())
      await handoff()
      return base.apply(this, args)
    })
    const result = await scheduler.importTasks({ version: 1, tasks: [task] }, "replace")
    expect(result).toEqual({ imported: 1, skipped: 0, errors: [] })
    expect(scheduler.getStatus().scheduledCount).toBe(0)
    expect(follower.getStatus().scheduledCount).toBe(1)
  })
})

it.each([false, true])(
  "T035 a refused transfer cannot reactivate the saved import on restart or undo a later edit (%p)",
  async (edited) => {
    await withSchedulingPair(async (follower, _arm, _clock, handoff) => {
      const task = liveDraft()
      const base = SchedulerDatabase.prototype.mutateTask
      jest.spyOn(SchedulerDatabase.prototype, "mutateTask").mockImplementationOnce(async function (
        this: SchedulerDatabase,
        ...args
      ) {
        await handoff(async () => {
          if (edited)
            await schedulerDb.mutateTask(task.id, () => ({ name: "User task", status: "disabled" }))
          throw new Error("new clock unavailable")
        })
        return base.apply(this, args)
      })
      const result = await scheduler.importTasks({ version: 1, tasks: [task] }, "replace")
      expect(result).toMatchObject({
        imported: 1,
        skipped: 0,
        errors: [expect.stringContaining("new clock unavailable")],
      })
      expect(await scheduler.getTask(task.id)).toMatchObject(
        edited ? { name: "User task", status: "disabled" } : { status: "paused" }
      )
      if (!edited) expect(result.errors[0]).toContain("paused")
      expect(follower.getStatus().scheduledCount).toBe(0)
    })
    await restartScheduler()
    expect(scheduler.getStatus().scheduledCount).toBe(0)
  }
)

it("T001/T010 follower replacement retires old leader alarms", async () => {
  await withSchedulingPair(async (follower, arm) => {
    await scheduler.createTask({
      type: "test",
      name: "old",
      trigger: { type: "once", runAt: new Date(Date.now() + 60_000) },
    })
    const task = liveDraft({ id: "replacement" })
    const result = await follower.importTasks({ version: 1, tasks: [task] }, "replace")
    expect(result).toEqual({ imported: 1, skipped: 0, errors: [] })
    expect((await schedulerDb.getTask(task.id))?.status).toBe("active")
    expect(arm).toHaveBeenCalledWith(task.id, task.nextRunAt!.getTime())
    expect(scheduler.getStatus().scheduledCount).toBe(1)
  })
})

it("T035 a follower import stays paused when the leader cannot arm it", async () => {
  await withSchedulingPair(async (follower, arm) => {
    const task = liveDraft()
    arm.mockRejectedValueOnce(new Error("alarm refused"))
    const result = await follower.importTasks({ version: 1, tasks: [task] })
    expect(result).toMatchObject({
      imported: 1,
      skipped: 0,
      errors: [expect.stringContaining("paused")],
    })
    expect((await schedulerDb.getTask(task.id))?.status).toBe("paused")
    expect(scheduler.getStatus().scheduledCount).toBe(0)
  })
})

function delaySchedulerSignal(
  host: typeof scheduler,
  matches: (data: Record<string, unknown>) => boolean
) {
  const entered = latch(),
    hold = latch()
  const { executionChannel: channel } = host as unknown as { executionChannel: BroadcastChannel }
  const receive = channel.onmessage!.bind(channel)
  channel.onmessage = async (event) => {
    if (matches(event.data)) {
      entered.release()
      await hold.promise
    }
    receive(event)
  }
  return { entered: entered.promise, release: hold.release }
}

it.each([false, true])(
  "T108/T130 a delayed replacement cannot cancel a newer peer that was never selected, expired %p",
  async (expired) => {
    await withSchedulingPair(async (peer) => {
      const now = Date.now()
      const task = await scheduler.createTask(
        liveDraft({
          endAt: new Date(now + 30_000),
          config: { ...draft().config, overlapPolicy: "cancel-previous" },
        })
      )
      const entered = latch()
      const start = latch()
      const submitted = latch()
      const finish = latch()
      const create = SchedulerDatabase.prototype.createExclusiveExecution
      jest
        .spyOn(SchedulerDatabase.prototype, "createExclusiveExecution")
        .mockImplementationOnce(async function (this: SchedulerDatabase, ...args) {
          entered.release()
          await start.promise
          return create.apply(this, args)
        })
      let laterSignal: AbortSignal | undefined
      const executor = jest.fn(
        async (_task: ScheduledTask, run: TaskExecution, signal: AbortSignal) => {
          if (run.id === "manual-later") {
            laterSignal = signal
            submitted.release()
            signal.addEventListener("abort", finish.release, { once: true })
            await finish.promise
          }
          return { success: !signal.aborted }
        }
      )
      registerTaskExecutor("test", executor)
      const earlier = scheduler.runTaskNow(task.id, {
        requestId: "earlier",
        expectedManualException: null,
      })
      let newer: Promise<TaskExecution | null> | undefined
      try {
        await entered.promise
        newer = peer.runTaskNow(task.id, { requestId: "later" })
        await submitted.promise
        if (expired) jest.spyOn(Date, "now").mockReturnValue(now + 30_000)
        start.release()
        const result = await earlier
        expect(laterSignal?.aborted).toBe(false)
        if (expired) expect(result).toBeNull()
        else expect(result).toMatchObject({ status: "skipped", terminalReason: "overlap-skipped" })
        finish.release()
        expect((await newer)?.status).toBe("completed")
        expect(executor).toHaveBeenCalledTimes(1)
      } finally {
        start.release()
        finish.release()
        await Promise.allSettled([earlier, newer])
      }
    })
  }
)

it("T108 a replacement asks its peer to stop only the same task", async () => {
  await withSchedulingPair(async (peer) => {
    const task = await scheduler.createTask(
      liveDraft({ config: { ...draft().config, overlapPolicy: "cancel-previous" } })
    )
    const entered = latch()
    const hold = latch()
    const executor = jest.fn(
      async (_task: ScheduledTask, run: TaskExecution, signal: AbortSignal) => {
        if (run.id === "manual-earlier") {
          entered.release()
          await Promise.race([
            hold.promise,
            new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true })
            ),
          ])
        }
        return { success: !signal.aborted }
      }
    )
    registerTaskExecutor("test", executor)
    const { executionChannel } = peer as unknown as { executionChannel: BroadcastChannel }
    const send = jest.spyOn(executionChannel, "postMessage")
    const first = scheduler.runTaskNow(task.id, { requestId: "earlier" })
    try {
      await entered.promise
      const second = await peer.runTaskNow(task.id, { requestId: "later" })
      expect(await first).toMatchObject({
        status: "cancelled",
        terminalReason: "overlap-cancelled",
      })
      expect(second?.status).toBe("completed")
      expect(send).toHaveBeenCalledWith({
        type: "execution-cancel-request",
        executionId: "manual-earlier",
        expectedTaskId: task.id,
        target: { admissionId: expect.any(String), reason: "overlap-cancelled" },
      })
    } finally {
      hold.release()
      await first
    }
  })
})

it.each(["active", "paused"] as const)(
  "T011 merges a delayed peer request before a later local request (%s)",
  async (status) => {
    mockPolicy.maxConcurrentExecutions = 1
    await withSchedulingPair(async (peer) => {
      const a = await scheduler.createTask(liveDraft({ id: "a" }))
      const b = await scheduler.createTask(
        liveDraft({ id: "b", status, config: { ...draft().config, overlapPolicy: "queue-all" } })
      )
      const hold = latch(),
        entered = latch(),
        calls: unknown[] = []
      registerTaskExecutor("test", async (task) => {
        if (task.id === a.id) {
          entered.release()
          await hold.promise
        } else calls.push(task.payload?.message)
        return { success: true }
      })
      const delay = delaySchedulerSignal(
        scheduler,
        (event) => event.type === "alarm-change" && event.queued === true && event.taskId === b.id
      )
      const running = scheduler.runTaskNow(a.id)
      try {
        await entered.promise
        const first = peer.runTaskNow(b.id, { payload: { message: "first" }, requestId: "first" })
        await delay.entered
        expect(
          (
            await scheduler.runTaskNow(b.id, {
              payload: { message: "second" },
              requestId: "second",
            })
          )?.status
        ).toBe("pending")
        delay.release()
        expect((await first)?.status).toBe("pending")
        hold.release()
        await running
        await until(
          async () => Boolean((await schedulerDb.getExecution("manual-second"))?.completedAt),
          "delayed peer request drained"
        )
        expect(calls).toEqual(["first", "second"])
        expect(await rawPendingStarts(b.id)).toBeUndefined()
      } finally {
        delay.release()
        hold.release()
        await running
      }
    })
  }
)

it("T011 a legacy definition remains queued after a display-only rename", async () => {
  mockPolicy.maxConcurrentExecutions = 1
  await withSchedulingPair(async (peer) => {
    const task = liveDraft({
      definitionRevision: undefined,
      config: { ...draft().config, overlapPolicy: "queue-all" },
    })
    await schedulerDb.createTask(task)
    const hold = latch(),
      entered = latch()
    const calls: string[] = []
    registerTaskExecutor("test", async (row) => {
      calls.push(row.name)
      if (calls.length === 1) {
        entered.release()
        await hold.promise
      }
      return { success: true }
    })
    const running = scheduler.runTaskNow(task.id)
    try {
      await entered.promise
      const queued = await scheduler.runTaskNow(task.id)
      expect(queued?.status).toBe("pending")
      const changed = await peer.updateTask(task.id, { name: "renamed" })
      expect(changed?.definitionRevision).toBeUndefined()
      hold.release()
      await running
      await until(
        async () => Boolean((await schedulerDb.getExecution(queued!.id))?.completedAt),
        "legacy rename"
      )
      expect(calls).toEqual([task.name, "renamed"])
    } finally {
      hold.release()
      await running
    }
  })
})

it("T011 accepts a persisted queue notification while the new leader is arming timers", async () => {
  mockPolicy.maxConcurrentExecutions = 1
  await withSchedulingPair(async (peer, _arm, _clock, handoff) => {
    const a = await scheduler.createTask(liveDraft({ id: "a" }))
    const b = await scheduler.createTask(
      liveDraft({ id: "b", config: { ...draft().config, overlapPolicy: "queue-all" } })
    )
    const hold = latch(),
      entered = latch(),
      arming = latch(),
      resume = latch()
    const calls: string[] = []
    registerTaskExecutor("test", async (task) => {
      if (task.id === a.id) {
        entered.release()
        await hold.promise
      } else calls.push(task.id)
      return { success: true }
    })
    const running = scheduler.runTaskNow(a.id)
    try {
      await entered.promise
      const moved = handoff(async () => {
        arming.release()
        await resume.promise
      })
      await arming.promise
      const queued = await scheduler.runTaskNow(b.id)
      expect(queued?.status).toBe("pending")
      expect(peer.getQueuedStartTaskId(queued!.id)).toBe(b.id)
      resume.release()
      await moved
      hold.release()
      await running
      await until(
        async () => Boolean((await schedulerDb.getExecution(queued!.id))?.completedAt),
        "queued while arming"
      )
      expect(calls).toEqual([b.id])
    } finally {
      resume.release()
      hold.release()
      await running
    }
  })
})

it("T011 a queued start can return to the first leader while two pre-dispatch claims unwind", async () => {
  mockPolicy.maxConcurrentExecutions = 1
  await withSchedulingPair(async (_peer, _arm, _clock, handoff) => {
    const a = await scheduler.createTask(liveDraft({ id: "a" }))
    const b = await scheduler.createTask(
      liveDraft({
        id: "b",
        notification: { ...draft().notification, onStart: true },
        config: { ...draft().config, overlapPolicy: "queue-all" },
      })
    )
    const hold = latch(),
      entered = latch(),
      start = latch(),
      releaseStart = latch(),
      dispatch = latch(),
      releaseDispatch = latch()
    const calls: string[] = []
    registerTaskExecutor("test", async (task, run) => {
      if (task.id === a.id) {
        entered.release()
        await hold.promise
      } else calls.push(run.id)
      return { success: true }
    })
    const running = scheduler.runTaskNow(a.id)
    try {
      await entered.promise
      for (const id of ["one", "two"])
        expect((await scheduler.runTaskNow(b.id, { requestId: id }))?.status).toBe("pending")
      const original = SchedulerDatabase.prototype.markExecutionDispatched
      const notify = jest.mocked(notifyTaskEvent)
      notify.mockClear()
      notify.mockImplementationOnce(async () => {
        start.release()
        await releaseStart.promise
      })
      hold.release()
      await running
      await start.promise
      jest
        .spyOn(SchedulerDatabase.prototype, "markExecutionDispatched")
        .mockImplementationOnce(async function (this: SchedulerDatabase, ...args) {
          dispatch.release()
          await releaseDispatch.promise
          return original.apply(this, args)
        })
      await handoff()
      await dispatch.promise
      await handoff()
      releaseDispatch.release()
      releaseStart.release()
      await until(
        async () => Boolean((await schedulerDb.getExecution("manual-two"))?.completedAt),
        "both requests after two handoffs"
      )
      expect(calls).toEqual(["manual-one", "manual-two"])
      expect((await schedulerDb.getTask(b.id))?.runCount).toBe(2)
      expect(
        notify.mock.calls.filter(([task, , event]) => task.id === b.id && event === "start")
      ).toHaveLength(2)
    } finally {
      hold.release()
      releaseStart.release()
      releaseDispatch.release()
      await running
    }
  })
})

it("T011 remembers completion when a new leader is still checking for overlap", async () => {
  mockPolicy.maxConcurrentExecutions = 1
  await withSchedulingPair(async (peer, _arm, _clock, handoff) => {
    const b = await scheduler.createTask(
      liveDraft({ id: "b", config: { ...draft().config, overlapPolicy: "queue-all" } })
    )
    const hold = latch(),
      entered = latch(),
      blocked = latch(),
      resume = latch()
    const calls: unknown[] = []
    registerTaskExecutor("test", async (task) => {
      calls.push(task.payload?.message)
      if (task.payload?.message === "busy") {
        entered.release()
        await hold.promise
      }
      return { success: true }
    })
    const running = scheduler.runTaskNow(b.id, { payload: { message: "busy" }, requestId: "busy" })
    const delay = delaySchedulerSignal(
      peer,
      (event) =>
        event.type === "execution-update" &&
        event.executionId === "manual-busy" &&
        event.status === "completed"
    )
    try {
      await entered.promise
      const queued = await scheduler.runTaskNow(b.id, { payload: { message: "queued" } })
      expect(queued?.status).toBe("pending")
      const original = SchedulerDatabase.prototype.listLiveTaskExecutionIds
      jest
        .spyOn(SchedulerDatabase.prototype, "listLiveTaskExecutionIds")
        .mockImplementationOnce(async function (this: SchedulerDatabase, ...args) {
          const live = await original.apply(this, args)
          blocked.release()
          await resume.promise
          return live
        })
      const moved = handoff()
      await blocked.promise
      hold.release()
      await running
      await delay.entered
      delay.release()
      resume.release()
      await moved
      await until(
        async () => Boolean((await schedulerDb.getExecution(queued!.id))?.completedAt),
        "completion during claim"
      )
      expect(calls).toEqual(["busy", "queued"])
    } finally {
      delay.release()
      resume.release()
      hold.release()
      await running
    }
  })
})

it.each(["cancel", "replace"] as const)(
  "T011 hands off a queue head removed during the task read (%s)",
  async (action) => {
    mockPolicy.maxConcurrentExecutions = 1
    await withSchedulingPair(async (peer) => {
      const a = await scheduler.createTask(liveDraft({ id: "a" }))
      const b = await scheduler.createTask(
        liveDraft({
          id: "b",
          config: {
            ...draft().config,
            overlapPolicy: action === "replace" ? "queue-one" : "queue-all",
          },
        })
      )
      const hold = latch(),
        entered = latch(),
        calls: unknown[] = []
      registerTaskExecutor("test", async (task) => {
        if (task.id === a.id) {
          entered.release()
          await hold.promise
        } else calls.push(task.payload?.message)
        return { success: true }
      })
      const running = scheduler.runTaskNow(a.id)
      const read = holdCall("getTask", "drainOneBufferedStart")
      try {
        await entered.promise
        const queued = await scheduler.runTaskNow(b.id, {
          requestId: "old",
          payload: { message: "old" },
        })
        expect(queued?.status).toBe("pending")
        const later = { requestId: "later", payload: { message: "later" } }
        if (action === "cancel")
          expect((await scheduler.runTaskNow(b.id, later))?.status).toBe("pending")
        hold.release()
        await running
        await read.entered
        if (action === "cancel")
          expect(await scheduler.cancelExecution(queued!.id, b.id)).toMatchObject({
            cancelled: true,
          })
        else await peer.runTaskNow(b.id, later)
        read.release()
        await until(
          async () =>
            Boolean(
              (await schedulerDb.getExecution("manual-later"))?.completedAt &&
              (await schedulerDb.getExecution("manual-old"))?.completedAt
            ),
          "later request"
        )
        expect(calls).toEqual(["later"])
        expect((await schedulerDb.getExecution("manual-old"))?.status).toBe(
          action === "replace" ? "skipped" : "cancelled"
        )
      } finally {
        read.release()
        hold.release()
        await running
      }
    })
  }
)

it("T011 a later request cannot pass a queue head being read by another scheduler", async () => {
  const task = liveDraft({ config: { ...draft().config, overlapPolicy: "queue-all" } })
  await schedulerDb.createTask(task)
  const peer = createTaskScheduler(timing())
  await peer.initialize()
  const hold = latch(),
    entered = latch()
  const calls: unknown[] = []
  registerTaskExecutor("test", async (row) => {
    calls.push(row.payload?.message)
    if (calls.length === 1) {
      entered.release()
      await hold.promise
    }
    return { success: true }
  })
  const running = scheduler.runTaskNow(task.id, { payload: { message: "busy" } })
  const read = holdCall("getTask", "drainOneBufferedStart")
  try {
    await entered.promise
    const next = await scheduler.runTaskNow(task.id, { payload: { message: "older" } })
    expect(next?.status).toBe("pending")
    hold.release()
    await running
    await read.entered
    const last = await peer.runTaskNow(task.id, { payload: { message: "newer" } })
    read.release()
    await until(
      async () =>
        Boolean(
          (await schedulerDb.getExecution(next!.id))?.completedAt &&
          (await schedulerDb.getExecution(last!.id))?.completedAt
        ),
      "ordered submissions"
    )
    expect(calls).toEqual(["busy", "older", "newer"])
    expect(last?.status).toBe("pending")
  } finally {
    read.release()
    hold.release()
    await running
    peer.stop()
  }
})

it.each(
  (["event", "run-now"] as const).flatMap((triggerSource) =>
    ["before-release", "during-start"].map((stage) => ({ triggerSource, stage }))
  )
)(
  "T011 only the new leader dispatches a queued $triggerSource after handoff ($stage)",
  async ({ triggerSource, stage }) => {
    mockPolicy.maxConcurrentExecutions = 1
    await withSchedulingPair(async (peer, _arm, _clock, handoff) => {
      const a = await scheduler.createTask(liveDraft({ id: "a" }))
      const b = await scheduler.createTask(
        liveDraft({
          id: "b",
          notification: { ...draft().notification, onStart: stage === "during-start" },
          config: { ...draft().config, overlapPolicy: "queue-all" },
        })
      )
      const hold = latch(),
        entered = latch(),
        delayed = latch(),
        resume = latch()
      const calls: string[] = []
      const ownerSignal = (host: typeof scheduler, id: string) =>
        (
          host as unknown as { executionControllers: Map<string, { controller: AbortController }> }
        ).executionControllers.get(id)?.controller.signal
      registerTaskExecutor("test", async (task, run, signal) => {
        if (task.id === a.id) {
          entered.release()
          await hold.promise
        } else
          calls.push(
            ownerSignal(scheduler, run.id) === signal
              ? "former"
              : ownerSignal(peer, run.id) === signal
                ? "new"
                : run.id
          )
        return { success: true }
      })
      const running = scheduler.runTaskNow(a.id)
      try {
        await entered.promise
        const queued = await scheduler.runTaskNow(b.id, { triggerSource })
        expect(queued?.status).toBe("pending")
        const notify = jest.mocked(notifyTaskEvent)
        notify.mockClear()
        if (stage === "before-release") {
          await handoff()
          const delay = delaySchedulerSignal(
            peer,
            (event) =>
              event.type === "execution-update" &&
              event.taskId === a.id &&
              event.status === "completed"
          )
          void delay.entered.then(delayed.release)
          void resume.promise.then(delay.release)
        } else {
          notify.mockImplementationOnce(async () => {
            delayed.release()
            await resume.promise
          })
        }
        hold.release()
        await running
        await delayed.promise
        if (stage === "during-start") await handoff()
        resume.release()
        await until(
          async () => Boolean((await schedulerDb.getExecution(queued!.id))?.completedAt),
          "transferred receipt"
        )
        expect(calls).toEqual(["new"])
        expect((await schedulerDb.getTask(b.id))?.runCount).toBe(1)
        expect(
          notify.mock.calls.filter(([task, , event]) => task.id === b.id && event === "start")
        ).toHaveLength(stage === "during-start" ? 1 : 0)
      } finally {
        resume.release()
        hold.release()
        await running
      }
    })
  }
)

it.each(["queue-all", "queue-one"] as const)(
  "T011 preserves %s order when a new leader first finds the old leader at capacity",
  async (overlapPolicy) => {
    mockPolicy.maxConcurrentExecutions = 1
    await withSchedulingPair(async (_peer, _arm, _clock, handoff) => {
      const a = await scheduler.createTask(liveDraft({ id: "busy" }))
      const b = await scheduler.createTask(
        liveDraft({
          id: "waiting",
          config: { ...draft().config, overlapPolicy },
        })
      )
      const hold = latch(),
        entered = latch()
      const calls: unknown[] = []
      registerTaskExecutor("test", async (task) => {
        if (task.id === a.id) {
          entered.release()
          await hold.promise
        } else calls.push(task.payload?.message)
        return { success: true }
      })
      const running = scheduler.runTaskNow(a.id)
      try {
        await entered.promise
        const submit = (message: string) =>
          scheduler.runTaskNow(b.id, { payload: { message }, requestId: message })
        const first = await submit("first")
        const second = await submit("second")
        expect(first?.status).toBe("pending")
        expect(second?.status).toBe("pending")
        await handoff()
        hold.release()
        await running
        await until(async () => {
          const rows = await Promise.all(
            [first, second].map((row) => schedulerDb.getExecution(row!.id))
          )
          return rows.every((row) => row?.completedAt)
        }, "both manual receipts")
        expect(calls).toEqual(overlapPolicy === "queue-all" ? ["first", "second"] : ["second"])
        expect((await schedulerDb.getExecution(first!.id))?.status).toBe(
          overlapPolicy === "queue-all" ? "completed" : "skipped"
        )
        expect((await schedulerDb.getExecution(second!.id))?.status).toBe("completed")
        expect(await rawPendingStarts(b.id)).toBeUndefined()
      } finally {
        hold.release()
        await running
      }
    })
  }
)

it.each(
  (["run-now", "remote"] as const).flatMap((triggerSource) =>
    ["leader", "follower", "handoff"].flatMap((source) =>
      ["paused", "ended", "exhausted"].map((reason) => ({ source, reason, triggerSource }))
    )
  )
)(
  "T011 T130 manual request via $source preserves the automatic schedule state ($reason, $triggerSource)",
  async ({ source, reason, triggerSource }) => {
    mockPolicy.maxConcurrentExecutions = 1
    await withSchedulingPair(async (follower, _arm, _clock, handoff) => {
      const a = await scheduler.createTask(liveDraft({ id: "busy" }))
      const draftB = liveDraft({
        id: "manual",
        status: reason === "paused" ? "paused" : "expired",
        definitionRevision: "current",
        nextRunAt: undefined,
        runCount: 1,
        endAt: reason === "ended" ? new Date(Date.now() - 60_000) : undefined,
        config: {
          ...draft().config,
          overlapPolicy: "queue-all",
          maxRuns: reason === "exhausted" ? 1 : undefined,
        },
      })
      const b = reason === "paused" ? await scheduler.createTask(draftB) : draftB
      if (reason !== "paused") await schedulerDb.createTask(b)
      const entered = latch(),
        hold = latch()
      const calls: string[] = []
      registerTaskExecutor("test", async (task) => {
        calls.push(task.id)
        if (task.id === a.id) {
          entered.release()
          await hold.promise
        }
        return { success: true }
      })
      const first = scheduler.runTaskNow(a.id)
      try {
        await entered.promise
        const pending = await (source === "follower" ? follower : scheduler).runTaskNow(b.id, {
          triggerSource,
        })
        expect(pending?.status).toBe("pending")
        if (source === "handoff") await handoff()
        hold.release()
        await first
        await until(
          async () => Boolean((await schedulerDb.getExecution(pending!.id))?.completedAt),
          "manual request settled"
        )
        expect(await schedulerDb.getExecution(pending!.id)).toMatchObject({
          status: "completed",
          triggerSource,
        })
        expect(calls).toEqual([a.id, b.id])
        const after = await schedulerDb.getTask(b.id)
        expect(after?.status).toBe(b.status)
        expect(after?.runCount).toBe(b.runCount + 1)
        expect(after?.nextRunAt).toEqual(b.nextRunAt)
      } finally {
        hold.release()
        await first
      }
    })
  }
)

it("T012 admits only one start while two schedulers are still reading their first host limit", async () => {
  const reading = latch(),
    entered = latch(),
    hold = latch()
  mockPolicy.maxConcurrentExecutions = 1
  mockPolicyRead = reading.promise
  await restartScheduler()
  const peer = createTaskScheduler(timing())
  await peer.initialize()
  const a = await scheduler.createTask(liveDraft({ id: "a" }))
  const b = await scheduler.createTask(liveDraft({ id: "b" }))
  const calls: string[] = []
  registerTaskExecutor("test", async (task) => {
    calls.push(task.id)
    if (task.id === a.id) {
      entered.release()
      await hold.promise
    }
    return { success: true }
  })
  const first = scheduler.runTaskNow(a.id)
  try {
    await entered.promise
    const other = await peer.runTaskNow(b.id)
    expect(other).toMatchObject({ status: "skipped", terminalReason: "concurrency-blocked" })
    expect(calls).toEqual([a.id])
    reading.release()
    hold.release()
    await first
    expect((await peer.runTaskNow(b.id))?.status).toBe("completed")
    expect(calls).toEqual([a.id, b.id])
  } finally {
    reading.release()
    hold.release()
    await first
    peer.stop()
  }
})

it("T011 the leader drains a submitted queue when its slot frees after the follower closes", async () => {
  mockPolicy.maxConcurrentExecutions = 1
  await withSchedulingPair(async (follower) => {
    const task = liveDraft({ config: { ...draft().config, overlapPolicy: "queue-all" } })
    await schedulerDb.createTask(task)
    const entered = latch(),
      release = latch()
    const run = jest.fn(async () => {
      entered.release()
      await release.promise
      return { success: true }
    })
    registerTaskExecutor("test", run)
    const first = scheduler.runTaskNow(task.id)
    try {
      await entered.promise
      const pending = await follower.runTaskNow(task.id)
      expect(pending?.status).toBe("pending")
      follower.stop()
      release.release()
      await first
      await until(
        async () => (await schedulerDb.getExecution(pending!.id))?.status === "completed",
        "the leader drains the queue"
      )
      expect(run).toHaveBeenCalledTimes(2)
    } finally {
      release.release()
      await first
    }
  })
})

it("T002/T029 importing a skipped occurrence preserves its next unconsumed slot", async () => {
  const task = liveDraft()
  await schedulerDb.createTask(task)
  const skipped = await scheduler.skipNextOccurrence(task.id)
  expect(skipped?.nextRunAt).toEqual(new Date(task.nextRunAt!.getTime() + 60_000))
  const copy = await scheduler.exportTasks()
  expect((await scheduler.importTasks(copy, "replace")).imported).toBe(1)
  expect((await schedulerDb.getTask(task.id))?.nextRunAt).toEqual(skipped?.nextRunAt)
})

it.each(["complete", "error"] as const)(
  "T102 retains a mid-run opt-out before %s",
  async (event) => {
    const task = liveDraft({
      notification: { channels: ["toast"], onStart: false, onComplete: true, onError: true },
    })
    await schedulerDb.createTask(task)
    jest.mocked(notifyTaskEvent).mockClear()
    registerTaskExecutor("test", async () => {
      await scheduler.updateTask(task.id, {
        notification: { channels: ["none"], onComplete: false, onError: false },
      })
      return { success: event === "complete" }
    })
    const result = await scheduler.runTaskNow(task.id)
    expect(result?.status).toBe(event === "complete" ? "completed" : "failed")
    expect(notifyTaskEvent).not.toHaveBeenCalled()
  }
)
it("T102 keeps enabled destinations without disclosing old output to replacements", async () => {
  const task = liveDraft({
    notification: {
      channels: ["webhook", "toast", "im"],
      webhookUrl: "https://before.invalid",
      imTarget: { conversationKey: "first" },
      onStart: false,
      onComplete: true,
      onError: true,
    },
  })
  await schedulerDb.createTask(task)
  jest.mocked(notifyTaskEvent).mockClear()
  registerTaskExecutor("test", async () => {
    await scheduler.updateTask(task.id, {
      notification: {
        webhookUrl: "https://after.invalid",
        imTarget: { conversationKey: "second" },
        channels: ["im", "desktop", "toast", "webhook"],
      },
    })
    return { success: true }
  })
  expect((await scheduler.runTaskNow(task.id))?.status).toBe("completed")
  expect(jest.mocked(notifyTaskEvent).mock.calls[0][0].notification.channels).toEqual(["toast"])
})
it("T099/T100 a delivery acknowledged during a frequency edit stays recorded once", async () => {
  const task = liveDraft({
    notification: { channels: ["toast"], onStart: false, onComplete: true, onError: false },
  })
  await schedulerDb.createTask(task)
  const delivered: import("@/types/scheduler").TaskExecutionDeliverySummary = {
    status: "delivered",
    eventType: "complete",
    updatedAt: Date.now(),
    channels: [
      {
        channel: "toast",
        eventType: "complete",
        status: "delivered",
        attemptedAt: Date.now(),
        attempts: 1,
      },
    ],
  }
  const failed: typeof delivered = {
    ...delivered,
    status: "failed",
    channels: [{ ...delivered.channels[0], status: "failed" }],
  }
  registerTaskExecutor("test", async () => ({ success: true, delivery: failed }))
  const result = await scheduler.runTaskNow(task.id)
  jest
    .mocked(deliverTaskNotification)
    .mockClear()
    .mockImplementationOnce(async () => {
      await scheduler.updateTask(task.id, { trigger: { type: "interval", intervalMs: 120000 } })
      return delivered
    })
  const report = await scheduler.resendExecutionNotification(result!.id, { failedOnly: true })
  expect(report.ok).toBe(true)
  expect((await schedulerDb.getExecution(result!.id))?.delivery?.channels[0]).toMatchObject({
    attempts: 2,
    status: "delivered",
  })
  expect(
    await scheduler.resendExecutionNotification(result!.id, { failedOnly: true })
  ).toMatchObject({ ok: false, reason: "no-channels" })
  expect(deliverTaskNotification).toHaveBeenCalledTimes(1)
})

it("T007 a delayed gate cannot release old input to a new same-ID listener created in the same clock tick", async () => {
  jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: Date.now() })
  const input = {
    type: "test",
    id: "same-id",
    name: "before",
    trigger: { type: "event", eventType: "incident" },
  } as const
  const initial = await scheduler.createTask(input)
  const entered = latch(),
    hold = latch()
  registerEventFireGate("test", async () => {
    entered.release()
    await hold.promise
    return { fire: true, payload: { marker: "OLD" } }
  })
  const calls: unknown[] = []
  registerTaskExecutor("test", async (task) => {
    calls.push([task.name, task.payload?.marker])
    return { success: true }
  })
  const pending = scheduler.fireEventTasks("incident", "synthetic")
  try {
    await entered.promise
    expect(await scheduler.deleteTask(initial.id)).toBe(true)
    const fresh = await scheduler.createTask({ ...input, name: "new" })
    expect(fresh.updatedAt).toEqual(initial.updatedAt)
    expect(fresh.definitionRevision).not.toEqual(initial.definitionRevision)
    hold.release()
    const fired = await pending
    await settle(80)
    expect({ fired, calls }).toEqual({ fired: 0, calls: [] })
  } finally {
    hold.release()
    await pending
  }
})
it("T033 delete cannot cross into a replacement definition created with the same timestamp", async () => {
  jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: Date.now() })
  const input = {
    type: "test",
    id: "same-id",
    name: "before",
    trigger: { type: "event", eventType: "incident" },
  } as const
  const initial = await scheduler.createTask(input)
  const entered = latch(),
    hold = latch()
  const orig = SchedulerDatabase.prototype.deleteTask
  jest.spyOn(SchedulerDatabase.prototype, "deleteTask").mockImplementationOnce(async function (
    this: SchedulerDatabase,
    ...args
  ) {
    entered.release()
    await hold.promise
    return orig.apply(this, args)
  })
  const stale = scheduler.deleteTask(initial.id)
  try {
    await entered.promise
    expect(await scheduler.deleteTask(initial.id)).toBe(true)
    const fresh = await scheduler.createTask({ ...input, name: "new" })
    expect(fresh.definitionRevision).not.toEqual(initial.definitionRevision)
    hold.release()
    const deleted = await stale
    expect({ deleted, saved: (await schedulerDb.getTask(initial.id))?.name }).toEqual({
      deleted: false,
      saved: "new",
    })
  } finally {
    hold.release()
    await stale
  }
})
it("T007 skipped event cannot leave an orphan when the task is deleted before history insert", async () => {
  mockPolicy.maxConcurrentExecutions = 1
  await restartScheduler()
  const a = liveDraft({ id: "busy" }),
    b = liveDraft({
      id: "listener",
      trigger: { type: "event", eventType: "incident" },
      config: { ...draft().config, overlapPolicy: "skip" },
    })
  await schedulerDb.createTask(a)
  await schedulerDb.createTask(b)
  const entered = latch(),
    release = latch(),
    writing = latch(),
    resume = latch(),
    done = latch()
  const executor = jest.fn(async (task: ScheduledTask) => {
    if (task.id === a.id) {
      entered.release()
      await release.promise
    }
    return { success: true }
  })
  registerTaskExecutor("test", executor)
  const first = scheduler.runTaskNow(a.id)
  try {
    await entered.promise
    const original = SchedulerDatabase.prototype.createExecution
    jest
      .spyOn(SchedulerDatabase.prototype, "createExecution")
      .mockImplementationOnce(async function (this: SchedulerDatabase, ...args) {
        writing.release()
        await resume.promise
        try {
          return await original.apply(this, args)
        } finally {
          done.release()
        }
      })
    await scheduler.fireEventTasks("incident", "sensor", { input: "synthetic" })
    await writing.promise
    expect(await scheduler.deleteTask(b.id)).toBe(true)
    resume.release()
    await done.promise
    release.release()
    await first
    await settle(25)
    expect({
      rows: (await schedulerDb.getTaskExecutions(b.id)).map((run) => run.status),
      calls: executor.mock.calls.length,
    }).toEqual({ rows: [], calls: 1 })
  } finally {
    release.release()
    resume.release()
    await first
  }
})
it("T009/T125 stale interrupted receipt never reappears as a running row after retention cleanup", async () => {
  const task = liveDraft()
  await schedulerDb.createTask(task)
  const execution = {
    id: "stale-interrupt",
    taskId: task.id,
    taskType: "test",
    taskName: "review",
    retryAttempt: 0,
    startedAt: new Date(Date.now() - 31 * 86400_000),
    triggerSource: "run-now",
    status: "running",
    logs: [],
  } satisfies import("@/types/scheduler").TaskExecution
  await schedulerDb.createExecution(execution)
  expect(await schedulerDb.interruptStaleExecutions()).toBe(1)
  expect((await schedulerDb.getExecution(execution.id))?.status).toBe("cancelled")
  await schedulerDb.cleanupOldExecutions(30)
  const row = await schedulerDb.getExecution(execution.id)
  expect({
    row: row?.status,
    snapshot: (await schedulerDb.getRunSnapshot(200)).map((run) => run.status),
  }).toEqual({ row: undefined, snapshot: [] })
})
it("T022/T025 a changing edit in a follower releases the leader retry chain immediately", async () => {
  await withSchedulingPair(async (follower) => {
    const task = await scheduler.createTask({
      type: "test",
      name: "first",
      trigger: { type: "interval", intervalMs: 60_000 },
      payload: { val: "before" },
      config: { maxRetries: 1, retryDelay: 60_000, overlapPolicy: "skip" },
    })
    const calls: unknown[] = []
    registerTaskExecutor("test", async (task) => {
      calls.push(task.payload?.val)
      return { success: task.payload?.val === "after" }
    })
    const original = await scheduler.runTaskNow(task.id)
    expect(original?.terminalReason).toBe("retry-scheduled")
    const updated = await follower.updateTask(task.id, { payload: { val: "after" } })
    expect(updated?.payload?.val).toEqual("after")
    expect(await rawPendingStarts(task.id)).toBeFalsy()
    const newer = await scheduler.runTaskNow(task.id)
    expect({ calls, status: newer?.status, reason: newer?.terminalReason }).toEqual({
      calls: ["before", "after"],
      status: "completed",
      reason: "completed",
    })
  })
})

const remoteOwner = (id: string): Parameters<typeof scheduler.setTaskOwner>[1] => ({
  kind: "remote-host",
  hostId: "peer",
  hostLabel: "synthetic",
  remoteItemId: id,
  operationId: "op",
  movedAt: Date.now(),
})
const timingInput = (): Parameters<typeof scheduler.createTask>[0] => ({
  type: "test",
  name: "local",
  trigger: { type: "interval", intervalMs: 60_000 },
  config: { maxRetries: 1, retryDelay: 60_000, overlapPolicy: "skip" },
})
it("T007/T013 handoff cannot succeed before another page exits the local executor", async () => {
  const peer = createTaskScheduler(timing())
  await peer.initialize()
  const task = await scheduler.createTask(timingInput())
  const start = latch(),
    hold = latch()
  registerTaskExecutor("test", async () => {
    start.release()
    await hold.promise
    return { success: true }
  })
  const first = scheduler.runTaskNow(task.id)
  try {
    await start.promise
    const transfer = await peer
      .setTaskOwner(task.id, remoteOwner(task.id), { stopTimeoutMs: 25 })
      .catch(() => null)
    const live = await schedulerDb.listLiveTaskExecutionIds(task.id)
    const latest = await schedulerDb.getTask(task.id)
    expect({
      moved: !!transfer,
      live: live.length,
      owner: latest?.owner?.kind,
      status: latest?.status,
    }).toEqual({ moved: false, live: 1, owner: undefined, status: "active" })
  } finally {
    hold.release()
    await first
    peer.stop()
  }
})
it("T007/T033 delayed owner transfer cannot fence the new definition under the old ID", async () => {
  const peer = createTaskScheduler(timing())
  await peer.initialize()
  const task = await scheduler.createTask(timingInput())
  const entered = latch(),
    hold = latch()
  const orig = SchedulerDatabase.prototype.mutateTask
  jest.spyOn(SchedulerDatabase.prototype, "mutateTask").mockImplementationOnce(async function (
    this: SchedulerDatabase,
    ...args
  ) {
    entered.release()
    await hold.promise
    return orig.apply(this, args)
  })
  const action = scheduler.setTaskOwner(task.id, remoteOwner(task.id)).catch(() => null)
  try {
    await entered.promise
    expect(await peer.deleteTask(task.id)).toBe(true)
    await settle(15)
    const fresh = await peer.createTask({ ...timingInput(), id: task.id, name: "new" })
    expect(fresh.definitionRevision).not.toBe(task.definitionRevision)
    expect(fresh.createdAt.getTime()).toBeGreaterThan(task.createdAt.getTime())
    hold.release()
    const moved = await action
    const latest = await schedulerDb.getTask(task.id)
    expect({
      moved: !!moved,
      name: latest?.name,
      status: latest?.status,
      owner: latest?.owner?.kind,
    }).toEqual({ moved: false, name: "new", status: "active", owner: undefined })
  } finally {
    hold.release()
    await action
    peer.stop()
  }
})
it("T025 failed transfer preserves the original alarm", async () => {
  const task = await scheduler.createTask(timingInput())
  expect(scheduler.getStatus().scheduledCount).toBe(1)
  jest
    .spyOn(SchedulerDatabase.prototype, "mutateTask")
    .mockRejectedValueOnce(new Error("synthetic disk failure"))
  await expect(scheduler.setTaskOwner(task.id, remoteOwner(task.id))).rejects.toThrow(
    "synthetic disk failure"
  )
  expect({
    status: (await schedulerDb.getTask(task.id))?.status,
    armed: scheduler.getStatus().scheduledCount,
  }).toEqual({ status: "active", armed: 1 })
})
it("T022/T026 leader sweep recovers a retry whose follower notification failed", async () => {
  await withSchedulingPair(async (follower, arms, clock) => {
    const task = await scheduler.createTask(timingInput())
    const calls: number[] = []
    registerTaskExecutor("test", async (_t, e) => {
      calls.push(e.retryAttempt)
      return { success: calls.length > 1 }
    })
    const { executionChannel } = follower as unknown as { executionChannel: BroadcastChannel }
    const post = executionChannel.postMessage.bind(executionChannel)
    jest.spyOn(executionChannel, "postMessage").mockImplementation((message) => {
      if (message.type === "alarm-change" && message.retryId)
        throw new Error("synthetic delivery failure")
      post(message)
    })
    const first = await follower.runTaskNow(task.id)
    expect(first?.terminalReason).toBe("retry-scheduled")
    const pending = (await schedulerDb.listTasksWithPendingStarts(task.id))[0].pending.find(
      (start) => start.kind === "retry"
    )!
    follower.stop()
    await sweep()
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: pending.availableAt.getTime() + 1_000 })
    await sweep()
    clock.fire("retry:" + task.id, pending.availableAt.getTime())
    await settle(90)
    const row = await schedulerDb.getExecution(pending.executionId, { includePendingStarts: true })
    expect({
      calls,
      status: row?.status,
      alarm: arms.mock.calls.find(([id]) => id === "retry:" + task.id)?.[1],
    }).toEqual({ calls: [0, 1], status: "completed", alarm: pending.availableAt.getTime() })
  })
})

it("T125 a compact receipt arriving on another source is visible even when older than the current window", async () => {
  const now = Date.now(),
    a = liveDraft({ id: "a", type: "test" }),
    b = liveDraft({ id: "b", type: "plugin" })
  for (const t of [a, b]) await schedulerDb.createTask(t)
  const execution = {
    id: "app",
    taskId: a.id,
    taskType: a.type,
    taskName: "review",
    retryAttempt: 0,
    startedAt: new Date(now),
    triggerSource: "run-now",
    status: "completed",
    logs: [],
  } satisfies import("@/types/scheduler").TaskExecution
  await schedulerDb.createExecution(execution)
  expect((await schedulerDb.getRunSnapshot(200, now - 60000)).map((x) => x.id)).toEqual(["app"])
  const receipt = {
    ...execution,
    id: "plugin",
    taskId: b.id,
    taskType: b.type,
    startedAt: new Date(now - 90000).toISOString(),
  }
  await getDb().scheduledTasks.update(b.id, { recentRunReceipts: JSON.stringify([receipt]) })
  expect((await schedulerDb.getExecution(receipt.id))?.taskId).toBe("b")
  const incremental = await schedulerDb.getRunSnapshot(200, now - 60000)
  const fresh = await schedulerDb.getRunSnapshot(201, now - 60000)
  expect({ incremental: incremental.map((x) => x.id), fresh: fresh.map((x) => x.id) }).toEqual({
    incremental: ["app", "plugin"],
    fresh: ["app", "plugin"],
  })
})
it("T001 stale replacement preview cannot authorize replacing a new same-ID task in the same tick", async () => {
  jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: Date.now() })
  const initial = await scheduler.createTask(timingInput())
  const expectedTaskVersions = [
    {
      id: initial.id,
      updatedAt: initial.updatedAt.toISOString(),
      definitionRevision: initial.definitionRevision,
    },
  ]
  expect(await scheduler.deleteTask(initial.id)).toBe(true)
  const fresh = await scheduler.createTask({ ...timingInput(), id: initial.id, name: "new" })
  expect(fresh.definitionRevision).not.toEqual(initial.definitionRevision)
  const result = await scheduler.importTasks(
    { version: 1, tasks: [liveDraft({ id: "replacement" })] },
    "replace",
    { expectedTaskVersions }
  )
  expect({
    imported: result.imported,
    newTask: (await schedulerDb.getTask(fresh.id))?.name,
  }).toEqual({ imported: 0, newTask: "new" })
})
it("T010 no BroadcastChannel should not silently acknowledge a short follower once with no timer", async () => {
  const original = globalThis.BroadcastChannel
  Reflect.deleteProperty(globalThis, "BroadcastChannel")
  const follower = createTaskScheduler({
    ...timing(),
    supportsLeaderElection: true,
    isLeader: () => false,
    onLeaderChange: () => () => {},
  } as import("@/types/scheduler").LeaderAwareTimingDriver)
  try {
    await follower.initialize()
    await expect(
      follower.createTask({
        type: "test",
        name: "short",
        trigger: { type: "once", runAt: new Date(Date.now() + 2500) },
      })
    ).rejects.toThrow(/leader/i)
    expect(await schedulerDb.getAllTasks()).toHaveLength(0)
  } finally {
    follower.stop()
    globalThis.BroadcastChannel = original
  }
})

it.each(["skip", "reschedule", "skip-overridden", "edit-override"])(
  "T022/T029 %s leaves the earlier retry runnable exactly once",
  async (action) => {
    const clock = controlledTiming()
    await restartScheduler(clock.driver)
    const task = await scheduler.createTask(timingInput())
    const calls: number[] = []
    registerTaskExecutor("test", async (_t, e) => {
      calls.push(e.retryAttempt)
      return { success: calls.length > 1 }
    })
    expect((await scheduler.runTaskNow(task.id))?.terminalReason).toBe("retry-scheduled")
    const pending = (await schedulerDb.listTasksWithPendingStarts(task.id))[0].pending.find(
      (start) => start.kind === "retry"
    )!
    if (action === "edit-override") {
      const runAt = new Date(Date.now() + 120_000)
      await scheduler.updateTask(task.id, {
        trigger: { ...task.trigger, nextRunOverride: { runAt } },
      })
      expect((await scheduler.getTask(task.id))?.nextRunAt).toEqual(runAt)
    } else {
      if (action !== "skip")
        await scheduler.rescheduleNextOccurrence(task.id, new Date(Date.now() + 120_000))
      if (action !== "reschedule") await scheduler.skipNextOccurrence(task.id)
    }
    const planned = (await scheduler.getTask(task.id))!.nextRunAt
    clock.fire("retry:" + task.id, pending.availableAt.getTime())
    await settle(60)
    await sweep()
    const before = await schedulerDb.getExecution(pending.executionId, {
      includePendingStarts: true,
    })
    const newer = await scheduler.runTaskNow(task.id)
    expect((await scheduler.getTask(task.id))!.nextRunAt).toEqual(planned)
    const second = controlledTiming()
    await restartScheduler(second.driver)
    second.fire("retry:" + task.id, pending.availableAt.getTime())
    await settle(60)
    const after = await schedulerDb.getExecution(pending.executionId, {
      includePendingStarts: true,
    })
    expect({ before: before?.status, after: after?.status, newer: newer?.status, calls }).toEqual({
      before: "completed",
      after: "completed",
      newer: "completed",
      calls: [0, 1, 0],
    })
  }
)

it("T047 refuses a backfill confirmed for a different definition under the same ID", async () => {
  jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: Date.now() })
  const task = await scheduler.createTask(timingInput())
  jest.setSystemTime(task.createdAt.getTime() + 180000)
  const executor = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", executor)
  const range = {
    start: new Date(Date.now() - 120000),
    end: new Date(Date.now() - 1000),
    reprocess: "all" as const,
    expectedTask: {
      id: task.id,
      updatedAt: task.updatedAt.toISOString(),
      definitionRevision: task.definitionRevision,
    },
  }
  expect((await scheduler.previewBackfill(task.id, range)).length).toBeGreaterThan(0)
  await scheduler.deleteTask(task.id)
  jest.setSystemTime(task.createdAt.getTime())
  const fresh = await scheduler.createTask({ ...timingInput(), id: task.id, name: "replacement" })
  jest.setSystemTime(task.createdAt.getTime() + 180000)
  expect(fresh.updatedAt).toEqual(task.updatedAt)
  await expect(scheduler.backfillTask(task.id, range)).rejects.toThrow(/changed/)
  await expect(scheduler.previewBackfill(task.id, range)).rejects.toThrow(/changed/)
  expect(executor).not.toHaveBeenCalled()
})

it.each(["skip", "cancel-previous", "queue-one"] as const)(
  "T022 a second window respects %s while a retry is pending",
  async (overlapPolicy) => {
    await withSchedulingPair(async (follower, _arms, clock) => {
      const input = timingInput()
      const task = await scheduler.createTask({
        ...input,
        config: { ...input.config, overlapPolicy },
      })
      const calls: number[] = []
      registerTaskExecutor("test", async (_t, run) => {
        calls.push(run.retryAttempt)
        return { success: calls.length > 1 }
      })
      expect((await scheduler.runTaskNow(task.id))?.terminalReason).toBe("retry-scheduled")
      const pending = (await schedulerDb.listTasksWithPendingStarts(task.id))[0].pending.find(
        (start) => start.kind === "retry"
      )!
      const submitted = await follower.runTaskNow(task.id)
      if (overlapPolicy === "queue-one") expect(submitted?.status).toBe("pending")
      else expect(submitted?.terminalReason).toBe("retry-chain-active")
      expect(calls).toEqual([0])
      clock.fire("retry:" + task.id, pending.availableAt.getTime())
      await until(
        async () => (await schedulerDb.getExecution(pending.executionId))?.status === "completed",
        "the retry finishes before another task start"
      )
      if (overlapPolicy === "queue-one") {
        await until(
          async () => (await schedulerDb.getExecution(submitted!.id))?.status === "completed",
          "the queued task finishes after the retry"
        )
      }
      expect(calls).toEqual(overlapPolicy === "queue-one" ? [0, 1, 0] : [0, 1])
    })
  }
)

it("T033 a rejected first alarm cannot roll back a different task created in the same millisecond", async () => {
  const driver = timing()
  driver.arm = async (id) => {
    const original = (await schedulerDb.getTask(id))!
    await schedulerDb.deleteTask(id)
    await schedulerDb.createTask({ ...original, name: "replacement", definitionRevision: "new" })
    throw new Error("alarm refused")
  }
  await restartScheduler(driver)
  const input = { ...timingInput(), id: "rollback" }
  await expect(scheduler.createTask(input)).rejects.toMatchObject({
    code: "SCHEDULE_FAILED",
    message: expect.stringContaining("changed"),
  })
  expect(await schedulerDb.getTask(input.id)).toMatchObject({
    name: "replacement",
    definitionRevision: "new",
  })
})

it("T020/T021 keep the retry budget when a second event arrives after admission", async () => {
  const task = await scheduler.createTask(
    liveDraft({
      trigger: { type: "event", eventType: "tick" },
      config: {
        ...draft().config,
        maxRuns: 1,
        overlapPolicy: "allow",
        maxRetries: 1,
        retryDelay: 60000,
      },
    })
  )
  const entered = latch(),
    go = latch()
  registerTaskExecutor("test", async (_task, e) => {
    entered.release()
    await go.promise
    return { success: e.retryAttempt === 1 }
  })
  try {
    await scheduler.fireEventTasks("tick")
    await entered.promise
    const afterFirst = await scheduler.getTask(task.id)
    await scheduler.fireEventTasks("tick")
    const afterSecond = await scheduler.getTask(task.id)
    go.release()
    await until(() => scheduler.getActiveWorkCount() === 0, "failed attempt released")
    expect(afterFirst).toMatchObject({ status: "active", runCount: 1 })
    expect(afterSecond).toMatchObject({ status: "active", runCount: 1 })
    expect(await rawPendingStarts(task.id)).toContain("retry")
    const history = await schedulerDb.getTaskExecutions(task.id)
    expect(history).toHaveLength(2)
    expect(history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: "failed",
          retryAttempt: 0,
          terminalReason: "retry-scheduled",
        }),
        expect.objectContaining({ status: "pending", retryAttempt: 1, triggerSource: "retry" }),
      ])
    )
  } finally {
    go.release()
  }
})

it("T017 unmet dependencies on a scheduled slot do not permanently use its only run", async () => {
  const clock = controlledTiming()
  await restartScheduler(clock.driver)
  const parent = await scheduler.createTask(liveDraft({ id: "a" }))
  const arm = jest.spyOn(clock.driver, "arm")
  const child = await scheduler.createTask(
    liveDraft({
      id: "b",
      trigger: { type: "interval", intervalMs: 60000, dependsOn: ["a"] },
      config: { ...draft().config, maxRuns: 1 },
    })
  )
  const calls: string[] = []
  registerTaskExecutor("test", async (t) => {
    calls.push(t.id)
    return { success: true }
  })
  jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: child.nextRunAt! })
  clock.fire(child.id, child.nextRunAt!.getTime())
  await until(
    async () => !!(await schedulerDb.getTaskExecutions(child.id))[0]?.completedAt,
    "skipped slot"
  )
  await until(() => scheduler.getActiveWorkCount() === 0, "skipped attempt released")
  expect(await schedulerDb.getTaskExecutions(child.id)).toMatchObject([
    { status: "skipped", terminalReason: "dependencies-unmet" },
  ])
  expect(await scheduler.getTask(child.id)).toMatchObject({
    status: "active",
    runCount: 0,
    nextRunAt: new Date(child.nextRunAt!.getTime() + 60000),
  })
  expect(arm).toHaveBeenCalledWith(child.id, child.nextRunAt!.getTime() + 60000)
  await scheduler.runTaskNow(parent.id)
  await until(
    async () => (await scheduler.getTask(child.id))?.successCount === 1,
    "dependency triggered"
  )
  expect(calls).toEqual(["a", "b"])
  expect((await scheduler.getTask(child.id))?.runCount).toBe(1)
})

it.each(["same page", "another page"])(
  "T136 completion from old target does not trigger obsolete forward rules on %s",
  async (page) => {
    const peer = createTaskScheduler(timing())
    const next = await scheduler.createTask(liveDraft({ id: "b" }))
    const task = await scheduler.createTask(
      liveDraft({ id: "a", payload: { target: "first" }, onSuccessTaskIds: [next.id] })
    )
    const entered = latch(),
      go = latch(),
      calls: string[] = []
    registerTaskExecutor("test", async (t) => {
      calls.push(t.id)
      entered.release()
      await go.promise
      return { success: true }
    })
    jest.mocked(emitSchedulerEvent).mockClear()
    const run = scheduler.runTaskNow(task.id)
    try {
      await entered.promise
      const editor = page === "same page" ? scheduler : peer
      await editor.updateTask(task.id, { payload: { target: "second" }, onSuccessTaskIds: [] })
      go.release()
      expect(await run).toMatchObject({ status: "completed" })
      expect(
        await schedulerDb.hasFreshDependencies({
          ...next,
          trigger: { ...next.trigger, dependsOn: [task.id] },
        })
      ).toBe(false)
      expect(emitSchedulerEvent).not.toHaveBeenCalled()
      await settle(50)
      expect(await schedulerDb.getTaskExecutions(next.id)).toEqual([])
      expect(calls).toEqual(["a"])
    } finally {
      go.release()
      peer.stop()
    }
  }
)

it("T007 allow two independent events if the first settles during the second gate", async () => {
  const task = await scheduler.createTask(
    liveDraft({
      trigger: { type: "event", eventType: "evt" },
      config: { ...draft().config, overlapPolicy: "allow" },
    })
  )
  const entered = latch(),
    go = latch(),
    arrived = latch(),
    lift = latch(),
    calls: string[] = []
  registerTaskExecutor("test", async (t) => {
    calls.push(String((t.payload?.event as { data: { id: string } }).data.id))
    entered.release()
    await go.promise
    return { success: true }
  })
  registerEventFireGate("test", async (_task, e) => {
    if (e.data?.id === "second") {
      arrived.release()
      await lift.promise
    }
    return { fire: true }
  })
  try {
    await scheduler.fireEventTasks("evt", "source", { id: "first" })
    await entered.promise
    const second = scheduler.fireEventTasks("evt", "source", { id: "second" })
    await arrived.promise
    go.release()
    await until(async () => (await scheduler.getTask(task.id))?.successCount === 1, "first done")
    lift.release()
    expect(await second).toBe(1)
    await until(
      async () => (await scheduler.getTask(task.id))?.successCount === 2,
      "second completed"
    )
    expect(calls).toEqual(["first", "second"])
  } finally {
    go.release()
    lift.release()
  }
})

it.each([false, true])("T129 grace slot behind a slow replay, delay %p", async (delay) => {
  const live = Date.now() + 3 * 60_000
  jest.mocked(notifyTaskEvent).mockClear()
  const task = liveDraft({
    notification: { ...draft().notification, onStart: true },
    nextRunAt: new Date(live - 60_000),
    trigger: { type: "interval", intervalMs: 60_000 },
    config: {
      ...draft().config,
      missedRunPolicy: "latest",
      maxMissedRuns: 1,
      catchupWindowMs: 61_000,
    },
  })
  await schedulerDb.createTask(task)
  const fired: unknown[] = []
  registerTaskExecutor("test", async (_task, run) => {
    fired.push([run.triggerSource, Date.now() - run.scheduledFor!.getTime()])
    if (delay && run.triggerSource === "catch-up") jest.setSystemTime(live + 65_000)
    return { success: true }
  })
  await scheduler.reconcileTimingAuthority()
  jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: live + 100 })
  await sweep()
  expect(fired).toEqual(
    delay
      ? [["catch-up", 60_100]]
      : [
          ["catch-up", 60_100],
          ["schedule", 100],
        ]
  )
  expect(
    jest.mocked(notifyTaskEvent).mock.calls.filter(([, , event]) => event === "start")
  ).toHaveLength(fired.length)
  if (delay) {
    const skipped = (await schedulerDb.getTaskExecutions(task.id)).find(
      (row) => row.scheduledFor?.getTime() === live
    )
    expect(skipped).toMatchObject({ status: "skipped", terminalReason: "catchup-window-expired" })
  }
})

it.each(["leader", "follower"])(
  "T001 T010 T035 %s saved once cannot lose its alarm while awaiting activation",
  async (page) => {
    const exercise = async (
      writer: typeof scheduler,
      clock: ReturnType<typeof controlledTiming>
    ) => {
      const slot = new Date(Date.now() + 60_000)
      jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: Date.now() })
      const task = liveDraft({ id: "during-import", trigger: { type: "once", runAt: slot } })
      const calls: string[] = []
      registerTaskExecutor("test", async (t) => {
        calls.push(t.id)
        return { success: true }
      })
      const base = SchedulerDatabase.prototype.mutateTask
      jest.spyOn(SchedulerDatabase.prototype, "mutateTask").mockImplementationOnce(async function (
        this: SchedulerDatabase,
        ...args
      ) {
        jest.setSystemTime(slot.getTime() + 3)
        clock.fire(task.id, slot.getTime())
        await settle(40)
        return base.apply(this, args)
      })
      const result = await writer.importTasks({ version: 1, tasks: [task] }, "replace")
      expect(result).toEqual({ imported: 1, skipped: 0, errors: [] })
      await until(
        async () => (await schedulerDb.getTask(task.id))?.status === "expired",
        "one shot finalized"
      )
      await sweep()
      expect(calls).toEqual([task.id])
      expect(await schedulerDb.getTaskExecutions(task.id)).toMatchObject([
        { status: "completed", scheduledFor: slot },
      ])
    }
    if (page === "leader") {
      const clock = controlledTiming()
      await restartScheduler(clock.driver)
      await exercise(scheduler, clock)
    } else await withSchedulingPair((follower, _arm, clock) => exercise(follower, clock))
  }
)
it.each([false, true])(
  "T017 T020 T021 completion still publishes dependencies when extra event exceeds run budget %p",
  async (duplicate) => {
    const parent = await scheduler.createTask(
      liveDraft({
        id: "parent",
        trigger: { type: "event", eventType: "evt" },
        config: { ...draft().config, maxRuns: 1, maxRetries: 0, overlapPolicy: "allow" },
      })
    )
    const child = await scheduler.createTask(
      liveDraft({
        id: "child",
        trigger: { type: "event", eventType: "other", dependsOn: [parent.id] },
      })
    )
    const entered = latch(),
      go = latch(),
      calls: string[] = []
    registerTaskExecutor("test", async (t) => {
      calls.push(t.id)
      entered.release()
      await go.promise
      return { success: true }
    })
    try {
      await scheduler.fireEventTasks("evt")
      await entered.promise
      if (duplicate) await scheduler.fireEventTasks("evt")
      const during = (await schedulerDb.getTask(parent.id))?.status
      go.release()
      await until(
        async () => (await schedulerDb.getTask(parent.id))?.successCount === 1,
        "parent finished"
      )
      expect(during).toBe("active")
      await until(
        async () => (await schedulerDb.getTask(child.id))?.successCount === 1,
        "dependent finished"
      )
      expect(calls).toEqual([parent.id, child.id])
    } finally {
      go.release()
    }
  }
)
it.each(["leader", "follower"])(
  "T011 T022 %s queue of another task resumes while the failed execution waits a minute before retry",
  async (page) => {
    mockPolicy.maxConcurrentExecutions = 1
    await withSchedulingPair(async (follower) => {
      const a = await scheduler.createTask(
        liveDraft({
          id: "a",
          config: { ...draft().config, maxRetries: 1, retryDelay: 60_000, maxRetryDelay: 60_000 },
        })
      )
      const b = await scheduler.createTask(
        liveDraft({ id: "b", config: { ...draft().config, overlapPolicy: "queue-all" } })
      )
      const calls: string[] = [],
        entered = latch(),
        go = latch()
      registerTaskExecutor("test", async (t) => {
        calls.push(t.id)
        entered.release()
        await go.promise
        return { success: t.id !== a.id }
      })
      const run = scheduler.runTaskNow(a.id)
      try {
        await entered.promise
        const bRun = await (page === "leader" ? scheduler : follower).runTaskNow(b.id)
        expect(bRun?.status).toBe("pending")
        await settle(20)
        go.release()
        const first = await run
        expect(first?.terminalReason).toBe("retry-scheduled")
        await until(
          async () => (await schedulerDb.getExecution(bRun!.id))?.status === "completed",
          "queue resumed"
        )
        expect(calls).toEqual(["a", "b"])
      } finally {
        go.release()
        await run
      }
    })
  }
)

it.each([true, false])(
  "T017 T029 T032 dependent trigger retains its original interval grid and override %p",
  async (override) => {
    const a = await scheduler.createTask(liveDraft({ id: "p" }))
    const b = await scheduler.createTask(
      liveDraft({ id: "c", trigger: { type: "interval", intervalMs: 60_000, dependsOn: [a.id] } })
    )
    const target = new Date(Date.now() + 180_000)
    if (override) await scheduler.rescheduleNextOccurrence(b.id, target)
    const before = await schedulerDb.getTask(b.id)
    const calls: string[] = []
    registerTaskExecutor("test", async (t) => {
      calls.push(t.id)
      return { success: true }
    })
    await settle(100)
    await scheduler.runTaskNow(a.id)
    await until(async () => (await schedulerDb.getTask(b.id))?.successCount === 1, "child ran")
    await settle(100)
    const after = await schedulerDb.getTask(b.id)
    expect(calls).toEqual([a.id, b.id])
    expect(after?.trigger.nextRunOverride).toEqual(before?.trigger.nextRunOverride)
    expect(after?.nextRunAt).toEqual(before?.nextRunAt)
  }
)

it.each([false, true])(
  "T001 replace preflights impossible cron before deleting existing records (cursor supplied %p)",
  async (withCursor) => {
    const previous = await scheduler.createTask(liveDraft({ id: "old" }))
    registerTaskExecutor("test", async () => ({ success: true }))
    const history = await scheduler.runTaskNow(previous.id)
    const impossible = liveDraft({
      id: "impossible",
      trigger: { type: "cron", cronExpression: "0 0 31 2,4 *", timezone: "UTC" },
      nextRunAt: withCursor ? new Date(Date.now() + 80_000) : undefined,
    })
    const result = await scheduler.importTasks({ version: 1, tasks: [impossible] }, "replace")
    const old = await schedulerDb.getTask(previous.id)
    const savedHistory = await schedulerDb.getExecution(history!.id)
    const saved = await schedulerDb.getTask(impossible.id)
    expect(saved).toBeNull()
    expect(scheduler.getStatus().scheduledCount).toBe(1)
    const { parseTaskImport } = await import("./task-import")
    expect(() => parseTaskImport({ version: 1, tasks: [impossible] })).toThrow()
    expect(result.imported).toBe(0)
    expect(old).toBeTruthy()
    expect(savedHistory).toBeTruthy()
  }
)
it("T003 T035 surfaces the exact failure of an alarm in localized error messages", async () => {
  const driver = timing()
  await restartScheduler(driver)
  jest.spyOn(driver, "arm").mockRejectedValueOnce(new Error("test alarm error"))
  const task = liveDraft({ id: "imported", name: "Fails alarm" })
  const result = await scheduler.importTasks({ version: 1, tasks: [task] })
  const { taskImportIssues } = await import("@/lib/scheduler/task-import")
  const issues = result.errors.flatMap(taskImportIssues)
  expect(issues).toContainEqual(expect.objectContaining({ name: task.name, code: "paused" }))
})

it.each(["manual", "event"])(
  "T020 T021 T023 %s retry consumes one logical operation",
  async (source) => {
    const clock = controlledTiming()
    await restartScheduler(clock.driver)
    const task = await scheduler.createTask(
      liveDraft({
        id: "budget",
        trigger: { type: "event", eventType: "evt" },
        config: { ...draft().config, maxRuns: 1, maxRetries: 1, retryDelay: 60_000 },
      })
    )
    const calls: number[] = []
    registerTaskExecutor("test", async (_task, r) => {
      calls.push(r.retryAttempt)
      return { success: r.retryAttempt === 1 }
    })
    if (source === "manual") await scheduler.runTaskNow(task.id)
    else await scheduler.fireEventTasks("evt")
    await until(async () => !!(await rawPendingStarts(task.id))?.includes("retry"), "pending retry")
    const [row] = await schedulerDb.listTasksWithPendingStarts(task.id)
    const retry = row.pending.find((p) => p.kind === "retry")
    if (retry && retry.kind === "retry") clock.fire("retry:" + task.id, retry.availableAt.getTime())
    await until(
      async () => (await schedulerDb.getTask(task.id))?.successCount === 1,
      "retry settled"
    )
    await settle(50)
    const saved = await schedulerDb.getTask(task.id)
    expect(calls).toEqual([0, 1])
    expect(saved?.status).toBe("expired")
    expect(saved?.runCount).toBe(1)
  }
)
it.each(["run-now", "remote"] as const)(
  "T022 T129 %s retry leaves a future one-shot armed after using only one run",
  async (triggerSource) => {
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: fixtureNow })
    const slot = new Date(Date.now() + 3_600_000)
    const clock = controlledTiming()
    const task = liveDraft({
      trigger: { type: "once", runAt: slot },
      nextRunAt: slot,
      config: { ...draft().config, maxRuns: 2, maxRetries: 1, retryDelay: 60_000 },
    })
    await schedulerDb.createTask(task)
    await restartScheduler(clock.driver)
    const calls: string[] = []
    registerTaskExecutor("test", async (_row, run) => {
      calls.push(run.triggerSource!)
      return { success: calls.length > 1 }
    })
    await scheduler.runTaskNow(task.id, { triggerSource })
    const retry = (await schedulerDb.listTasksWithPendingStarts(task.id))[0].pending[0]
    if (retry.kind !== "retry") throw new Error("Missing retry")
    jest.setSystemTime(retry.availableAt)
    clock.fire("retry:" + task.id, +retry.availableAt)
    await until(
      async () =>
        (await schedulerDb.getTask(task.id))?.successCount === 1 &&
        scheduler.getActiveWorkCount() === 0,
      "manual retry settled"
    )
    expect(await schedulerDb.getTask(task.id)).toMatchObject({
      status: "active",
      runCount: 1,
      nextRunAt: slot,
    })
    jest.setSystemTime(slot)
    await deliverScheduledSlot(task.id, slot)
    expect(calls).toEqual([triggerSource, "retry", "schedule"])
    expect(await schedulerDb.getTask(task.id)).toMatchObject({
      status: "expired",
      runCount: 2,
      successCount: 2,
    })
  }
)

it("T020 a simultaneous pre-dispatch failure cannot double spend an event reservation", async () => {
  const task = await scheduler.createTask(
    liveDraft({
      trigger: { type: "event", eventType: "go" },
      config: { ...draft().config, maxRuns: 1, overlapPolicy: "allow" },
      notification: { ...draft().notification, onStart: true },
    })
  )
  const announcing = latch(),
    rejectStart = latch(),
    entered = latch(),
    hold = latch()
  jest.mocked(notifyTaskEvent).mockImplementationOnce(async () => {
    announcing.release()
    await rejectStart.promise
    throw new Error("start notification failed")
  })
  const executor = jest.fn(async () => {
    entered.release()
    await hold.promise
    return { success: true }
  })
  registerTaskExecutor("test", executor)
  try {
    await scheduler.fireEventTasks("go")
    await announcing.promise
    await scheduler.fireEventTasks("go")
    await entered.promise
    rejectStart.release()
    await until(
      async () =>
        (await schedulerDb.getTaskExecutions(task.id)).some((row) => row.status === "failed"),
      "pre-dispatch failure saved"
    )
    hold.release()
    await until(
      async () => (await schedulerDb.getTask(task.id))?.status === "expired",
      "last event spent the budget"
    )
    expect(await schedulerDb.getTask(task.id)).toMatchObject({
      status: "expired",
      runCount: 1,
      successCount: 1,
    })
    expect(executor).toHaveBeenCalledTimes(1)
  } finally {
    rejectStart.release()
    hold.release()
  }
})

it.each(["dispatch", "start"])(
  "T017 T020 a transient %s failure spends neither dependency nor event budget",
  async (phase) => {
    const clock = controlledTiming()
    await restartScheduler(clock.driver)
    const parent = await scheduler.createTask(liveDraft({ id: "parent" }))
    await schedulerDb.createExecution({
      id: "ready-parent",
      taskId: parent.id,
      taskName: parent.name,
      taskType: parent.type,
      status: "completed",
      startedAt: new Date(),
      completedAt: new Date(),
      retryAttempt: 0,
      logs: [],
    })
    const child = await scheduler.createTask(
      liveDraft({
        id: "child",
        trigger: { type: "event", eventType: "evt", dependsOn: [parent.id] },
        config: { ...draft().config, maxRetries: 1, retryDelay: 60_000, maxRuns: 1 },
        notification: { ...draft().notification, onStart: true },
      })
    )
    const calls: string[] = []
    registerTaskExecutor("test", async (t, r) => {
      calls.push(t.id + "/" + r.retryAttempt)
      return { success: true }
    })
    expect(await schedulerDb.hasFreshDependencies(child)).toBe(true)
    if (phase === "dispatch")
      jest
        .spyOn(SchedulerDatabase.prototype, "markExecutionDispatched")
        .mockRejectedValueOnce(new Error("transient database error"))
    else
      jest
        .mocked(notifyTaskEvent)
        .mockRejectedValueOnce(new Error("transient start notification error"))
    await scheduler.fireEventTasks("evt")
    await until(
      async () => !!(await schedulerDb.getTaskExecutions(child.id)).some((e) => !!e.completedAt),
      "first attempt settled"
    )
    await until(() => scheduler.getActiveWorkCount() === 0, "pre-dispatch release")
    expect(await schedulerDb.listTasksWithPendingStarts(child.id)).toEqual([])
    expect(await schedulerDb.getTask(child.id)).toMatchObject({ status: "active", runCount: 0 })
    expect(await schedulerDb.getTaskExecutions(child.id)).toMatchObject([{ status: "failed" }])
    expect((await schedulerDb.getTask(parent.id))?.runCount).toBe(0)
    expect(await schedulerDb.hasFreshDependencies(child)).toBe(true)
    expect(calls).toEqual([])
    await scheduler.runTaskNow(parent.id)
    await until(() => calls.length === 2, "released by parent")
    expect(calls).toEqual(["parent/0", "child/0"])
    await until(() => scheduler.getActiveWorkCount() === 0, "second event completed")
    expect(await schedulerDb.getTask(child.id)).toMatchObject({ runCount: 1, successCount: 1 })
  }
)

it.each([0, 1])(
  "T017 T021 simultaneous reserved executions each forward completion (%p retries)",
  async (maxRetries) => {
    const a = await scheduler.createTask(
      liveDraft({
        id: "parent",
        trigger: { type: "event", eventType: "evt" },
        onSuccessTaskIds: ["child"],
        config: { ...draft().config, maxRuns: 2, maxRetries, overlapPolicy: "allow" },
      })
    )
    await scheduler.createTask(
      liveDraft({
        id: "child",
        trigger: { type: "event", eventType: "other" },
        config: { ...draft().config, overlapPolicy: "allow" },
      })
    )
    const one = latch(),
      two = latch(),
      ready = latch(),
      calls: string[] = []
    registerTaskExecutor("test", async (t) => {
      calls.push(t.id)
      if (t.id === a.id) {
        if (calls.length === 1) await one.promise
        else {
          ready.release()
          await two.promise
        }
      }
      return { success: true }
    })
    try {
      await Promise.all([scheduler.fireEventTasks("evt"), scheduler.fireEventTasks("evt")])
      await ready.promise
      one.release()
      await until(() => calls.includes("child"), "first forwarded")
      await settle(60)
      const midway = await schedulerDb.getTask(a.id)
      expect(midway).toMatchObject({ status: "active", runCount: 2 })
      expect(await scheduler.fireEventTasks("evt")).toBe(0)
      two.release()
      await until(async () => (await schedulerDb.getTask(a.id))?.successCount === 2, "both settled")
      await until(
        async () => (await schedulerDb.getTask("child"))?.successCount === 2,
        "both forwarded"
      )
      expect((await schedulerDb.getTask(a.id))?.status).toBe("expired")
      expect(calls.filter((id) => id === "child")).toHaveLength(2)
    } finally {
      one.release()
      two.release()
    }
  }
)

async function withCompletionBridge(run: () => Promise<void>) {
  const { initTaskScheduler, getTaskScheduler, stopTaskScheduler } =
    await import("@/lib/scheduler/task-scheduler")
  const bridge = jest.requireActual(
    "@/lib/scheduler/event-integration"
  ) as typeof import("@/lib/scheduler/event-integration")
  const relay = jest.mocked(emitSchedulerEvent)
  const clock = controlledTiming()
  scheduler.stop()
  await initTaskScheduler(clock.driver)
  scheduler = getTaskScheduler()
  const previous = relay.getMockImplementation()!
  relay.mockImplementation(bridge.emitSchedulerEvent)
  try {
    await run()
  } finally {
    relay.mockImplementation(previous)
    stopTaskScheduler()
  }
}

it("T017 an unmet event cannot preempt or announce over a live manual run", async () => {
  const parent = await scheduler.createTask(liveDraft({ id: "missing-success" }))
  const task = await scheduler.createTask(
    liveDraft({
      id: "conditional",
      trigger: { type: "event", eventType: "evt", dependsOn: [parent.id] },
      config: { ...draft().config, overlapPolicy: "cancel-previous" },
      notification: { ...draft().notification, onStart: true },
    })
  )
  const ready = latch()
  const hold = latch()
  const calls: string[] = []
  let manualSignal: AbortSignal | undefined
  registerTaskExecutor("test", async (_, run, signal) => {
    calls.push(run.id)
    manualSignal = signal
    ready.release()
    await hold.promise
    return { success: true }
  })
  const manual = scheduler.runTaskNow(task.id)
  try {
    await ready.promise
    await scheduler.fireEventTasks("evt")
    await until(
      async () =>
        !!manualSignal?.aborted ||
        (await schedulerDb.getTaskExecutions(task.id)).some(
          (e) => e.terminalReason === "dependencies-unmet"
        ),
      "automatic attempt was considered"
    )
    expect(manualSignal?.aborted).toBe(false)
    expect(
      jest.mocked(notifyTaskEvent).mock.calls.filter(([, , event]) => event === "start")
    ).toHaveLength(1)
  } finally {
    hold.release()
  }
  const result = await manual
  expect(result?.status).toBe("completed")
  expect(calls).toEqual([result?.id])
  expect(
    (await schedulerDb.getTaskExecutions(task.id)).filter(
      (e) => e.terminalReason === "dependencies-unmet"
    )
  ).toHaveLength(1)
})

it.each(["success", "failure"])(
  "T017 a blocked explicit %s forward explains why it did not start",
  async (outcome) => {
    const parent = await scheduler.createTask(liveDraft({ id: "prerequisite" }))
    const child = await scheduler.createTask(
      liveDraft({
        id: "conditional",
        trigger: { type: "event", eventType: "other", dependsOn: [parent.id] },
      })
    )
    const root = await scheduler.createTask(
      liveDraft({
        id: "forwarder",
        ...(outcome === "success"
          ? { onSuccessTaskIds: [child.id] }
          : { onFailureTaskIds: [child.id] }),
      })
    )
    const calls: string[] = []
    registerTaskExecutor("test", async (task) => {
      calls.push(task.id)
      return { success: task.id !== root.id || outcome === "success" }
    })
    await scheduler.runTaskNow(root.id)
    await settle(65)
    expect(calls).toEqual([root.id])
    expect(await schedulerDb.getTaskExecutions(child.id)).toMatchObject([
      { triggerSource: "dependency", terminalReason: "dependencies-unmet", status: "skipped" },
    ])
    await scheduler.runTaskNow(parent.id)
    await until(
      async () => (await schedulerDb.getTask(child.id))?.successCount === 1,
      "forwarded task ran"
    )
    expect(calls).toEqual([root.id, parent.id, child.id])
  }
)

it("T015 T017 a late dependency rejection cannot consume the next eligible start of the same root", async () => {
  await withCompletionBridge(async () => {
    const parent = await scheduler.createTask(liveDraft({ id: "parent" }))
    registerTaskExecutor("test", async () => ({ success: true }))
    await scheduler.runTaskNow(parent.id)
    await settle(40)
    const intermediate = await scheduler.createTask(
      liveDraft({
        id: "forward",
        onSuccessTaskIds: [parent.id],
      })
    )
    const root = await scheduler.createTask(
      liveDraft({
        id: "source",
        onSuccessTaskIds: [intermediate.id],
      })
    )
    const task = await scheduler.createTask(
      liveDraft({
        id: "joined",
        trigger: {
          type: "event",
          eventType: "task:completed",
          eventSource: root.id,
          dependsOn: [parent.id],
        },
        notification: { ...draft().notification, onStart: true },
      })
    )
    const forward = latch(),
      releaseParent = latch(),
      dispatch = latch(),
      entered = latch()
    const calls: string[] = []
    registerTaskExecutor("test", async (row) => {
      calls.push(row.id)
      if (row.id === intermediate.id) await forward.promise
      if (row.id === parent.id) await releaseParent.promise
      return { success: true }
    })
    jest.mocked(notifyTaskEvent).mockImplementationOnce(async () => {
      entered.release()
      await dispatch.promise
    })
    try {
      await scheduler.runTaskNow(root.id)
      await entered.promise
      forward.release()
      await until(() => calls.includes(parent.id), "parent superseded its prior success")
      dispatch.release()
      await until(
        async () =>
          (await schedulerDb.getTaskExecutions(task.id)).some(
            (e) => e.terminalReason === "dependencies-unmet"
          ),
        "late dependency check"
      )
      expect(calls).not.toContain(task.id)
    } finally {
      forward.release()
      dispatch.release()
      releaseParent.release()
    }
    await until(
      async () => (await schedulerDb.getTask(parent.id))?.successCount === 2,
      "second success"
    )
    await until(
      async () => (await schedulerDb.getTask(task.id))?.successCount === 1,
      "late valid delivery"
    )
    expect(calls).toEqual([root.id, intermediate.id, parent.id, task.id])
    const history = await schedulerDb.getTaskExecutions(task.id)
    expect(history.map((e) => e.status).sort()).toEqual(["completed", "skipped"])
    expect(new Set(history.map((e) => e.id)).size).toBe(2)
  })
})

it("T015 T017 a blocked event leaves the same root eligible when its final dependency succeeds", async () => {
  await withCompletionBridge(async () => {
    const root = await scheduler.createTask(
      liveDraft({
        id: "start",
        trigger: { type: "event", eventType: "start" },
        onSuccessTaskIds: ["early", "late"],
      })
    )
    for (const id of ["early", "late"]) {
      await scheduler.createTask(liveDraft({ id, trigger: { type: "event", eventType: id } }))
    }
    const child = await scheduler.createTask(
      liveDraft({
        id: "join",
        trigger: {
          type: "event",
          eventType: "task:completed",
          eventSource: "early",
          dependsOn: ["early", "late"],
        },
      })
    )
    const late = latch()
    const calls: string[] = []
    registerTaskExecutor("test", async (task) => {
      if (task.id === "late") await late.promise
      calls.push(task.id)
      return { success: true }
    })
    try {
      await scheduler.runTaskNow(root.id)
      await until(
        async () =>
          (await schedulerDb.getTaskExecutions(child.id)).some(
            (run) => run.terminalReason === "dependencies-unmet"
          ),
        "the premature event is recorded"
      )
      expect(calls).not.toContain(child.id)
    } finally {
      late.release()
    }
    await until(
      async () => (await schedulerDb.getTask(child.id))?.successCount === 1,
      "the join is admitted after both parents"
    )
    expect(calls).toEqual(["start", "early", "late", "join"])
    const [source] = await schedulerDb.getTaskExecutions(root.id)
    const delivered = await schedulerDb.getTaskExecutions(child.id)
    expect(delivered).toHaveLength(2)
    await restartScheduler()
    await scheduler.triggerEventTask("task:completed", "early", { rootExecutionId: source.id }, [
      root.id,
      "early",
    ])
    await settle(40)
    expect(await schedulerDb.getTaskExecutions(child.id)).toEqual(delivered)
  })
})

it.each(["fan-out", "direct and event"])(
  "T015 delivers each root once per subscriber across %s",
  async (route) => {
    await withCompletionBridge(async () => {
      const config = { ...draft().config, overlapPolicy: "allow" as const }
      const source = await scheduler.createTask(
        liveDraft({
          id: "root",
          trigger: { type: "event", eventType: "custom" },
          ...(route === "direct and event" && { onSuccessTaskIds: ["first"] }),
          config,
        })
      )
      const ids = ["first", "second"]
      for (const id of ids) {
        await scheduler.createTask(
          liveDraft({ id, trigger: { type: "event", eventType: "task:completed" }, config })
        )
      }
      const calls: string[] = []
      registerTaskExecutor("test", async (task) => {
        calls.push(task.id)
        return { success: true }
      })
      for (const n of [1, 2]) {
        const run = await scheduler.runTaskNow(source.id)
        expect(run?.status).toBe("completed")
        await until(async () => {
          const tasks = await Promise.all(ids.map((id) => schedulerDb.getTask(id)))
          return tasks.every((task) => (task?.successCount ?? 0) >= n)
        }, "both listeners completed")
        await settle(100)
        expect(calls.slice().sort()).toEqual(
          Array(n)
            .fill([source.id, ...ids])
            .flat()
            .sort()
        )
        for (const id of ids) {
          expect(await schedulerDb.getTaskExecutions(id)).toHaveLength(n)
        }
      }
    })
  }
)

it.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
])(
  "T015 T016 T023 actual completion bridge retries after restart=%p output=%p",
  async (restart, output) => {
    const { initTaskScheduler, getTaskScheduler, stopTaskScheduler } =
      await import("@/lib/scheduler/task-scheduler")
    const bridge = jest.requireActual(
      "@/lib/scheduler/event-integration"
    ) as typeof import("@/lib/scheduler/event-integration")
    const relay = jest.mocked(emitSchedulerEvent)
    let clock = controlledTiming()
    scheduler.stop()
    await initTaskScheduler(clock.driver)
    scheduler = getTaskScheduler()
    const previous = relay.getMockImplementation()!
    relay.mockImplementation(bridge.emitSchedulerEvent)
    const a = await scheduler.createTask(
      liveDraft({
        id: "custom",
        trigger: { type: "event", eventType: "custom" },
        config: { ...draft().config, maxRuns: 3, overlapPolicy: "allow" },
      })
    )
    const b = await scheduler.createTask(
      liveDraft({
        id: "subscriber",
        trigger: { type: "event", eventType: "task:completed", eventSource: a.id },
        onSuccessTaskIds: [a.id],
        config: {
          ...draft().config,
          maxRuns: 3,
          maxRetries: 1,
          retryDelay: 60_000,
          maxRetryDelay: 60_000,
        },
      })
    )
    const calls: string[] = [],
      roots: string[] = []
    registerTaskExecutor("test", async (t, run) => {
      calls.push(t.id + "/" + run.retryAttempt)
      if (t.id === b.id)
        roots.push((t.payload?.event as { data: { rootExecutionId: string } }).data.rootExecutionId)
      return {
        success: t.id !== b.id || run.retryAttempt > 0,
        ...(output ? { output: { text: "ok" } } : {}),
      }
    })
    try {
      const root = await scheduler.runTaskNow(a.id)
      await until(
        async () =>
          (await schedulerDb.getTaskExecutions(b.id)).some((row) => row.status === "failed"),
        "failed listener"
      )
      expect(
        (await schedulerDb.getTaskExecutions(b.id)).find((row) => row.status === "failed")
          ?.terminalReason
      ).toBe("retry-scheduled")
      await until(() => scheduler.getActiveWorkCount() === 0, "first listener attempt has released")
      const retry = (await schedulerDb.listTasksWithPendingStarts(b.id))[0].pending.find(
        (s) => s.kind === "retry"
      )!
      if (restart) {
        stopTaskScheduler()
        clock = controlledTiming()
        await initTaskScheduler(clock.driver)
        scheduler = getTaskScheduler()
      }
      if (retry.kind !== "retry") throw new Error("expected a pending event retry")
      clock.fire("retry:" + b.id, retry.availableAt.getTime())
      await until(
        async () => (await schedulerDb.getExecution(retry.executionId))?.status === "completed",
        "dependent retry completed"
      )
      await settle(90)
      expect(calls).toEqual(["custom/0", "subscriber/0", "subscriber/1"])
      expect(roots).toEqual([root!.id, root!.id])
    } finally {
      relay.mockImplementation(previous)
      stopTaskScheduler()
    }
  }
)

it.each(["preflight", "persist"])(
  "T001 a one-shot expiring during %s cannot erase existing data",
  async (stage) => {
    const now = Date.now(),
      slot = now + 10_000
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now })
    registerTaskExecutor("test", async () => ({ success: true }))
    const original = await scheduler.createTask(liveDraft({ id: "old-schedule" }))
    const history = await scheduler.runTaskNow(original.id)
    const { buildDefaultProject } = await import("@/lib/db/project-defaults")
    await getDb().projects.put({
      ...buildDefaultProject(),
      id: "temporary-project",
      name: "Integration",
    })
    const task = liveDraft({
      id: "new-schedule",
      projectId: "temporary-project",
      trigger: { type: "once", runAt: new Date(slot) },
      nextRunAt: new Date(slot),
    })
    const { projects, scheduledTasks } = getDb()
    const crossDeadline = () => jest.setSystemTime(slot + 300)
    const expireDuringRead = <T>(row: T) => {
      crossDeadline()
      return row
    }
    const expireDuringInsert = () => {
      crossDeadline()
    }
    if (stage === "preflight") projects.hook("reading", expireDuringRead)
    else scheduledTasks.hook("creating", expireDuringInsert)
    const result = await scheduler
      .importTasks({ version: 1, tasks: [task] }, "replace")
      .finally(() => {
        projects.hook("reading").unsubscribe(expireDuringRead)
        scheduledTasks.hook("creating").unsubscribe(expireDuringInsert)
      })
    const before = await schedulerDb.getTask(original.id)
    const after = await schedulerDb.getTask(task.id)
    const prior = await schedulerDb.getExecution(history!.id)
    expect(Date.now()).toBeGreaterThan(slot)
    expect(result.imported).toBe(0)
    expect(result.errors).not.toHaveLength(0)
    expect(before?.status).toBe("active")
    expect(prior?.status).toBe("completed")
    expect(after).toBeNull()
    expect(scheduler.getStatus().scheduledCount).toBe(1)
  }
)

it.each([
  { definitionRevision: "replacement" },
  { createdAt: new Date("2026-10-22T11:59:00Z") },
  { updatedAt: new Date("2026-10-22T12:01:00Z") },
])("T033/T130 refuses an action on a stale list item after %j", async (change) => {
  const original = draft({ status: "expired", definitionRevision: "first", nextRunAt: undefined })
  const displayed = toUnified(original)
  const replacement = { ...original, ...change }
  await schedulerDb.createTask(replacement)
  const executor = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", executor)
  await expect(scheduler.runTaskNow(displayed.sourceId, displayed.actionTarget)).resolves.toBeNull()
  await expect(scheduler.deleteTask(displayed.sourceId, displayed.actionTarget)).resolves.toBe(
    false
  )
  expect(executor).not.toHaveBeenCalled()
  expect(await schedulerDb.getTaskExecutions(original.id)).toHaveLength(0)
  expect(await schedulerDb.getTask(original.id)).toMatchObject({ status: "expired", ...change })
})

it.each(["local", "paired"])(
  "T033/T130 carries the displayed row through %s approval into the real scheduler",
  async (host) => {
    const { localDataSource } = await import("./scheduler-data-source")
    const { dispatchScheduledTaskRpc } = await import("./scheduled-task-rpc")
    const { initTaskScheduler, getTaskScheduler, stopTaskScheduler } =
      await import("./task-scheduler")
    scheduler.stop()
    await initTaskScheduler(timing())
    scheduler = getTaskScheduler()
    try {
      const original = draft({
        status: "expired",
        definitionRevision: "before",
        nextRunAt: undefined,
      })
      const replacement = { ...original, definitionRevision: "after" }
      await schedulerDb.createTask(replacement)
      const executor = jest.fn(async () => ({ success: true }))
      registerTaskExecutor("test", executor)
      for (const row of [original, replacement]) {
        const target = toUnified(row).actionTarget
        const dispatch =
          host === "local"
            ? localDataSource.runTaskNow(row.id, { target })
            : dispatchScheduledTaskRpc("scheduled_task_run_now", {
                target: { ...target, taskId: row.id },
              })
        if (row === original) {
          await expect(dispatch).resolves.toBeNull()
          expect(executor).not.toHaveBeenCalled()
          const removed =
            host === "local"
              ? localDataSource.deleteTask(row.id, "test", undefined, target)
              : dispatchScheduledTaskRpc("scheduled_task_delete", {
                  target: { ...target, taskId: row.id },
                })
          await expect(removed).resolves.toBe(false)
        } else {
          await expect(dispatch).resolves.toMatchObject({ status: "completed", taskId: row.id })
          expect(executor).toHaveBeenCalledTimes(1)
          expect(await schedulerDb.getTask(row.id)).toMatchObject({
            status: "expired",
            definitionRevision: "after",
          })
        }
      }
    } finally {
      stopTaskScheduler()
    }
  }
)

it.each(["leader", "follower"])(
  "T010 T035 %s refuses a resume when the timer cannot arm",
  async (writer) => {
    await withSchedulingPair(async (follower, arm) => {
      const task = await scheduler.createTask(
        liveDraft({ status: "paused", trigger: { type: "interval", intervalMs: 60000 } })
      )
      const onResumed = jest.fn()
      const attempt = writer === "leader" ? scheduler : follower
      const phases: string[] = []
      arm.mockImplementationOnce(async () => {
        phases.push((await schedulerDb.getTask(task.id))!.status)
        throw new Error("clock rejected")
      })
      await expect(
        attempt.resumeTask(task.id, { ...taskPrecondition(task), onResumed })
      ).rejects.toThrow(/clock rejected/)
      expect(phases).toEqual(["paused"])
      expect(onResumed).not.toHaveBeenCalled()
      expect(await schedulerDb.getTask(task.id)).toMatchObject({
        status: "paused",
        definitionRevision: task.definitionRevision,
      })
      expect(scheduler.getStatus().scheduledCount).toBe(0)
    })
    await restartScheduler()
    expect(scheduler.getStatus().scheduledCount).toBe(0)
  }
)

it.each(["arm", "commit", "concurrent completion"])(
  "T010 a clock handoff during %s leaves a retryable pause if the alarm is lost",
  async (phase) => {
    await withSchedulingPair(async (peer, arm, _clock, handoff) => {
      const created = await scheduler.createTask(liveDraft({ status: "paused" }))
      const failure = {
        consecutiveFailures: 3,
        lastTerminalReason: "auto-paused" as const,
        lastTerminalAt: new Date(Date.now() - 5000),
      }
      const task = (await schedulerDb.mutateTask(created.id, () => failure))!
      const completed = {
        consecutiveFailures: 0,
        lastTerminalReason: "completed",
        lastTerminalAt: new Date(),
      }
      const concurrent = phase === "concurrent completion"
      if (phase === "arm") {
        arm.mockImplementationOnce(async () => {
          await handoff()
        })
      } else {
        const base = SchedulerDatabase.prototype.mutateTask
        jest
          .spyOn(SchedulerDatabase.prototype, "mutateTask")
          .mockImplementationOnce(async function (this: SchedulerDatabase, ...args) {
            expect(arm.mock.calls.filter(([id]) => id === task.id)).toHaveLength(1)
            await handoff(async () => {
              throw new Error("refused after transfer")
            })
            const activated = await base.apply(this, args)
            if (concurrent) await schedulerDb.mutateTask(created.id, () => completed)
            return activated
          })
      }
      const onResumed = jest.fn()
      await expect(
        scheduler.resumeTask(task.id, { ...taskPrecondition(task), onResumed })
      ).rejects.toThrow(phase === "arm" ? /not registered/ : /refused after transfer/)
      expect(onResumed).not.toHaveBeenCalled()
      expect(await schedulerDb.getTask(task.id)).toMatchObject({
        status: "paused",
        ...(concurrent ? completed : failure),
      })
      expect(await scheduler.resumeTask(task.id)).toBe(true)
      const resumed = await schedulerDb.getTask(task.id)
      expect(resumed?.consecutiveFailures).toBe(0)
      if (concurrent) {
        expect(resumed).toMatchObject(completed)
      } else {
        expect(resumed?.lastTerminalReason).toBeUndefined()
        expect(resumed?.lastTerminalAt).toBeUndefined()
      }
      expect(peer.getStatus().scheduledCount).toBe(1)
    })
  }
)

it.each([
  { seconds: 60, stop: false },
  { seconds: 180, stop: false },
  { seconds: 180, stop: true },
])(
  "retries a plugin resume after a failed clock transfer with a $seconds second manifest (stop=$stop)",
  async ({ seconds, stop }) => {
    const { registerScheduledTasksForPlugin, unregisterScheduledTasksForPlugin } =
      await import("@/lib/plugin/bridge/scheduled-task-bridge")
    const manifest = (interval: number): Parameters<typeof registerScheduledTasksForPlugin>[0] => ({
      id: "handoff-scheduler",
      name: "Handoff",
      description: "Scheduler handoff",
      version: "1.0.0",
      type: "frontend",
      permissions: [],
      capabilities: ["scheduler"],
      scheduledTasks: [
        { name: "Heartbeat", handler: "beat", trigger: { type: "interval", seconds: interval } },
      ],
    })
    await withSchedulingPair(async (peer, arm, _clock, handoff) => {
      const initial = manifest(60)
      let owner = scheduler
      const register = () =>
        registerScheduledTasksForPlugin(manifest(seconds), { scheduler: owner })
      try {
        expect((await registerScheduledTasksForPlugin(initial, { scheduler })).errors).toEqual([])
        const [task] = await scheduler.getAllTasks("plugin")
        expect(
          await scheduler.pauseTask(task.id, { ...taskPrecondition(task), suspendForPlugin: true })
        ).toBe(true)
        arm.mockImplementationOnce(async () => {
          const base = SchedulerDatabase.prototype.mutateTask
          jest
            .spyOn(SchedulerDatabase.prototype, "mutateTask")
            .mockImplementationOnce(async function (this: SchedulerDatabase, ...args) {
              await handoff(async () => {
                if (stop) scheduler.stop()
                throw new Error("refused after transfer")
              })
              return base.apply(this, args)
            })
        })
        expect((await register()).errors.map((error) => error.message)).toEqual([
          expect.stringContaining(stop ? "stopped" : "refused after transfer"),
        ])
        const [paused] = await scheduler.getAllTasks("plugin", { includePluginSuspension: true })
        expect(paused).toMatchObject({
          id: task.id,
          status: "paused",
          pluginSuspension: paused.definitionRevision,
          trigger: { intervalMs: 60000 },
        })
        expect(peer.getStatus().scheduledCount).toBe(0)
        if (stop) owner = peer
        expect((await register()).errors).toEqual([])
        expect(await owner.getTask(task.id)).toMatchObject({
          status: "active",
          trigger: { intervalMs: seconds * 1000 },
        })
        expect(peer.getStatus().scheduledCount).toBe(1)
        expect(await owner.pauseTask(task.id)).toBe(true)
        expect((await register()).errors).toEqual([])
        expect((await owner.getTask(task.id))?.status).toBe("paused")
        expect(peer.getStatus().scheduledCount).toBe(0)
      } finally {
        await unregisterScheduledTasksForPlugin(initial.id, { scheduler: owner })
      }
    })
  }
)

it("T010 does not resume a row edited during registration and drops the stale alarm", async () => {
  const clock = controlledTiming()
  await restartScheduler(clock.driver)
  const task = await scheduler.createTask(liveDraft({ status: "paused" }))
  jest.spyOn(clock.driver, "arm").mockImplementationOnce(async () => {
    await schedulerDb.mutateTask(task.id, () => ({ name: "User edit" }))
  })
  await expect(scheduler.resumeTask(task.id)).resolves.toBe(false)
  expect(await schedulerDb.getTask(task.id)).toMatchObject({ name: "User edit", status: "paused" })
  expect(scheduler.getStatus().scheduledCount).toBe(0)
})

it("T010 records an explicit resume on a suspended scheduler without starting it", async () => {
  const clock = controlledTiming()
  const arm = jest.spyOn(clock.driver, "arm")
  await restartScheduler(clock.driver)
  const task = await scheduler.createTask(liveDraft({ status: "paused" }))
  scheduler.stop()
  arm.mockClear()
  await expect(scheduler.resumeTask(task.id)).resolves.toBe(true)
  expect(arm).not.toHaveBeenCalled()
  expect(scheduler.getStatus().initialized).toBe(false)
  await scheduler.initialize()
  expect(arm.mock.calls.filter(([id]) => id === task.id)).toHaveLength(1)
})

it.each(["resume", "import"])(
  "T010 T035 %s does not overwrite a clock edited after activation commits",
  async (kind) => {
    const clock = controlledTiming()
    const arm = jest.spyOn(clock.driver, "arm")
    await restartScheduler(clock.driver)
    const now = Date.now()
    const original = new Date(now + 120_000)
    const edited = new Date(now + 20_000)
    const draft = liveDraft({ trigger: { type: "once", runAt: original }, nextRunAt: original })
    const task =
      kind === "resume" ? await scheduler.createTask({ ...draft, status: "paused" }) : draft
    const base = SchedulerDatabase.prototype.mutateTask
    jest.spyOn(SchedulerDatabase.prototype, "mutateTask").mockImplementationOnce(async function (
      this: SchedulerDatabase,
      ...args
    ) {
      const active = await base.apply(this, args)
      expect(active?.status).toBe("active")
      const result = await scheduler.updateTask(
        task.id,
        { trigger: { type: "once", runAt: edited } },
        { source: "user" }
      )
      expect(result?.nextRunAt).toEqual(edited)
      return active
    })
    const onResumed = jest.fn()
    const result =
      kind === "resume"
        ? await scheduler.resumeTask(task.id, { ...taskPrecondition(task), onResumed })
        : await scheduler.importTasks({ version: 1, tasks: [task] }, "replace")
    expect(await schedulerDb.getTask(task.id)).toMatchObject({
      status: "active",
      nextRunAt: edited,
    })
    expect(arm.mock.calls.filter(([id]) => id === task.id).at(-1)?.[1]).toBe(edited.getTime())
    expect(onResumed).not.toHaveBeenCalled()
    if (kind === "resume") expect(result).toBe(false)
    else expect(result).toMatchObject({ imported: 1, errors: [expect.stringMatching(/changed/)] })
  }
)

it("T010 a failed clock transfer during stop leaves a paused row on restart", async () => {
  let id = ""
  await withSchedulingPair(async (_peer, _arm, _clock, handoff) => {
    const task = await scheduler.createTask(liveDraft({ status: "paused" }))
    id = task.id
    const base = SchedulerDatabase.prototype.mutateTask
    jest.spyOn(SchedulerDatabase.prototype, "mutateTask").mockImplementationOnce(async function (
      this: SchedulerDatabase,
      ...args
    ) {
      await handoff(async () => {
        scheduler.stop()
        throw new Error("new clock unavailable")
      })
      return base.apply(this, args)
    })
    const onResumed = jest.fn()
    await expect(
      scheduler.resumeTask(id, { ...taskPrecondition(task), onResumed })
    ).rejects.toThrow(/stopped/)
    expect(onResumed).not.toHaveBeenCalled()
  })
  await restartScheduler()
  expect(await schedulerDb.getTask(id)).toMatchObject({ status: "paused" })
  expect(scheduler.getStatus().scheduledCount).toBe(0)
  expect(await scheduler.resumeTask(id)).toBe(true)
})

it.each(["request", "reply"].flatMap((phase) => ["resume", "import"].map((op) => ({ phase, op }))))(
  "T010 T035 a pause before the final $op $phase cannot produce a successful activation",
  async ({ phase, op }) => {
    await withSchedulingPair(async (peer) => {
      const task =
        op === "resume" ? await scheduler.createTask(liveDraft({ status: "paused" })) : liveDraft()
      const blocked = latch()
      const post = globalThis.BroadcastChannel.prototype.postMessage
      let deliver!: () => void
      let id: string | undefined
      jest.spyOn(globalThis.BroadcastChannel.prototype, "postMessage").mockImplementation(function (
        this: BroadcastChannel,
        message: { type: string; requestId?: string; activation?: { prepared: boolean } }
      ) {
        const final = message.type === "alarm-change" && message.activation?.prepared === false
        if (final) id = message.requestId
        if (
          (phase === "request" && final) ||
          (phase === "reply" &&
            id &&
            id === message.requestId &&
            message.type === "alarm-confirmation")
        ) {
          deliver = () => post.call(this, message)
          blocked.release()
          return
        }
        post.call(this, message)
      })
      const onResumed = jest.fn()
      const pending =
        op === "resume"
          ? peer.resumeTask(task.id, { ...taskPrecondition(task), onResumed })
          : peer.importTasks({ version: 1, tasks: [task] }, "replace")
      await blocked.promise
      expect(await scheduler.pauseTask(task.id)).toBe(true)
      deliver()
      const result = await pending
      expect(await schedulerDb.getTask(task.id)).toMatchObject({ status: "paused" })
      expect(scheduler.getStatus().scheduledCount).toBe(0)
      expect(onResumed).not.toHaveBeenCalled()
      if (op === "resume") expect(result).toBe(false)
      else expect(result).toMatchObject({ imported: 1, errors: [expect.stringMatching(/changed/)] })
    })
  }
)

it.each(
  ["resume", "import"].flatMap((op) => [
    { op, change: "rename", edits: {} },
    { op, change: "notification", edits: { notification: { onComplete: true } } },
    { op, change: "payload", edits: { payload: { changed: true } } },
  ])
)(
  "T010 T035 an edit ($change) during a failed $op survives without activating on restart",
  async ({ op, edits }) => {
    let id = ""
    await withSchedulingPair(async (peer, _arm, _clock, handoff) => {
      const task =
        op === "resume" ? await scheduler.createTask(liveDraft({ status: "paused" })) : liveDraft()
      id = task.id
      const mutate = SchedulerDatabase.prototype.mutateTask
      jest.spyOn(SchedulerDatabase.prototype, "mutateTask").mockImplementationOnce(async function (
        this: SchedulerDatabase,
        ...args
      ) {
        await handoff(async () => {
          const edited = await peer.updateTask(
            id,
            { name: "new-name", ...edits },
            { source: "user" }
          )
          expect(edited?.name).toBe("new-name")
          throw new Error("new clock unavailable after rename")
        })
        return mutate.apply(this, args)
      })
      if (op === "resume")
        await expect(scheduler.resumeTask(id)).rejects.toThrow(/unavailable after rename/)
      else
        expect(await scheduler.importTasks({ version: 1, tasks: [task] }, "replace")).toMatchObject(
          { errors: [expect.stringMatching(/unavailable after rename/)] }
        )
      expect(peer.getStatus().scheduledCount).toBe(0)
    })
    await restartScheduler()
    expect(await schedulerDb.getTask(id)).toMatchObject({
      name: "new-name",
      status: "paused",
      ...edits,
    })
    expect(scheduler.getStatus().scheduledCount).toBe(0)
  }
)

it.each(["none", "name", "payload", "override"])(
  "T033 paired deletion after draining its own execution respects a concurrent edit (%s)",
  async (change) => {
    const { dispatchScheduledTaskRpc } = await import("./scheduled-task-rpc")
    const { initTaskScheduler, getTaskScheduler, stopTaskScheduler } =
      await import("./task-scheduler")
    scheduler.stop()
    await initTaskScheduler(timing())
    scheduler = getTaskScheduler()
    const started = latch()
    const aborted = latch()
    const release = latch()
    registerTaskExecutor("test", async (_task, _execution, signal) => {
      started.release()
      await new Promise<void>((resolve) =>
        signal.addEventListener(
          "abort",
          () => {
            aborted.release()
            resolve()
          },
          { once: true }
        )
      )
      await release.promise
      return { success: false, error: "cancelled" }
    })
    try {
      const task = await scheduler.createTask(liveDraft())
      const running = scheduler.runTaskNow(task.id)
      await started.promise
      const row = (await schedulerDb.getTask(task.id))!
      const target = { taskId: task.id, ...toUnified(row).actionTarget }
      const result = dispatchScheduledTaskRpc("scheduled_task_delete", { target })
      await aborted.promise
      if (change === "name")
        await scheduler.updateTask(task.id, { name: "edited" }, { source: "user" })
      if (change === "payload")
        await scheduler.updateTask(task.id, { payload: { data: "updated" } })
      if (change === "override")
        await scheduler.rescheduleNextOccurrence(task.id, new Date(Date.now() + 5_000))
      release.release()
      expect((await running)?.status).toBe("cancelled")
      const removed = await result
      const saved = await schedulerDb.getTask(task.id)
      expect(removed).toBe(change === "none")
      if (change === "none") expect(saved).toBeNull()
      if (change === "name") expect(saved?.name).toBe("edited")
      if (change === "payload") expect(saved?.payload?.data).toBe("updated")
      if (change === "override") expect(saved?.trigger.nextRunOverride).toBeDefined()
    } finally {
      release.release()
      stopTaskScheduler()
    }
  }
)

it("T011 T130 receipt replay survives the manual run statistics update but cannot start another run", async () => {
  const task = await scheduler.createTask(liveDraft())
  const executor = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", executor)
  const request = { requestId: "lost-reply", ...toUnified(task).actionTarget }
  const first = await scheduler.runTaskNow(task.id, request)
  expect(first).toMatchObject({ id: "manual-lost-reply", taskId: task.id, status: "completed" })
  const stored = await schedulerDb.getTask(task.id)
  expect(stored!.updatedAt.getTime()).toBeGreaterThan(task.updatedAt.getTime())
  expect(await scheduler.runTaskNow(task.id, request)).toMatchObject({
    id: first!.id,
    status: "completed",
  })
  expect(
    await scheduler.runTaskNow(task.id, { ...request, requestId: "never-admitted" })
  ).toBeNull()
  await scheduler.updateTask(task.id, { payload: { userEdit: true } }, { source: "user" })
  expect(await scheduler.runTaskNow(task.id, request)).toBeNull()
  expect(executor).toHaveBeenCalledTimes(1)
})

it.each(["delete", "confirmed delete", "leader", "follower"])(
  "T010 T033 delayed %s cleanup cannot stop an alarm or execution created after removal",
  async (kind) => {
    await withSchedulingPair(async (peer) => {
      const id = "reused-schedule"
      const first = await scheduler.createTask({
        id,
        name: "Old",
        type: "test",
        trigger: { type: "interval", intervalMs: 60_000 },
      })
      const blocked = latch()
      const deliver = latch()
      const exit = latch()
      let signal: AbortSignal | undefined
      registerTaskExecutor("test", async (_task, _run, abort) => {
        signal = abort
        await exit.promise
        return { success: true }
      })
      const hold = async <T>(result: T) => {
        blocked.release()
        await deliver.promise
        return result
      }
      if (kind === "follower") {
        const post = globalThis.BroadcastChannel.prototype.postMessage
        jest
          .spyOn(globalThis.BroadcastChannel.prototype, "postMessage")
          .mockImplementation(function (
            this: BroadcastChannel,
            message: { type: string; replacedIds?: string[] }
          ) {
            if (message.type === "alarm-change" && message.replacedIds?.includes(id)) {
              void hold(message).then((ready) => post.call(this, ready))
            } else post.call(this, message)
          })
      } else if (kind === "leader") {
        const commit = SchedulerDatabase.prototype.commitTaskImport
        jest
          .spyOn(SchedulerDatabase.prototype, "commitTaskImport")
          .mockImplementationOnce(async function (this: SchedulerDatabase, ...args) {
            return hold(await commit.apply(this, args))
          })
      } else {
        const remove = SchedulerDatabase.prototype.deleteTask
        jest
          .spyOn(SchedulerDatabase.prototype, "deleteTask")
          .mockImplementationOnce(async function (this: SchedulerDatabase, ...args) {
            return hold(await remove.apply(this, args))
          })
      }
      const cleanup = kind.includes("delete")
        ? scheduler.deleteTask(first.id, { confirmStop: kind === "confirmed delete" })
        : (kind === "follower" ? peer : scheduler).importTasks(
            { version: 1, tasks: [liveDraft({ id: "other", status: "paused" })] },
            "replace"
          )
      try {
        await blocked.promise
        const fresh = await scheduler.createTask({
          id,
          name: "Fresh",
          type: "test",
          trigger: { type: "interval", intervalMs: 120_000 },
        })
        const running = scheduler.runTaskNow(id)
        await until(() => signal !== undefined, "the replacement started")
        deliver.release()
        const response = await cleanup
        if (kind.includes("delete")) expect(response).toBe(true)
        else expect(response).toMatchObject({ imported: 1, errors: [] })
        expect(await schedulerDb.getTask(id)).toMatchObject({
          definitionRevision: fresh.definitionRevision,
          status: "active",
        })
        exit.release()
        expect((await running)?.status).toBe("completed")
        expect(signal?.aborted).toBe(false)
        expect(scheduler.getStatus().scheduledCount).toBe(1)
      } finally {
        deliver.release()
        exit.release()
        await cleanup
      }
    })
  }
)

it("T033 confirmed delete requires peer runs to stop even without a count snapshot", async () => {
  await withSchedulingPair(async (peer) => {
    const task = await scheduler.createTask(liveDraft())
    const started = latch()
    const finish = latch()
    registerTaskExecutor("test", async () => {
      started.release()
      await finish.promise
      return { success: true }
    })
    const run = peer.runTaskNow(task.id)
    try {
      await started.promise
      await expect(scheduler.deleteTask(task.id, { confirmStop: true })).rejects.toThrow(
        /scheduled_task_still_running/
      )
      expect(await schedulerDb.getTask(task.id)).toMatchObject({
        definitionRevision: task.definitionRevision,
      })
    } finally {
      finish.release()
      await run
    }
    expect(await scheduler.deleteTask(task.id, { confirmStop: true })).toBe(true)
  })
})

it("T011 T130 automatic expiry keeps only the previous definition eligible for receipt replay", async () => {
  const task = await scheduler.createTask(
    liveDraft({ config: { ...liveDraft().config, maxRuns: 1 } })
  )
  const request = { requestId: "manual-final-slot", ...toUnified(task).actionTarget }
  const executor = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", executor)
  const first = await scheduler.runTaskNow(task.id, request)
  const stored = await schedulerDb.getTask(task.id)
  expect(stored).toMatchObject({ status: "expired", runCount: 1 })
  expect(stored?.definitionRevision).not.toBe(task.definitionRevision)
  expect(stored).not.toHaveProperty("expiredFromRevision")
  expect(await scheduler.runTaskNow(task.id, request)).toMatchObject({
    id: first!.id,
    status: "completed",
  })
  expect(
    await scheduler.runTaskNow(task.id, { ...request, expectedDefinitionRevision: "unrelated" })
  ).toBeNull()
  expect(await scheduler.runTaskNow(task.id, { ...request, requestId: "unseen" })).toBeNull()
  await getDb().scheduledTaskRuns.delete(first!.id)
  expect(await scheduler.runTaskNow(task.id, request)).toMatchObject({
    id: first!.id,
    status: "completed",
  })
  await scheduler.updateTask(task.id, { payload: { changed: true } }, { source: "user" })
  expect(await scheduler.runTaskNow(task.id, request)).toBeNull()
  expect(executor).toHaveBeenCalledTimes(1)
})

it.each(["edit", "recreate", "delete", "replace"])(
  "T010 T033 a stale read during %s cannot drain a later task definition",
  async (kind) => {
    const first = await scheduler.createTask(liveDraft())
    const initial = kind === "edit" || kind === "recreate"
    const wait = initial
      ? holdCall("getTask", "removeTask")
      : holdCall("getTaskRevisions", "reconcileRemovedTasks")
    const finish = latch()
    let running: Promise<TaskExecution | null> | undefined
    let signal: AbortSignal | undefined
    registerTaskExecutor("test", async (_task, _run, abort) => {
      signal = abort
      await finish.promise
      return { success: true }
    })
    const cleanup =
      kind === "replace"
        ? scheduler.importTasks(
            { version: 1, tasks: [liveDraft({ id: "other", status: "paused" })] },
            "replace"
          )
        : scheduler.deleteTask(first.id, { confirmStop: true, ...toUnified(first).actionTarget })
    try {
      await wait.entered
      if (kind === "recreate") await scheduler.deleteTask(first.id)
      const fresh =
        kind === "edit"
          ? await scheduler.updateTask(first.id, { payload: { updated: true } }, { source: "user" })
          : await scheduler.createTask(liveDraft({ name: "fresh" }))
      running = scheduler.runTaskNow(first.id)
      await until(() => signal !== undefined, "new task started")
      wait.release()
      if (initial) await expect(cleanup).resolves.toBe(false)
      else await cleanup
      finish.release()
      expect((await running)?.status).toBe("completed")
      expect(signal?.aborted).toBe(false)
      expect((await schedulerDb.getTask(first.id))?.definitionRevision).toBe(
        fresh!.definitionRevision
      )
      expect(scheduler.getStatus().scheduledCount).toBe(1)
    } finally {
      wait.release()
      finish.release()
      await Promise.all([cleanup, running])
    }
  }
)

it.each(["leader", "follower"])(
  "T011 T033 deleting from the %s cancels the admitted run in the opposite tab",
  async (side) => {
    await withSchedulingPair(async (peer) => {
      const task = await scheduler.createTask(liveDraft())
      const finish = latch()
      let signal: AbortSignal | undefined
      registerTaskExecutor("test", async (_task, _run, abort) => {
        signal = abort
        await finish.promise
        return { success: true }
      })
      const writer = side === "leader" ? scheduler : peer
      const owner = side === "leader" ? peer : scheduler
      const run = owner.runTaskNow(task.id, { requestId: "other-tab" })
      try {
        await until(() => !!signal, "the other tab started its run")
        const active = await schedulerDb.getTask(task.id)
        expect(await writer.deleteTask(task.id, toUnified(active!).actionTarget)).toBe(true)
        await until(
          () => signal?.aborted === true,
          "a committed delete cancelled its admitted executor"
        )
        expect(signal?.reason).toBe("task-deleted")
        finish.release()
        expect(await run).toMatchObject({ status: "cancelled", terminalReason: "task-deleted" })
        expect(await schedulerDb.getTask(task.id)).toBeNull()
      } finally {
        finish.release()
        await run
      }
    })
  }
)
it("T010 T130 automatic expiry in a follower retires the leader's timer", async () => {
  await withSchedulingPair(async (peer) => {
    const task = await scheduler.createTask(
      liveDraft({ config: { ...liveDraft().config, maxRuns: 1 } })
    )
    registerTaskExecutor("test", async () => ({ success: true }))
    expect(scheduler.getStatus().scheduledCount).toBe(1)
    expect(await peer.runTaskNow(task.id)).toMatchObject({ status: "completed" })
    expect((await schedulerDb.getTask(task.id))?.status).toBe("expired")
    await until(() => scheduler.getStatus().scheduledCount === 0, "retired the expired alarm")
  })
})

it.each(["reuse", "edit", "peer"])(
  "T108 a stale cancel-previous request cannot stop newer work after %s",
  async (kind) => {
    await withSchedulingPair(async (peer) => {
      const task = await scheduler.createTask(
        liveDraft({ config: { ...liveDraft().config, overlapPolicy: "cancel-previous" } })
      )
      const captured = holdCall("getExecution", "startManualRun")
      const prior = scheduler.runTaskNow(task.id, {
        requestId: "early",
        ...toUnified(task).actionTarget,
      })
      const exit = latch()
      let signal: AbortSignal | undefined
      const executor = jest.fn(
        async (_task: ScheduledTask, _run: TaskExecution, abort: AbortSignal) => {
          signal = abort
          await exit.promise
          return { success: true }
        }
      )
      registerTaskExecutor("test", executor)
      let fresh: Promise<TaskExecution | null> | undefined
      try {
        await captured.entered
        if (kind === "edit")
          await scheduler.updateTask(task.id, { payload: { changed: true } }, { source: "user" })
        else {
          await scheduler.deleteTask(task.id)
          await scheduler.createTask(liveDraft({ name: "replacement" }))
        }
        fresh = (kind === "peer" ? peer : scheduler).runTaskNow(task.id, { requestId: "fresh" })
        await until(() => !!signal, "the new execution started")
        captured.release()
        await expect(prior).resolves.toBeNull()
        expect(signal?.aborted).toBe(false)
        exit.release()
        expect(await fresh).toMatchObject({ status: "completed" })
        expect(executor).toHaveBeenCalledTimes(1)
      } finally {
        captured.release()
        exit.release()
        await Promise.allSettled([prior, fresh])
      }
    })
  }
)

it.each(["cancel", "delete"])(
  "T033 T108 delayed %s must match the original admission when the row and request IDs are reused",
  async (operation) => {
    await withSchedulingPair(async (peer) => {
      const task = await scheduler.createTask(liveDraft())
      const post = globalThis.BroadcastChannel.prototype.postMessage
      let deliver: (() => void) | undefined
      jest.spyOn(globalThis.BroadcastChannel.prototype, "postMessage").mockImplementation(function (
        this: BroadcastChannel,
        message: { type: string; executionId?: string }
      ) {
        if (
          !deliver &&
          message.type === "execution-cancel-request" &&
          message.executionId === "manual-reuse"
        ) {
          deliver = () => post.call(this, message)
          return
        }
        post.call(this, message)
      })
      const first = latch()
      const second = latch()
      const signals: AbortSignal[] = []
      registerTaskExecutor("test", async (_task, _run, signal) => {
        signals.push(signal)
        await (signals.length === 1 ? first : second).promise
        return { success: true }
      })
      const request = { requestId: "reuse" }
      const old = peer.runTaskNow(task.id, request)
      try {
        await until(() => signals.length === 1, "first admission")
        if (operation === "delete") expect(await scheduler.deleteTask(task.id)).toBe(true)
        else
          expect(await scheduler.cancelExecution("manual-reuse", task.id)).toMatchObject({
            reason: "requested",
          })
        expect(deliver).toEqual(expect.any(Function))
      } finally {
        first.release()
        await old
      }
      if (operation === "cancel") expect(await scheduler.deleteTask(task.id)).toBe(true)
      const replacement = await scheduler.createTask(liveDraft({ name: "replacement" }))
      const current = peer.runTaskNow(replacement.id, request)
      try {
        await until(() => signals.length === 2, "replacement admission")
        deliver!()
        await peer.createTask(liveDraft({ id: "channel-roundtrip" }))
        expect(signals[1].aborted).toBe(false)
        second.release()
        expect(await current).toMatchObject({ status: "completed" })
      } finally {
        second.release()
        await current
      }
    })
  }
)

it.each(["owner", "peer"])(
  "T051/T108 a delayed %s click cannot cancel a different admission with the same task, time and request IDs",
  async (place) => {
    await withSchedulingPair(async (peer) => {
      jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: Date.now() })
      const origin = await scheduler.createTask(liveDraft())
      const request = { requestId: "same-report" }
      const held = latch()
      const signals: AbortSignal[] = []
      registerTaskExecutor("test", async (_task, _run, signal) => {
        signals.push(signal)
        if (signals.length === 2) await held.promise
        return { success: true }
      })
      const old = (await scheduler.runTaskNow(origin.id, request))!
      expect(await scheduler.deleteTask(origin.id)).toBe(true)
      const next = await scheduler.createTask(liveDraft({ name: "other" }))
      const running = peer.runTaskNow(next.id, request)
      try {
        await until(() => signals.length === 2, "second start")
        const seen = (await schedulerDb.getExecution(old.id))!
        const source = place === "owner" ? peer : scheduler
        const outcome = await source.cancelExecution(old.id, origin.id, old.runRevision)
        expect(outcome).toEqual({ cancelled: false, reason: "not-found" })
        expect(old.runRevision).toEqual(expect.any(String))
        expect(seen.startedAt).toEqual(old.startedAt)
        expect(seen.runRevision).toEqual(expect.any(String))
        expect(seen.runRevision).not.toBe(old.runRevision)
        expect(signals[1].aborted).toBe(false)
        if (place === "owner") {
          expect(await source.cancelExecution(old.id, origin.id, seen.runRevision)).toEqual({
            cancelled: true,
          })
          expect(signals[1].aborted).toBe(true)
        }
      } finally {
        held.release()
        await running
      }
    })
  }
)

it("T051/T108 only the reviewed queued revision can withdraw the request or its live successor", async () => {
  const task = liveDraft()
  task.config.overlapPolicy = "queue-all"
  await schedulerDb.createTask(task)
  const first = latch()
  const second = latch()
  const signals: AbortSignal[] = []
  registerTaskExecutor("test", async (_task, _run, signal) => {
    signals.push(signal)
    await (signals.length === 1 ? first : second).promise
    return { success: true }
  })
  const active = scheduler.runTaskNow(task.id)
  try {
    await until(() => signals.length === 1, "active")
    const queued = (await scheduler.runTaskNow(task.id, { requestId: "behind-first" }))!
    expect(queued.status).toBe("pending")
    expect(await scheduler.cancelExecution(queued.id, task.id, "different")).toEqual({
      cancelled: false,
      reason: "not-found",
    })
    expect(queued.runRevision).toEqual(expect.any(String))
    const pending = await schedulerDb.listTasksWithPendingStarts(task.id)
    expect(pending[0].pending).toContainEqual(
      expect.objectContaining({ executionId: queued.id, runRevision: queued.runRevision })
    )
    first.release()
    await active
    await until(() => signals.length === 2, "queued successor")
    expect((await schedulerDb.getExecution(queued.id))?.runRevision).toBe(queued.runRevision)
    expect(await scheduler.cancelExecution(queued.id, task.id, queued.runRevision)).toEqual({
      cancelled: true,
    })
    expect(signals[1].aborted).toBe(true)
  } finally {
    first.release()
    second.release()
    await active
  }
})

it("T095/T100 rejects a late approved resend after the same ID and time refer to a newer run", async () => {
  jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: Date.now() })
  const draft = () =>
    liveDraft({
      notification: { channels: ["toast"], onStart: false, onComplete: true, onError: false },
    })
  const first = await scheduler.createTask(draft())
  const request = { requestId: "manual-retry-delivery" }
  const failed: import("@/types/scheduler").TaskExecutionDeliverySummary = {
    status: "failed",
    eventType: "complete",
    updatedAt: Date.now(),
    channels: [
      {
        channel: "toast",
        eventType: "complete",
        status: "failed",
        attemptedAt: Date.now(),
        attempts: 1,
      },
    ],
  }
  registerTaskExecutor("test", async () => ({ success: true, delivery: failed }))
  const original = (await scheduler.runTaskNow(first.id, request))!
  expect(await scheduler.deleteTask(first.id)).toBe(true)
  const replacement = await scheduler.createTask(draft())
  const next = (await scheduler.runTaskNow(replacement.id, request))!
  expect(next.startedAt).toEqual(original.startedAt)
  expect(next.id).toBe(original.id)
  jest.mocked(deliverTaskNotification).mockClear()
  expect(
    await scheduler.resendExecutionNotification(original.id, {
      expectedTaskId: original.taskId,
      expectedRunRevision: original.runRevision,
      failedOnly: true,
    })
  ).toEqual({ ok: false, reason: "not-found" })
  expect(deliverTaskNotification).not.toHaveBeenCalled()
  expect(await schedulerDb.updateExecution(original)).toBe(false)
  await getDb().scheduledTaskRuns.delete(next.id)
  const receipt = await schedulerDb.getExecution(next.id)
  expect(receipt?.runRevision).toEqual(expect.any(String))
  expect(receipt?.runRevision).toBe(next.runRevision)
  expect(receipt?.runRevision).not.toBe(original.runRevision)
  expect(
    await scheduler.resendExecutionNotification(next.id, {
      expectedTaskId: next.taskId,
      expectedRunRevision: next.runRevision,
      failedOnly: true,
    })
  ).toMatchObject({ ok: true })
  expect(deliverTaskNotification).toHaveBeenCalledTimes(1)
})

it.each(["allow", "queue-all", "cancel-previous", "peer"] as const)(
  "T062/T108 simultaneous manual redelivery (%s) reuses one cancellable physical run",
  async (mode) => {
    await withSchedulingPair(async (peer) => {
      const draft = liveDraft()
      draft.config.overlapPolicy = mode === "peer" ? "cancel-previous" : mode
      const task = await scheduler.createTask(draft)
      const hold = latch()
      const signals: AbortSignal[] = []
      registerTaskExecutor("test", async (_task, _run, signal) => {
        signals.push(signal)
        await hold.promise
        return { success: true }
      })
      const request = { requestId: "duplicate" }
      const calls = [scheduler, mode === "peer" ? peer : scheduler].map((owner) =>
        owner.runTaskNow(task.id, request)
      )
      const both = Promise.allSettled(calls)
      try {
        const reply = await Promise.race(calls)
        expect(reply).toMatchObject({
          id: "manual-duplicate",
          status: "running",
          runRevision: expect.any(String),
        })
        await until(() => signals.length > 0, "the original request")
        expect(signals.map((signal) => signal.aborted)).toEqual([false])
        const outcome = await scheduler.cancelExecution(reply!.id, task.id, reply!.runRevision)
        if (!outcome.cancelled) expect(outcome.reason).toBe("requested")
        await until(() => signals[0].aborted, "the accepted owner to cancel")
        hold.release()
        const runs = await Promise.all(calls)
        expect(runs.map((row) => row?.runRevision)).toEqual([
          reply!.runRevision,
          reply!.runRevision,
        ])
        expect(signals).toHaveLength(1)
        expect(await schedulerDb.getExecution(reply!.id)).toMatchObject({
          status: "cancelled",
          terminalReason: "user-cancelled",
        })
      } finally {
        hold.release()
        await both
      }
    })
  }
)

it("T062/T108 simultaneous redelivery returns the same durable queue revision to each caller", async () => {
  const task = liveDraft()
  task.config.overlapPolicy = "queue-all"
  await schedulerDb.createTask(task)
  const hold = latch()
  const executor = jest.fn(async () => {
    await hold.promise
    return { success: true }
  })
  registerTaskExecutor("test", executor)
  const busy = scheduler.runTaskNow(task.id)
  try {
    await until(() => executor.mock.calls.length > 0, "the busy task")
    const requests = await Promise.all(
      [1, 2].map(() => scheduler.runTaskNow(task.id, { requestId: "duplicate" }))
    )
    const queued = (await schedulerDb.getExecution("manual-duplicate"))!
    expect(queued).toMatchObject({ status: "pending", runRevision: expect.any(String) })
    expect(requests.map((x) => x?.runRevision)).toEqual([queued.runRevision, queued.runRevision])
    expect(await scheduler.cancelExecution(queued.id, task.id, queued.runRevision)).toEqual({
      cancelled: true,
    })
  } finally {
    hold.release()
    await busy
  }
  expect(executor).toHaveBeenCalledTimes(1)
})

it.each(["replace", "drop"] as const)(
  "T051/T108 withdrawal only settles the reviewed queue entry when storage changes (%s)",
  async (operation) => {
    const draft = liveDraft()
    draft.config.overlapPolicy = "queue-all"
    const task = await scheduler.createTask(draft)
    const finish = latch()
    const executor = jest.fn(async () => {
      await finish.promise
      return { success: true }
    })
    registerTaskExecutor("test", executor)
    const first = scheduler.runTaskNow(task.id)
    try {
      await until(() => executor.mock.calls.length === 1, "first run")
      const queued = (await scheduler.runTaskNow(task.id, { requestId: "stale-queue" }))!
      const db = getDb()
      const next = "replacement"
      await db.transaction("rw", [db.scheduledTaskRuns, db.scheduledTasks], async () => {
        const stored = (await db.scheduledTasks.get(task.id))!
        const pending = JSON.parse(stored.pendingStarts!)
        if (operation === "replace") {
          pending[0].runRevision = next
          await db.scheduledTaskRuns.update(queued.id, { runRevision: next })
        } else {
          pending.length = 0
          await db.scheduledTaskRuns.delete(queued.id)
        }
        await db.scheduledTasks.update(task.id, { pendingStarts: JSON.stringify(pending) })
      })
      expect(await scheduler.cancelExecution(queued.id, task.id, queued.runRevision)).toEqual({
        cancelled: false,
        reason: "not-found",
      })
      if (operation === "replace") {
        expect(await schedulerDb.getExecution(queued.id)).toMatchObject({
          status: "pending",
          runRevision: next,
        })
        expect((await schedulerDb.listTasksWithPendingStarts(task.id))[0].pending[0]).toMatchObject(
          { runRevision: next }
        )
      } else expect(await schedulerDb.getExecution(queued.id)).toBeNull()
    } finally {
      finish.release()
      await first
    }
  }
)

it("T051/T108 a queued cancellation sent by a peer follows the same revision into dispatch", async () => {
  await withSchedulingPair(async (peer) => {
    const draft = liveDraft()
    draft.config.overlapPolicy = "queue-all"
    const task = await scheduler.createTask(draft)
    const first = latch()
    const second = latch()
    const signals: AbortSignal[] = []
    registerTaskExecutor("test", async (_task, _run, signal) => {
      signals.push(signal)
      await (signals.length === 1 ? first : second).promise
      return { success: true }
    })
    const active = scheduler.runTaskNow(task.id)
    try {
      await until(() => signals.length === 1, "busy task")
      const queued = (await scheduler.runTaskNow(task.id, { requestId: "queued-transition" }))!
      const post = globalThis.BroadcastChannel.prototype.postMessage
      let deliver: (() => void) | undefined
      let deliverLegacy: (() => void) | undefined
      jest.spyOn(globalThis.BroadcastChannel.prototype, "postMessage").mockImplementation(function (
        this: BroadcastChannel,
        message: { type: string; executionId?: string; target?: { queuedRevision?: string | null } }
      ) {
        if (message.type === "execution-cancel-request" && message.executionId === queued.id) {
          deliver = () => post.call(this, message)
          deliverLegacy = () =>
            post.call(this, {
              ...message,
              target: { queuedRevision: message.target?.queuedRevision },
            })
          return
        }
        post.call(this, message)
      })
      expect(await peer.cancelExecution(queued.id, task.id, queued.runRevision)).toEqual({
        cancelled: false,
        reason: "requested",
      })
      deliverLegacy!()
      await peer.createTask(liveDraft({ id: "legacy-cancel-roundtrip" }))
      await settle(25)
      expect(scheduler.getQueuedStartTarget(queued.id)).toMatchObject({
        taskId: task.id,
        runRevision: queued.runRevision,
      })
      first.release()
      await active
      await until(() => signals.length === 2, "promoted task")
      deliver!()
      await peer.createTask(liveDraft({ id: "queued-cancel-roundtrip" }))
      expect(signals[1].aborted).toBe(true)
      second.release()
      await until(
        async () => (await schedulerDb.getExecution(queued.id))?.status === "cancelled",
        "queued run cancellation"
      )
    } finally {
      first.release()
      second.release()
      await active
    }
  })
})

it("T051/T108 queue-one displacement preserves the original run revision on the receipt", async () => {
  const task = liveDraft()
  task.config.overlapPolicy = "queue-one"
  await schedulerDb.createTask(task)
  const hold = latch()
  const executor = jest.fn(async () => {
    await hold.promise
    return { success: true }
  })
  registerTaskExecutor("test", executor)
  const active = scheduler.runTaskNow(task.id)
  try {
    await until(() => executor.mock.calls.length > 0, "busy task")
    const previous = (await scheduler.runTaskNow(task.id, { requestId: "displaced" }))!
    const latest = (await scheduler.runTaskNow(task.id, { requestId: "winner" }))!
    expect(await schedulerDb.getExecution(previous.id)).toMatchObject({
      status: "skipped",
      runRevision: previous.runRevision,
    })
    expect(await scheduler.cancelExecution(latest.id, task.id, latest.runRevision)).toEqual({
      cancelled: true,
    })
  } finally {
    hold.release()
    await active
  }
})

it("T062 fallback admission of an unrelated request proceeds while another receipt read stalls", async () => {
  const task = await scheduler.createTask(liveDraft())
  const next = await scheduler.createTask(liveDraft({ id: "unrelated" }))
  registerTaskExecutor("test", async () => ({ success: true }))
  const navigator = globalThis.navigator
  const original = Object.getOwnPropertyDescriptor(navigator, "locks")
  Object.defineProperty(navigator, "locks", { configurable: true, value: undefined })
  const read = holdCall("getExecution", "startManualRun")
  const first = scheduler.runTaskNow(task.id, { requestId: "stalled" })
  let result: TaskExecution | null | undefined
  let other: Promise<void> | undefined
  try {
    await read.entered
    other = scheduler.runTaskNow(next.id, { requestId: "unrelated" }).then((run) => {
      result = run
    })
    await until(() => !!result, "unrelated manual request")
    expect(result).toMatchObject({ taskId: next.id, status: "completed" })
  } finally {
    read.release()
    if (original) Object.defineProperty(navigator, "locks", original)
    else Reflect.deleteProperty(navigator, "locks")
    await Promise.all([first, other])
  }
})

it.each(["durable", "live-only"])(
  "T011 failed queue withdrawal retains a %s start",
  async (mode) => {
    const task = liveDraft()
    task.config.overlapPolicy = "queue-all"
    await schedulerDb.createTask(task)
    const finish = latch()
    const exec = jest.fn(async () => {
      await finish.promise
      return { success: true }
    })
    registerTaskExecutor("test", exec)
    const active = scheduler.runTaskNow(task.id)
    try {
      await until(() => exec.mock.calls.length === 1, "active run")
      const queued = (await scheduler.runTaskNow(task.id, {
        requestId: "pending",
        payload: mode === "live-only" ? { message: "a".repeat(20_000) } : undefined,
      }))!
      expect(queued.status).toBe("pending")
      jest
        .spyOn(SchedulerDatabase.prototype, "settlePendingStart")
        .mockRejectedValueOnce(new Error("transaction aborted"))
      await expect(
        scheduler.cancelExecution(queued.id, task.id, queued.runRevision)
      ).rejects.toThrow("transaction aborted")
      finish.release()
      await active
      await until(
        async () => (await schedulerDb.getExecution(queued.id))?.status === "completed",
        "resumed queue"
      )
      expect(await schedulerDb.getExecution(queued.id)).toMatchObject({ status: "completed" })
      expect(exec).toHaveBeenCalledTimes(2)
    } finally {
      finish.release()
      await active
    }
  }
)

it("T036 startup deprecation writes receipts and parks every obsolete task", async () => {
  scheduler.stop()
  for (const id of ["old1", "old2"]) await schedulerDb.createTask(liveDraft({ id, type: "sync" }))
  scheduler = createTaskScheduler(timing())
  await scheduler.initialize()
  const tasks = await Promise.all(
    ["old1", "old2"].map(async (id) => ({
      status: (await schedulerDb.getTask(id))?.status,
      reasons: (await schedulerDb.getTaskExecutions(id)).map((e) => e.terminalReason),
    }))
  )
  expect(tasks).toEqual([
    { status: "paused", reasons: ["deprecated-type"] },
    { status: "paused", reasons: ["deprecated-type"] },
  ])
})

it("T036 startup deprecation cannot pause a current replacement with the same ID", async () => {
  scheduler.stop()
  const task = liveDraft({ type: "sync" })
  await schedulerDb.createTask(task)
  const read = latch()
  const resume = latch()
  const load = SchedulerDatabase.prototype.getTasksByType
  let paused = false
  jest.spyOn(SchedulerDatabase.prototype, "getTasksByType").mockImplementation(async function (
    this: SchedulerDatabase,
    ...args
  ) {
    const rows = await load.apply(this, args)
    if (!paused && args[0] === "sync") {
      paused = true
      read.release()
      await resume.promise
    }
    return rows
  })
  scheduler = createTaskScheduler(timing())
  const boot = scheduler.initialize()
  try {
    await read.promise
    await schedulerDb.deleteTask(task.id)
    await schedulerDb.createTask(liveDraft({ name: "active replacement", type: "test" }))
    resume.release()
    await boot
    expect(await schedulerDb.getTask(task.id)).toMatchObject({ type: "test", status: "active" })
  } finally {
    resume.release()
    await boot
  }
})

it.each(["replace", "reclaim", "pause"] as const)(
  "T010/T033 late slot withdrawal only settles the matching claim after %s",
  async (operation) => {
    const slot = new Date(Date.now() - 100)
    const task = liveDraft({ nextRunAt: slot })
    await schedulerDb.createTask(task)
    const called = latch()
    const resume = latch()
    const original = SchedulerDatabase.prototype.claimTaskSlot
    jest.spyOn(SchedulerDatabase.prototype, "claimTaskSlot").mockImplementationOnce(async function (
      this: SchedulerDatabase,
      ...args
    ) {
      const result = await original.apply(this, args)
      called.release()
      await resume.promise
      return result
    })
    const engine = scheduler as unknown as {
      handleTaskDue(taskId: string, slot: number, version: number): Promise<void>
      lifecycleVersion: number
    }
    const due = engine.handleTaskDue(task.id, slot.getTime(), engine.lifecycleVersion)
    try {
      await called.promise
      const [{ pending }] = await schedulerDb.listTasksWithPendingStarts(task.id)
      const claim = pending[0]
      expect(claim.kind).toBe("slot")
      if (operation === "pause") {
        expect(await scheduler.pauseTask(task.id)).toBe(true)
      } else {
        expect(await scheduler.deleteTask(task.id)).toBe(true)
        const replacement = await scheduler.createTask(liveDraft({ name: "replacement" }))
        expect(replacement.id).toBe(task.id)
        if (operation === "reclaim") {
          await schedulerDb.addPendingStart(task.id, {
            ...claim,
            definitionRevision: replacement.definitionRevision,
          })
        }
      }
      const before = await schedulerDb.getTask(task.id)
      const starts = await rawPendingStarts(task.id)
      resume.release()
      await due
      const history = await schedulerDb.getTaskExecutions(task.id)
      if (operation === "pause") {
        expect(history).toMatchObject([{ id: claim.executionId, status: "cancelled" }])
        expect(await rawPendingStarts(task.id)).toBeUndefined()
      } else {
        expect(history).toEqual([])
        expect(await rawPendingStarts(task.id)).toEqual(starts)
      }
      expect(await schedulerDb.getTask(task.id)).toEqual(before)
    } finally {
      resume.release()
      await due
    }
  }
)

it("T062/T124 a failed compact receipt read cannot turn a duplicate manual request into fresh work", async () => {
  const task = await scheduler.createTask(liveDraft())
  const exec = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", exec)
  const request = { requestId: "receipt-in-storage" }
  const first = (await scheduler.runTaskNow(task.id, request))!
  const db = getDb()
  await db.scheduledTaskRuns.delete(first.id)
  expect(await schedulerDb.getExecution(first.id)).toMatchObject({
    id: first.id,
    status: "completed",
  })
  const prototype: { toArray(...args: unknown[]): Promise<unknown> } = Object.getPrototypeOf(
    db.scheduledTasks.toCollection()
  )
  const original = prototype.toArray
  let failed = false
  const scan = jest.spyOn(prototype, "toArray").mockImplementation(function (
    this: typeof prototype,
    ...args
  ) {
    if (!failed && new Error().stack?.includes("getTaskReceipt")) {
      failed = true
      return Promise.reject(new Error("receipt read aborted"))
    }
    return original.apply(this, args)
  })
  try {
    await expect(scheduler.runTaskNow(task.id, request)).rejects.toThrow("receipt read aborted")
  } finally {
    scan.mockRestore()
  }
  expect(failed).toBe(true)
  const broad = jest.spyOn(db.scheduledTasks, "filter")
  const repeated = await scheduler.runTaskNow(task.id, request)
  expect(broad).not.toHaveBeenCalled()
  expect(repeated?.runRevision).toBe(first.runRevision)
  expect(exec).toHaveBeenCalledTimes(1)
})

it.each(["queue-one", "queue-all"] as const)(
  "T011/T012 restored task-only queue honors %s while capacity remains occupied",
  async (overlapPolicy) => {
    scheduler.stop()
    mockPolicy.maxConcurrentExecutions = 1
    const host = createTaskScheduler(timing())
    await host.initialize()
    const busy = await host.createTask(liveDraft({ id: "busy" }))
    const waiting = await host.createTask(
      liveDraft({
        id: "restored-queue",
        config: { ...liveDraft().config, overlapPolicy, maxQueueSize: 1 },
      })
    )
    scheduler = createTaskScheduler(timing())
    await scheduler.initialize()
    const first = latch(),
      started = latch()
    const calls: unknown[] = []
    registerTaskExecutor("test", async (task) => {
      if (task.id === busy.id) {
        started.release()
        await first.promise
      } else calls.push(task.payload?.message)
      return { success: true }
    })
    const running = host.runTaskNow(busy.id)
    const submit = (id: string) =>
      scheduler.runTaskNow(waiting.id, { requestId: id, payload: { message: id } })
    try {
      await started.promise
      const old = (await submit("old"))!
      expect(old).toMatchObject({ status: "pending", runRevision: expect.any(String) })
      scheduler.stop()
      await getDb().scheduledTaskRuns.delete(old.id)
      scheduler = createTaskScheduler(timing())
      await scheduler.initialize()
      expect((await submit("old"))?.runRevision).toBe(old.runRevision)
      const fresh = (await submit("fresh"))!
      const pending = (await schedulerDb.listTasksWithPendingStarts(waiting.id))[0].pending
      first.release()
      await running
      await sweep()
      await until(
        async () =>
          (await schedulerDb.getTaskExecutions(waiting.id)).filter((row) => row.completedAt)
            .length >= 2,
        "both results"
      )
      const oldStatus = (await schedulerDb.getExecution(old.id))?.status
      const freshStatus = (await schedulerDb.getExecution(fresh.id))?.status
      expect({ oldStatus, freshStatus, calls, pending: pending.map((p) => p.executionId) }).toEqual(
        overlapPolicy === "queue-one"
          ? {
              oldStatus: "skipped",
              freshStatus: "completed",
              calls: ["fresh"],
              pending: [fresh.id],
            }
          : { oldStatus: "completed", freshStatus: "skipped", calls: ["old"], pending: [old.id] }
      )
    } finally {
      first.release()
      await running
      host.stop()
    }
  }
)

it.each(["retained", "task-only", "occupied", "restored-occupied"] as const)(
  "T051/T108 claimed scheduled queue keeps its revision through %s recovery",
  async (mode) => {
    scheduler.stop()
    mockPolicy.maxConcurrentExecutions = 1
    const host = createTaskScheduler(timing())
    await host.initialize()
    const busy = await host.createTask(liveDraft({ id: "busy" }))
    scheduler = createTaskScheduler(timing())
    await scheduler.initialize()
    const slot = new Date(Date.now() - 100)
    const task = liveDraft({
      id: "claim",
      nextRunAt: slot,
      config: { ...liveDraft().config, overlapPolicy: "queue-all" },
    })
    await schedulerDb.createTask(task)
    const finish = latch(),
      start = latch(),
      release = latch()
    const calls: TaskExecution[] = []
    registerTaskExecutor("test", async (task, execution) => {
      if (task.id === busy.id) {
        start.release()
        await finish.promise
      } else {
        calls.push(execution)
        await release.promise
      }
      return { success: true }
    })
    const active = host.runTaskNow(busy.id)
    try {
      await start.promise
      const engine = scheduler as unknown as {
        handleTaskDue(id: string, slot: number, version: number): Promise<void>
        lifecycleVersion: number
      }
      await engine.handleTaskDue(task.id, slot.getTime(), engine.lifecycleVersion)
      await until(
        async () =>
          (await schedulerDb.getTaskExecutions(task.id)).some((row) => row.status === "pending"),
        "queued scheduled slot"
      )
      const queued = (await schedulerDb.getTaskExecutions(task.id))[0]
      expect(queued).toMatchObject({ status: "pending", runRevision: expect.any(String) })
      scheduler.stop()
      if (mode === "task-only" || mode === "restored-occupied")
        await getDb().scheduledTaskRuns.delete(queued.id)
      const occupied = mode.endsWith("occupied")
      if (!occupied) {
        finish.release()
        await active
        host.stop()
      }
      scheduler = createTaskScheduler(timing())
      await scheduler.initialize()
      if (occupied) {
        await until(
          () => scheduler.getQueuedStartTaskId(queued.id) === task.id,
          "recovered queued slot"
        )
        expect(scheduler.getQueuedStartTarget(queued.id)).toEqual({
          taskId: task.id,
          runRevision: queued.runRevision,
        })
        finish.release()
        await active
        host.stop()
        await sweep()
      }
      await until(() => calls.length > 0, "claimed scheduled execution after recovery")
      const promoted = await schedulerDb.getExecution(queued.id)
      const outcome = await scheduler.cancelExecution(queued.id, task.id, queued.runRevision)
      expect({ revision: promoted?.runRevision, outcome }).toEqual({
        revision: queued.runRevision,
        outcome: { cancelled: true },
      })
    } finally {
      finish.release()
      release.release()
      await active
      host.stop()
      await until(() => scheduler.getStatus().runningCount === 0, "no active scheduler executions")
    }
  }
)

it("T024 keeps the first physical run through retries, restart and history compaction", async () => {
  const task = liveDraft({ config: { ...draft().config, maxRetries: 2, retryDelay: 60_000 } })
  await schedulerDb.createTask(task)
  const runs: TaskExecution[] = []
  registerTaskExecutor("test", async (_, run) => {
    runs.push(run)
    return run.retryAttempt === 2 ? { success: true } : { success: false, error: "temporary" }
  })
  const first = await scheduler.runTaskNow(task.id, { requestId: "repeatable" })
  expect(first?.runRevision).toEqual(expect.any(String))
  const expected = { originExecutionId: first!.id, originRunRevision: first!.runRevision }
  for (const attempt of [1, 2]) {
    const [{ pending }] = await schedulerDb.listTasksWithPendingStarts(task.id)
    const next = pending[0]
    expect(next).toMatchObject({ kind: "retry", attempt, ...expected })
    expect(await schedulerDb.getExecution(next.executionId)).toMatchObject(expected)
    const clock = controlledTiming()
    await restartScheduler(clock.driver)
    if (next.kind !== "retry") throw new Error("No pending retry")
    clock.fire(`retry:${task.id}`, next.availableAt.getTime())
    await until(
      async () =>
        (await schedulerDb.getExecution(next.executionId))?.status ===
        (attempt === 1 ? "failed" : "completed"),
      "the recovered retry settles"
    )
    expect(runs[attempt]).toMatchObject(expected)
    expect(runs[attempt].runRevision).not.toBe(first?.runRevision)
    await getDb().scheduledTaskRuns.delete(next.executionId)
    expect(await schedulerDb.getExecution(next.executionId)).toMatchObject(expected)
  }
  expect(runs).toHaveLength(3)
})

describe("claimed slots before dispatch", () => {
  async function fire(task: ScheduledTask) {
    const engine = scheduler as unknown as {
      lifecycleVersion: number
      handleTaskDue(id: string, slot: number, version: number): Promise<void>
    }
    return engine.handleTaskDue(task.id, task.nextRunAt!.getTime(), engine.lifecycleVersion)
  }

  it.each(["next alarm", "admission", "peer admission"] as const)(
    "T007/T010 a pause during %s settles exactly the pending reservation",
    async (stage) => {
      const entered = latch(),
        release = latch()
      const driver = timing()
      if (stage === "next alarm")
        driver.arm = async () => {
          entered.release()
          await release.promise
        }
      else {
        const original = SchedulerDatabase.prototype.createExclusiveExecution
        jest
          .spyOn(SchedulerDatabase.prototype, "createExclusiveExecution")
          .mockImplementationOnce(async function (this: SchedulerDatabase, ...args) {
            entered.release()
            await release.promise
            return original.apply(this, args)
          })
      }
      const peer = createTaskScheduler(timing())
      await peer.initialize()
      await restartScheduler(driver)
      const task = liveDraft({ nextRunAt: new Date() })
      await schedulerDb.createTask(task)
      const executor = jest.fn(async () => ({ success: true }))
      registerTaskExecutor("test", executor)
      const due = fire(task)
      try {
        await entered.promise
        const [{ pending }] = await schedulerDb.listTasksWithPendingStarts(task.id)
        const { executionId } = pending[0]
        expect(await (stage === "peer admission" ? peer : scheduler).pauseTask(task.id)).toBe(true)
        release.release()
        await due
        await until(() => scheduler.getStatus().runningCount === 0, "late admission released")
        expect(await rawPendingStarts(task.id)).toBeUndefined()
        const history = await schedulerDb.getTaskExecutions(task.id)
        if (stage === "next alarm") {
          expect(history).toEqual([])
          expect(await schedulerDb.getTask(task.id)).toMatchObject({
            status: "paused",
            runCount: 0,
          })
        } else {
          expect(history).toMatchObject([
            { id: executionId, status: "cancelled", terminalReason: "user-cancelled" },
          ])
        }
        expect(executor).not.toHaveBeenCalled()
      } finally {
        release.release()
        await due
        peer.stop()
      }
    }
  )

  async function occupyHost() {
    mockPolicy.maxConcurrentExecutions = 1
    await restartScheduler()
    const busy = await scheduler.createTask(liveDraft({ id: "busy" }))
    const entered = latch(),
      finish = latch()
    const calls: string[] = []
    registerTaskExecutor("test", async (t, run) => {
      if (t.id === busy.id) {
        entered.release()
        await finish.promise
      } else calls.push(run.id)
      return { success: true }
    })
    const active = scheduler.runTaskNow(busy.id)
    await entered.promise
    return {
      calls,
      release: async () => {
        finish.release()
        await active
      },
    }
  }

  it.each([
    ["once", true],
    ["once", false],
    ["last interval slot", true],
    ["last interval slot", false],
  ] as const)(
    "T021/T028 finishes %s displaced by a manual start (cancel %s)",
    async (kind, cancel) => {
      const host = await occupyHost()
      const slot = new Date()
      const task = liveDraft({
        ...(kind === "once" ? { trigger: { type: "once", runAt: slot } } : {}),
        nextRunAt: slot,
        config: {
          ...draft().config,
          overlapPolicy: "queue-one",
          ...(kind === "once" ? {} : { maxRuns: 1 }),
        },
      })
      await schedulerDb.createTask(task)
      try {
        await fire(task)
        await until(
          async () => (await schedulerDb.getTaskExecutions(task.id))[0]?.status === "pending",
          "buffered last slot"
        )
        const manual = await scheduler.runTaskNow(task.id, { requestId: "replace-scheduled" })
        expect(manual?.status).toBe("pending")
        if (cancel)
          expect(await scheduler.cancelExecution(manual!.id, task.id, manual!.runRevision)).toEqual(
            { cancelled: true }
          )
      } finally {
        await host.release()
      }
      if (!cancel)
        await until(
          async () => (await schedulerDb.getTask(task.id))?.status === "expired",
          "manual settled"
        )
      await sweep()
      expect(host.calls).toEqual(cancel ? [] : ["manual-replace-scheduled"])
      expect(
        (await schedulerDb.getTaskExecutions(task.id)).map((row) => row.status).sort()
      ).toEqual([cancel ? "cancelled" : "completed", "skipped"])
      expect(await rawPendingStarts(task.id)).toBeUndefined()
      expect((await schedulerDb.getTask(task.id))?.status).toBe("expired")
    }
  )

  it.each(["retained", "compacted", "purged"] as const)(
    "T010/T028 does not re-admit a peer-completed slot after its row is %s",
    async (history) => {
      const task = liveDraft({ nextRunAt: new Date() })
      await schedulerDb.createTask(task)
      const executor = jest.fn(async () => ({ success: true }))
      registerTaskExecutor("test", executor)
      const entered = latch(),
        release = latch()
      const proto = SchedulerDatabase.prototype
      const admit = proto.createExclusiveExecution
      jest.spyOn(proto, "createExclusiveExecution").mockImplementationOnce(async function (
        this: SchedulerDatabase,
        ...args
      ) {
        entered.release()
        await release.promise
        return admit.apply(this, args)
      })
      const peer = createTaskScheduler(timing())
      try {
        await fire(task)
        await entered.promise
        const [{ pending }] = await schedulerDb.listTasksWithPendingStarts(task.id)
        const { executionId } = pending[0]
        await peer.initialize()
        await until(
          async () => (await schedulerDb.getTask(task.id))?.successCount === 1,
          "peer committed the reserved slot"
        )
        expect(await rawPendingStarts(task.id)).toBeUndefined()
        if (history === "compacted") await getDb().scheduledTaskRuns.delete(executionId)
        if (history === "purged") {
          await getDb().scheduledTaskRuns.update(executionId, {
            startedAt: new Date(Date.now() - 2 * 86400000).toISOString(),
          })
          expect(await schedulerDb.cleanupOldExecutions(1)).toBe(1)
        }
        release.release()
        await until(() => scheduler.getStatus().runningCount === 0, "late admission finished")
        expect(executor).toHaveBeenCalledTimes(1)
        expect(await schedulerDb.getTask(task.id)).toMatchObject({ successCount: 1, runCount: 1 })
      } finally {
        release.release()
        peer.stop()
      }
    }
  )

  it.each(["persistent error", "peer recovered"] as const)(
    "T011/T028 bounds interrupted slot recovery after %s",
    async (stage) => {
      const slot = new Date()
      const task = liveDraft({ trigger: { type: "once", runAt: slot }, nextRunAt: slot })
      await schedulerDb.createTask(task)
      const executor = jest.fn(async () => ({ success: true }))
      registerTaskExecutor("test", executor)
      const proto = SchedulerDatabase.prototype
      const fault = new Error("slot read unavailable")
      const read = jest.spyOn(proto, "getExecution").mockRejectedValueOnce(fault)
      await fire(task)
      await until(() => read.mock.calls.length > 0, "slot interrupted")
      const [{ pending }] = await schedulerDb.listTasksWithPendingStarts(task.id)
      const start = pending[0]
      if (start.kind !== "slot") throw new Error("Expected the interrupted slot")
      const { executionId, runRevision } = start
      if (stage === "persistent error") {
        const recover = jest.spyOn(proto, "listTasksWithPendingStarts").mockRejectedValue(fault)
        for (let tick = 0; tick < 8; tick++) await sweep()
        expect(recover.mock.calls).toEqual(Array.from({ length: 5 }, () => [task.id]))
        expect(scheduler.getStatus().failedTaskIds).toContain(task.id)
        const inspect = jest.spyOn(proto, "getTask")
        await sweep()
        expect(inspect).not.toHaveBeenCalledWith(task.id)
        inspect.mockRestore()
        expect(executor).not.toHaveBeenCalled()
        expect(await schedulerDb.getTask(task.id)).toMatchObject({ status: "active", runCount: 1 })
        recover.mockRestore()
        await restartScheduler()
      } else {
        const peer = createTaskScheduler(timing())
        try {
          await peer.initialize()
          await until(
            async () => (await schedulerDb.getExecution(executionId))?.status === "completed",
            "peer executed the reserved slot"
          )
        } finally {
          peer.stop()
        }
      }
      await sweep()
      await until(
        async () => (await schedulerDb.getTask(task.id))?.status === "expired",
        "one-shot finalized"
      )
      expect(executor).toHaveBeenCalledTimes(1)
      expect(await schedulerDb.getTaskExecutions(task.id)).toMatchObject([
        { id: executionId, runRevision, status: "completed" },
      ])
      expect(await rawPendingStarts(task.id)).toBeUndefined()
    }
  )

  it.each(["after claim", "buffer write", "buffer read"] as const)(
    "T011/T028 recovers only the interrupted slot after a transient %s error",
    async (stage) => {
      const host = await occupyHost()
      const slot = new Date()
      const task = liveDraft({
        trigger: { type: "once", runAt: slot },
        nextRunAt: slot,
        config: { ...draft().config, overlapPolicy: "queue-all" },
      })
      await schedulerDb.createTask(task)
      const proto = SchedulerDatabase.prototype
      const fault = new Error("transient database failure")
      let injected = false
      if (stage === "buffer write") {
        jest.spyOn(proto, "recordBufferedStart").mockImplementationOnce(async () => {
          injected = true
          throw fault
        })
      } else {
        const original = proto.getExecution
        jest.spyOn(proto, "getExecution").mockImplementation(async function (
          this: SchedulerDatabase,
          id,
          options
        ) {
          if (
            !injected &&
            options?.expectedTaskId === task.id &&
            !!options.includePendingStarts === (stage === "buffer read")
          ) {
            injected = true
            throw fault
          }
          return original.call(this, id, options)
        })
      }
      try {
        await fire(task)
        if (stage === "buffer read")
          await until(
            async () => (await schedulerDb.getTaskExecutions(task.id))[0]?.status === "pending",
            "buffered slot"
          )
        else await until(() => injected, "new slot failure")
      } finally {
        await host.release()
      }
      await until(() => injected, "single database fault")
      const [{ pending }] = await schedulerDb.listTasksWithPendingStarts(task.id)
      const recover = jest.spyOn(proto, "listTasksWithPendingStarts")
      await sweep()
      await until(
        async () => (await schedulerDb.getTask(task.id))?.status === "expired",
        "reserved one-shot settled"
      )
      await sweep()
      expect(recover).not.toHaveBeenCalledWith()
      expect(host.calls).toEqual([pending[0].executionId])
      expect(await rawPendingStarts(task.id)).toBeUndefined()
    }
  )
})

it.each(["filter", "source", "stopped", "replacement", "interval", "control"] as const)(
  "T005/T007 validates %s before recording an event on a remote placeholder",
  async (mode) => {
    const owner = remoteOwner("external")
    const task = liveDraft({
      nextRunAt: undefined,
      owner,
      trigger: { type: "event", eventType: "incident", eventSource: "plugin:a" },
    })
    await schedulerDb.createTask(task)
    if (mode === "stopped" || mode === "replacement" || mode === "interval") {
      const original = SchedulerDatabase.prototype.getTask
      jest.spyOn(SchedulerDatabase.prototype, "getTask").mockImplementationOnce(async function (
        this: SchedulerDatabase,
        ...args
      ) {
        if (mode === "stopped") scheduler.stop()
        else {
          await schedulerDb.deleteTask(task.id)
          await schedulerDb.createTask({
            ...task,
            trigger:
              mode === "interval"
                ? { type: "interval", intervalMs: 60000 }
                : { type: "event", eventType: "different" },
          })
        }
        return original.apply(this, args)
      })
    }
    expect(
      await scheduler.fireEventTasks(
        "incident",
        mode === "source" ? "plugin:b" : "plugin:a",
        {},
        { filter: () => mode !== "filter" }
      )
    ).toBe(0)
    const rows = await schedulerDb.getTaskExecutions(task.id)
    expect(rows.map((x) => x.terminalReason)).toEqual(mode === "control" ? ["owned-elsewhere"] : [])
  }
)

it("T104 refuses an older card slot even if the task definition and its timestamp match", async () => {
  const task = liveDraft()
  await schedulerDb.createTask(task)
  const run = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", run)
  const target = taskOccurrenceTarget(task)
  await getDb().scheduledTasks.update(task.id, { nextRunAt: undefined })
  const result = await scheduler.runTaskNow(task.id, { ...target, requestId: "old-card" })
  expect(run).not.toHaveBeenCalled()
  expect(result).toBeNull()
  expect(await schedulerDb.getExecution("manual-old-card")).toBeNull()
})

it.each(["allow", "queue-one", "cancel-previous", "delete"] as const)(
  "T104/T121 changing the reviewed slot after the read cannot commit a stale %s action",
  async (action) => {
    const task = liveDraft()
    task.config.overlapPolicy = action === "delete" ? "allow" : action
    await schedulerDb.createTask(task)
    const run = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", run)
    const waiting = action === "queue-one" || action === "cancel-previous"
    const hold = latch()
    const signals: AbortSignal[] = []
    if (waiting)
      registerTaskExecutor("test", async (_task, _execution, signal) => {
        signals.push(signal)
        await hold.promise
        return { success: true }
      })
    const active = waiting ? scheduler.runTaskNow(task.id) : undefined
    if (waiting) await until(() => signals.length === 1, "the earlier run")
    const current = (await schedulerDb.getTask(task.id))!
    const target = taskOccurrenceTarget(current)
    const read = holdCall("getTask", action === "delete" ? "removeTask" : "startManualRun")
    const pending =
      action === "delete"
        ? scheduler.deleteTask(task.id, target)
        : scheduler.runTaskNow(task.id, { ...target, requestId: "stale-card" })
    const result = Promise.allSettled([pending])
    try {
      await read.entered
      const changed = new Date(current.nextRunAt!.getTime() + 60000).toISOString()
      await getDb().scheduledTasks.update(task.id, { nextRunAt: changed })
      read.release()
      if (action === "cancel-previous") {
        const signal = signals[0]
        if (!signal.aborted)
          await Promise.race([
            result,
            new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true })
            ),
          ])
        expect(signals[0].aborted).toBe(false)
      }
      const [outcome] = await result
      expect(run).not.toHaveBeenCalled()
      expect((await schedulerDb.getTask(task.id))?.nextRunAt?.toISOString()).toBe(changed)
      if (action === "delete") expect(outcome).toEqual({ status: "fulfilled", value: false })
      else {
        expect(
          await schedulerDb.getExecution("manual-stale-card", { includePendingStarts: true })
        ).toBeNull()
        expect(signals).toHaveLength(waiting ? 1 : 0)
      }
    } finally {
      read.release()
      hold.release()
      await active
      await result
    }
  }
)

it("T104 a repeat of an admitted card request resolves its receipt after the schedule advances", async () => {
  const task = liveDraft()
  await schedulerDb.createTask(task)
  const run = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", run)
  const options = { ...taskOccurrenceTarget(task), requestId: "accepted-card" }
  const original = await scheduler.runTaskNow(task.id, options)
  expect(original?.status).toBe("completed")
  await getDb().scheduledTasks.update(task.id, {
    nextRunAt: new Date(Date.now() + 120000).toISOString(),
  })
  expect(await scheduler.runTaskNow(task.id, options)).toMatchObject({
    id: original!.id,
    status: original!.status,
    runRevision: original!.runRevision,
  })
  expect(run).toHaveBeenCalledTimes(1)
})

it("T005 an old slot cannot start expiry after its scheduler stopped during settlement", async () => {
  const clock = controlledTiming()
  await restartScheduler(clock.driver)
  const runAt = new Date(Date.now() - 1)
  const task = liveDraft({ trigger: { type: "once", runAt }, nextRunAt: runAt })
  await schedulerDb.createTask(task)
  registerTaskExecutor("test", async () => ({ success: true }))
  const runs = jest.spyOn(
    scheduler as unknown as { executeTask(...args: unknown[]): Promise<unknown> },
    "executeTask"
  )
  const read = holdCall("getTask", "settleQuietly")
  clock.fire(task.id, runAt.getTime())
  try {
    await read.entered
    scheduler.stop()
  } finally {
    read.release()
    await Promise.all(runs.mock.results.map((run) => run.value))
  }
  expect(await schedulerDb.getTask(task.id)).toMatchObject({ status: "active", runCount: 1 })
  await restartScheduler()
  expect(await schedulerDb.getTask(task.id)).toMatchObject({ status: "expired", runCount: 1 })
})

it.each(["stop", "replace"])(
  "T007 late one-shot settlement leaves the stored task alone after %s",
  async (change) => {
    const runAt = new Date(Date.now() - 1000)
    const task = liveDraft({
      definitionRevision: "a",
      trigger: { type: "once", runAt },
      runCount: 1,
      nextRunAt: undefined,
    })
    await schedulerDb.createTask(task)
    const write = holdCall("mutateTask", "finalizeClaimedScheduledRun")
    const pass = scheduler.reconcileTimingAuthority()
    try {
      await write.entered
      if (change === "stop") scheduler.stop()
      else {
        await schedulerDb.deleteTask(task.id)
        await schedulerDb.createTask({ ...task, definitionRevision: "b", nextRunAt: runAt })
      }
    } finally {
      write.release()
      await pass
    }
    expect((await schedulerDb.getTask(task.id))?.status).toBe("active")
  }
)

it.each(["stop", "replace"])(
  "T007 a delayed run cannot move the schedule cursor after %s",
  async (change) => {
    const task = liveDraft({
      definitionRevision: "a",
      config: { ...draft().config, maxRuns: 1 },
    })
    await schedulerDb.createTask(task)
    registerTaskExecutor("test", async () => ({ success: true }))
    const read = holdCall("getTask", "updateNextRunTime", async () => {
      if (change === "stop") scheduler.stop()
      else {
        await schedulerDb.deleteTask(task.id)
        await schedulerDb.createTask({ ...task, definitionRevision: "b", runCount: 1 })
      }
    })
    const run = scheduler.runTaskNow(task.id)
    await read.entered
    read.release()
    await run
    expect(await schedulerDb.getTask(task.id)).toMatchObject({
      status: "active",
      nextRunAt: task.nextRunAt,
    })
  }
)

it("T007 a manual request cannot supply deadline delivery authority", async () => {
  const deadlineAt = new Date()
  const task = liveDraft({
    status: "expired",
    endAt: deadlineAt,
    lastTerminalReason: "ended",
    lastTerminalAt: deadlineAt,
  })
  await schedulerDb.createTask(task)
  const execute = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", execute)
  const request = {
    triggerSource: "schedule" as const,
    deadlineAt,
    payload: { deadlineAt, wakeupTimedOut: true },
  }
  expect(await scheduler.runTaskNow(task.id, request)).toMatchObject({ status: "cancelled" })
  expect(execute).not.toHaveBeenCalled()
})

it("T005 a stopped scheduler cannot deliver its pending deadline on a new scheduler", async () => {
  const hold = latch()
  const entered = latch()
  const execute = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", execute)
  registerTaskExpiryHandler("test", async () => {
    entered.release()
    await hold.promise
    return { payload: { timeout: true } }
  })
  const task = liveDraft({
    trigger: { type: "event", eventType: "due" },
    endAt: new Date(Date.now() - 1),
  })
  await schedulerDb.createTask(task)
  const expiry = scheduler.fireEventTasks("due")
  try {
    await entered.promise
    await restartScheduler()
  } finally {
    hold.release()
    await expiry
  }
  expect(execute).not.toHaveBeenCalled()
  expect(await schedulerDb.getTaskExecutions(task.id)).toEqual([])
})

it.each(["drain", "restart"])(
  "T007 T011 delivers one overdue wakeup when a full host can %s",
  async (recovery) => {
    mockPolicy.maxConcurrentExecutions = 1
    await restartScheduler()
    const blocker = await scheduler.createTask(liveDraft({ id: "busy" }))
    const task = liveDraft({
      id: "deadline",
      trigger: { type: "event", eventType: "wake" },
      config: { ...draft().config, overlapPolicy: "queue-all" },
      nextRunAt: undefined,
      endAt: new Date(Date.now() - 1),
    })
    await schedulerDb.createTask(task)
    const started = latch()
    const hold = latch()
    const deliveries: unknown[] = []
    registerTaskExecutor("test", async (row) => {
      if (row.id === blocker.id) {
        started.release()
        await hold.promise
      } else deliveries.push(row.payload?.timeout)
      return { success: true }
    })
    registerTaskExpiryHandler("test", async () => ({ payload: { timeout: true } }))
    const busy = scheduler.runTaskNow(blocker.id)
    try {
      await started.promise
      await scheduler.fireEventTasks("wake")
      expect(deliveries).toEqual([])
      expect(await rawPendingStarts(task.id)).toContain('"kind":"queued"')
      if (recovery === "restart") scheduler.stop()
    } finally {
      hold.release()
      await busy
    }
    if (recovery === "restart") await restartScheduler()
    await until(
      async () => (await schedulerDb.getTask(task.id))?.runCount === 1,
      "deadline delivery"
    )
    expect(deliveries).toEqual([true])
    expect(await schedulerDb.getTaskExecutions(task.id)).toMatchObject([
      { status: "completed", triggerSource: "schedule" },
    ])
  }
)

it("T007 a stale authority lookup leaves a replacement alarm intact", async () => {
  const driver = timing()
  const disarm = jest.spyOn(driver, "disarm")
  await restartScheduler(driver)
  const task = await scheduler.createTask(liveDraft())
  await schedulerDb.deleteTask(task.id)
  const read = holdCall("getTask", "reconcileTimingAuthority")
  const reconcile = scheduler.reconcileTimingAuthority()
  try {
    await read.entered
    await scheduler.createTask(liveDraft({ id: task.id }))
    disarm.mockClear()
  } finally {
    read.release()
    await reconcile
  }
  expect(disarm).not.toHaveBeenCalledWith(task.id)
})

it.each(["stop", "replace", "unchanged"])(
  "T077 expiry after disabling the OS registration belongs to its original task after %s",
  async (change) => {
    const disabling = latch()
    const hold = latch()
    const onExpiry = jest.fn(async () => {})
    registerTaskExpiryHandler("test", onExpiry)
    scheduler.setSystemSchedulerPort({
      createSystemTask: jest.fn(),
      disableSystemTask: async () => {
        disabling.release()
        await hold.promise
        return true
      },
      enableSystemTask: jest.fn(),
      deleteSystemTask: jest.fn(),
      getSchedulerCapabilities: jest.fn(),
    })
    const task = liveDraft({
      definitionRevision: "a",
      endAt: new Date(Date.now() - 1000),
      promotion: { systemTaskId: "mirror", token: "verified", promotedAt: new Date() },
    })
    await schedulerDb.createTask(task)
    const wake = scheduler.runPromotedTask(task.id, "verified")
    try {
      await disabling.promise
      if (change === "stop") scheduler.stop()
      if (change === "replace") {
        await schedulerDb.deleteTask(task.id)
        await schedulerDb.createTask({ ...task, definitionRevision: "b" })
      }
    } finally {
      hold.release()
      await wake
    }
    expect(onExpiry).toHaveBeenCalledTimes(change === "unchanged" ? 1 : 0)
    if (change === "unchanged")
      expect(onExpiry).toHaveBeenCalledWith(expect.objectContaining({ status: "expired" }), "ended")
  }
)

describe("T005 scheduled plugin hook ownership", () => {
  function trackHooks() {
    const hooks = {
      dispatchOnScheduledTaskStart: jest.fn(),
      dispatchOnScheduledTaskComplete: jest.fn(),
      dispatchOnScheduledTaskError: jest.fn(),
    }
    const host = jest.requireMock("@/lib/plugin/messaging/hooks-system") as {
      getPluginLifecycleHooks(): typeof hooks
    }
    jest.spyOn(host, "getPluginLifecycleHooks").mockReturnValue(hooks)
    return hooks
  }

  it.each([
    ["dispatch", "current"],
    ["dispatch", "switch"],
    ["dispatch", "stop"],
    ["dispatch", "pause"],
    ["refusal", "current"],
    ["refusal", "switch"],
    ["refusal", "stop"],
    ["approval", "switch"],
  ] as const)("%s hooks belong to the original start (%s)", async (phase, change) => {
    const { activateAccountDatabase, clearAccountDatabaseSelection } =
      await import("@/lib/db/schema")
    const hooks = trackHooks()
    const refused = phase === "refusal"
    const task = liveDraft({
      type: refused ? "chat" : "test",
      notification: { ...draft().notification, onStart: refused },
    })
    await schedulerDb.createTask(task)
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor(task.type, executor)
    const transition = jest.fn(async () => {
      if (change === "switch") activateAccountDatabase("plugin-hooks-next")
      if (change === "switch" || change === "stop") scheduler.stop()
      if (change === "pause") await scheduler.pauseTask(task.id)
    })
    const approval = jest.fn(async () => true)
    if (phase === "dispatch") {
      const mark = SchedulerDatabase.prototype.markExecutionDispatched
      jest
        .spyOn(SchedulerDatabase.prototype, "markExecutionDispatched")
        .mockImplementationOnce(async function (this: SchedulerDatabase, run, claim) {
          const result = await mark.call(this, run, claim)
          await transition()
          return result
        })
    } else if (phase === "approval") {
      mockPreRunGate = approval
      const create = SchedulerDatabase.prototype.createExecution
      jest
        .spyOn(SchedulerDatabase.prototype, "createExecution")
        .mockImplementationOnce(async function (this: SchedulerDatabase, run, options) {
          await create.call(this, run, options)
          await transition()
        })
    } else {
      const claim = SchedulerDatabase.prototype.claimStartNotification
      jest
        .spyOn(SchedulerDatabase.prototype, "claimStartNotification")
        .mockImplementationOnce(async function (this: SchedulerDatabase, id, admission) {
          const result = await claim.call(this, id, admission)
          await transition()
          return result
        })
    }
    jest.mocked(notifyTaskEvent).mockClear()
    try {
      const execution = await scheduler.runTaskNow(task.id)
      expect(transition).toHaveBeenCalledTimes(1)
      if (refused)
        expect(jest.mocked(notifyTaskEvent).mock.calls.map((call) => call[2])).not.toContain(
          "start"
        )
      expect(approval).not.toHaveBeenCalled()
      if (change === "current") {
        expect(hooks.dispatchOnScheduledTaskStart).toHaveBeenCalledWith(task.id, execution!.id)
        expect(execution?.terminalReason).toBe(refused ? "unsupported-on-host" : "completed")
      }
      const started = change === "current" ? 1 : 0
      expect(hooks.dispatchOnScheduledTaskStart).toHaveBeenCalledTimes(started)
      expect(hooks.dispatchOnScheduledTaskComplete).toHaveBeenCalledTimes(refused ? 0 : started)
      expect(hooks.dispatchOnScheduledTaskError).toHaveBeenCalledTimes(refused ? started : 0)
      expect(executor).toHaveBeenCalledTimes(refused ? 0 : started)
    } finally {
      if (change === "switch") clearAccountDatabaseSelection()
      unregisterTaskExecutor(task.type)
    }
  })

  it.each(["stop", "switch"])(
    "does not announce a run if its approval write finishes during a %s",
    async (change) => {
      const { activateAccountDatabase, clearAccountDatabaseSelection } =
        await import("@/lib/db/schema")
      const { subscribeToTaskExecutions } = await import("./task-scheduler")
      const onAccepted = jest.fn()
      const listener = jest.fn()
      const hooks = trackHooks()
      const executor = jest.fn(async () => ({ success: true }))
      registerTaskExecutor("test", executor)
      const task = liveDraft({ notification: { ...draft().notification, onStart: true } })
      await schedulerDb.createTask(task)
      mockPreRunGate = jest.fn(async () => true)
      const update = SchedulerDatabase.prototype.updateExecution
      const updated = jest.fn()
      jest
        .spyOn(SchedulerDatabase.prototype, "updateExecution")
        .mockImplementationOnce(async function (this: SchedulerDatabase, run, options) {
          const written = await update.call(this, run, options)
          updated(written, options?.preDispatch)
          if (change === "switch") activateAccountDatabase("approved-run-next")
          scheduler.stop()
          return written
        })
      jest.mocked(notifyTaskEvent).mockClear()
      const unsubscribe = subscribeToTaskExecutions(listener)
      try {
        await scheduler.runTaskNow(task.id, { onAccepted })
        expect(updated).toHaveBeenCalledWith(true, true)
        expect(onAccepted).not.toHaveBeenCalled()
        expect(listener).not.toHaveBeenCalled()
        expect(notifyTaskEvent).not.toHaveBeenCalled()
        expect(hooks.dispatchOnScheduledTaskStart).not.toHaveBeenCalled()
        expect(hooks.dispatchOnScheduledTaskError).not.toHaveBeenCalled()
        expect(executor).not.toHaveBeenCalled()
      } finally {
        unsubscribe()
        if (change === "switch") clearAccountDatabaseSelection()
      }
    }
  )

  it.each(["listener", "notification"])(
    "stops start announcements if the %s outlives its scheduler",
    async (phase) => {
      const { subscribeToTaskExecutions } = await import("./task-scheduler")
      const task = liveDraft({ notification: { ...draft().notification, onStart: true } })
      await schedulerDb.createTask(task)
      const onAccepted = jest.fn()
      const execute = jest.fn(async () => ({ success: true }))
      registerTaskExecutor("test", execute)
      const seen: string[] = []
      const unsubscribe = subscribeToTaskExecutions(({ execution }) => {
        seen.push(execution.status)
        if (phase === "listener") scheduler.stop()
      })
      if (phase === "notification") {
        const claim = SchedulerDatabase.prototype.claimStartNotification
        jest
          .spyOn(SchedulerDatabase.prototype, "claimStartNotification")
          .mockImplementationOnce(async function (this: SchedulerDatabase, id, admission) {
            const claimed = await claim.call(this, id, admission)
            scheduler.stop()
            return claimed
          })
      }
      jest.mocked(notifyTaskEvent).mockClear()
      try {
        await scheduler.runTaskNow(task.id, { onAccepted })
        expect(seen).toEqual(phase === "listener" ? ["running"] : [])
        expect(onAccepted).not.toHaveBeenCalled()
        expect(notifyTaskEvent).not.toHaveBeenCalled()
        expect(execute).not.toHaveBeenCalled()
      } finally {
        unsubscribe()
      }
    }
  )

  it.each(["cancel-previous", "manual"] as const)(
    "T005 counts only executor starts when %s interrupts a start notification",
    async (cancel) => {
      const task = liveDraft({
        config: { ...draft().config, overlapPolicy: "cancel-previous", maxRuns: 2 },
        notification: { onStart: true, onComplete: false, onError: false },
      })
      await schedulerDb.createTask(task)
      const executor = jest.fn(async () => ({ success: true }))
      registerTaskExecutor("test", executor)
      const notice = latch()
      const release = latch()
      jest.mocked(notifyTaskEvent).mockImplementationOnce(async () => {
        notice.release()
        await release.promise
      })
      const abort = jest.spyOn(AbortController.prototype, "abort")
      const first = scheduler.runTaskNow(task.id, { requestId: "held-notice" })
      let replacement: typeof first | undefined
      try {
        await notice.promise
        if (cancel === "cancel-previous") {
          replacement = scheduler.runTaskNow(task.id)
          await until(
            () => abort.mock.calls.some(([reason]) => reason === "overlap-cancelled"),
            "overlap cancellation"
          )
        } else {
          await scheduler.cancelExecution("manual-held-notice")
        }
      } finally {
        release.release()
      }
      const [cancelled, next] = await Promise.all([first, replacement])
      const calls = cancel === "cancel-previous" ? 1 : 0
      expect(executor).toHaveBeenCalledTimes(calls)
      if (calls) expect(next?.status).toBe("completed")
      expect(cancelled).toMatchObject({
        status: "cancelled",
        terminalReason: calls ? "overlap-cancelled" : "user-cancelled",
      })
      expect((await schedulerDb.getTask(task.id))?.runCount).toBe(calls)
    }
  )

  it.each(["superseded", "write-failed", "stop", "switch"] as const)(
    "T097 keeps the original admission through start delivery (%s)",
    async (outcome) => {
      const { activateAccountDatabase, clearAccountDatabaseSelection } =
        await import("@/lib/db/schema")
      const task = liveDraft({ notification: { onStart: true, onComplete: false, onError: false } })
      await schedulerDb.createTask(task)
      const hooks = trackHooks()
      const execute = jest.fn(async () => ({ success: true }))
      registerTaskExecutor("test", execute)
      const save = jest.fn()
      jest.mocked(notifyTaskEvent).mockImplementationOnce(async (_, execution) => {
        execution.delivery = {
          status: "failed",
          eventType: "start",
          updatedAt: Date.now(),
          channels: [],
        }
        if (outcome === "switch") activateAccountDatabase("start-delivery-next")
        if (outcome === "switch" || outcome === "stop") {
          scheduler.stop()
          return
        }
        const update = SchedulerDatabase.prototype.updateExecution
        jest
          .spyOn(SchedulerDatabase.prototype, "updateExecution")
          .mockImplementationOnce(async function (this: SchedulerDatabase, row, opts) {
            save(row.status, opts?.admissionId)
            if (row.status !== "running") return update.call(this, row, opts)
            if (outcome === "write-failed") throw new Error("start delivery unavailable")
            return false
          })
      })
      try {
        const run = await scheduler.runTaskNow(task.id)
        if (outcome === "superseded" || outcome === "write-failed") {
          expect(save).toHaveBeenCalledWith("running", expect.any(String))
        }
        const calls = outcome === "write-failed" ? 1 : 0
        expect(execute).toHaveBeenCalledTimes(calls)
        expect(hooks.dispatchOnScheduledTaskStart).toHaveBeenCalledTimes(calls)
        if (outcome === "write-failed") {
          expect(run?.status).toBe("completed")
          expect((await schedulerDb.getExecution(run!.id))?.delivery?.eventType).toBe("start")
        }
      } finally {
        if (outcome === "switch") clearAccountDatabaseSelection()
      }
    }
  )

  it.each([
    ["notification", false],
    ["notification", true],
    ["accepted", false],
    ["accepted", true],
    ["start-hook", false],
    ["start-hook", true],
    ["executor", false],
    ["executor", true],
  ] as const)(
    "T005 T097 account switch during %s only charges an invoked manual run (headless=%s)",
    async (phase, headless) => {
      const { activateAccountDatabase, clearAccountDatabaseSelection } =
        await import("@/lib/db/schema")
      const task = liveDraft({
        config: { ...draft().config, maxRuns: 1 },
        notification: { ...draft().notification, onStart: phase !== "accepted" },
      })
      await schedulerDb.createTask(task)
      const leave = () => {
        activateAccountDatabase("start-delivery-next")
        scheduler.stop()
      }
      if (phase === "start-hook")
        trackHooks().dispatchOnScheduledTaskStart.mockImplementationOnce(leave)
      const execute = jest.fn(async () => {
        if (phase === "executor") leave()
        return { success: true }
      })
      registerTaskExecutor("test", execute)
      if (phase !== "accepted")
        jest.mocked(notifyTaskEvent).mockImplementationOnce(async (_, execution) => {
          execution.delivery = {
            eventType: "start",
            status: "failed",
            updatedAt: Date.now(),
            channels: [],
          }
          if (phase === "notification") leave()
        })
      try {
        await scheduler.runTaskNow(task.id, {
          requestId: "cross-account",
          onAccepted: phase === "accepted" ? leave : undefined,
        })
      } finally {
        clearAccountDatabaseSelection()
      }
      if (headless) await getDb().scheduledTaskRuns.clear()
      const now = new Date(Date.now() + 300_000)
      expect(await schedulerDb.interruptStaleExecutions(now)).toBe(1)
      expect(await schedulerDb.interruptStaleExecutions(now)).toBe(0)
      const invoked = phase === "executor" ? 1 : 0
      expect(execute).toHaveBeenCalledTimes(invoked)
      expect(await schedulerDb.getTask(task.id)).toMatchObject({ runCount: invoked })
      expect((await schedulerDb.getExecution("manual-cross-account"))?.terminalReason).toBe(
        "interrupted-on-restart"
      )
    }
  )

  it("T005 T083 re-arms the one-shot when a peer's pending manual charge expires after boot", async () => {
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: fixtureNow })
    const slot = new Date(Date.now() + 3_600_000)
    const task = liveDraft({
      trigger: { type: "once", runAt: slot },
      nextRunAt: slot,
      config: { ...draft().config, maxRuns: 1 },
    })
    await schedulerDb.createTask(task)
    const pending: TaskExecution = {
      id: "peer-request",
      taskId: task.id,
      taskName: task.name,
      taskType: task.type,
      triggerSource: "remote",
      startedAt: new Date(),
      status: "running",
      logs: [],
      retryAttempt: 0,
    }
    const admission = { id: "peer:pending", task, limit: 1 }
    await schedulerDb.createExecution(pending, { preDispatch: true, admission })
    expect(await schedulerDb.markExecutionDispatched(pending, admission)).toBe("reserved")
    const clock = controlledTiming()
    const arm = jest.spyOn(clock.driver, "arm")
    const execute = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", execute)
    await restartScheduler(clock.driver)
    expect(await schedulerDb.getTask(task.id)).toMatchObject({
      runCount: 1,
      status: "active",
      nextRunAt: slot,
    })
    expect(arm).not.toHaveBeenCalled()
    jest.setSystemTime(+fixtureNow + 180_000)
    await sweep()
    expect(await schedulerDb.getTask(task.id)).toMatchObject({
      runCount: 0,
      status: "active",
      nextRunAt: slot,
    })
    expect(arm.mock.calls).toEqual([[task.id, +slot]])
    const lateRelease = await schedulerDb.mutateTask(
      task.id,
      (row) => ({ runCount: row.runCount - 1 }),
      { statsExecutionId: pending.id, statsAdmissionId: admission.id }
    )
    const lateCancellation = await schedulerDb.updateExecution(
      { ...pending, status: "cancelled", terminalReason: "user-cancelled" },
      { admissionId: admission.id }
    )
    expect({ lateRelease, lateCancellation }).toEqual({
      lateRelease: null,
      lateCancellation: false,
    })
    expect((await schedulerDb.getTask(task.id))?.runCount).toBe(0)
    expect((await schedulerDb.getExecution(pending.id))?.terminalReason).toBe(
      "interrupted-on-restart"
    )
    jest.setSystemTime(slot)
    await deliverScheduledSlot(task.id, slot)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(await schedulerDb.getTask(task.id)).toMatchObject({ runCount: 1, status: "expired" })
  })

  it.each(["complete", "failure", "throw"])(
    "does not publish a %s result to plugins after a notification replaced the task",
    async (outcome) => {
      const hooks = trackHooks()
      const task = liveDraft({
        config: { ...draft().config, maxRetries: 0 },
        notification: { onStart: false, onComplete: true, onError: true },
      })
      await schedulerDb.createTask(task)
      registerTaskExecutor("test", async () => {
        if (outcome === "throw") throw new Error("lost ownership")
        return { success: outcome === "complete", retryable: false }
      })
      jest.mocked(notifyTaskEvent).mockImplementationOnce(async () => {
        await schedulerDb.deleteTask(task.id)
        await schedulerDb.createTask({ ...task, name: "replacement" })
      })
      const run = await scheduler.runTaskNow(task.id)
      expect(await schedulerDb.getTask(task.id)).toMatchObject({ name: "replacement", runCount: 0 })
      expect(hooks.dispatchOnScheduledTaskStart).toHaveBeenCalledWith(task.id, run!.id)
      expect(hooks.dispatchOnScheduledTaskComplete).not.toHaveBeenCalled()
      expect(hooks.dispatchOnScheduledTaskError).not.toHaveBeenCalled()
    }
  )

  it("announces one failed plugin attempt when a retry was scheduled", async () => {
    const hooks = trackHooks()
    const task = liveDraft({
      config: { ...draft().config, maxRetries: 1, retryDelay: 60_000 },
    })
    await schedulerDb.createTask(task)
    registerTaskExecutor("test", async () => ({ success: false, error: "transient" }))
    const run = await scheduler.runTaskNow(task.id)
    expect(run?.terminalReason).toBe("retry-scheduled")
    expect(hooks.dispatchOnScheduledTaskStart).toHaveBeenCalledWith(task.id, run!.id)
    expect(hooks.dispatchOnScheduledTaskError).toHaveBeenCalledTimes(1)
    expect(hooks.dispatchOnScheduledTaskComplete).not.toHaveBeenCalled()
  })

  it.each([undefined, 1])(
    "does not signal a manual start after the notification replaced the owner (maxRuns=%s)",
    async (maxRuns) => {
      const hooks = trackHooks()
      const task = liveDraft({
        config: { ...draft().config, maxRuns },
        notification: { ...draft().notification, onStart: true },
      })
      await schedulerDb.createTask(task)
      const execute = jest.fn(async () => ({ success: true }))
      registerTaskExecutor("test", execute)
      jest.mocked(notifyTaskEvent).mockImplementationOnce(async () => {
        await schedulerDb.deleteTask(task.id)
        await schedulerDb.createTask({ ...task, name: "restored" })
      })
      await scheduler.runTaskNow(task.id)
      expect(await schedulerDb.getTask(task.id)).toMatchObject({ name: "restored", runCount: 0 })
      expect(execute).not.toHaveBeenCalled()
      expect(hooks.dispatchOnScheduledTaskStart).not.toHaveBeenCalled()
    }
  )

  it("settles on the plugin runtime that received the start", async () => {
    const first = trackHooks()
    const task = liveDraft()
    await schedulerDb.createTask(task)
    let second: ReturnType<typeof trackHooks> | undefined
    registerTaskExecutor("test", async () => {
      second = trackHooks()
      return { success: true }
    })
    const execution = await scheduler.runTaskNow(task.id)
    expect(first.dispatchOnScheduledTaskStart).toHaveBeenCalledWith(task.id, execution!.id)
    expect(first.dispatchOnScheduledTaskComplete).toHaveBeenCalledWith(
      task.id,
      execution!.id,
      expect.objectContaining({ success: true })
    )
    expect(second!.dispatchOnScheduledTaskComplete).not.toHaveBeenCalled()
  })

  it("does not send an unpaired completion if the plugin start hook could not run", async () => {
    const hooks = trackHooks()
    hooks.dispatchOnScheduledTaskStart.mockImplementationOnce(() => {
      throw new Error("plugin hooks unavailable")
    })
    const task = liveDraft()
    await schedulerDb.createTask(task)
    registerTaskExecutor("test", async () => ({ success: true }))
    expect((await scheduler.runTaskNow(task.id))?.status).toBe("completed")
    expect(hooks.dispatchOnScheduledTaskComplete).not.toHaveBeenCalled()
    expect(hooks.dispatchOnScheduledTaskError).not.toHaveBeenCalled()
  })

  it.each(["complete", "failed", "thrown"])(
    "keeps the %s receipt without sending a notification if stopped while recording it",
    async (outcome) => {
      const task = liveDraft({ notification: { onStart: false, onComplete: true, onError: true } })
      await schedulerDb.createTask(task)
      registerTaskExecutor("test", async () => {
        if (outcome === "thrown") throw new Error("executor failed")
        return { success: outcome === "complete" }
      })
      jest.mocked(notifyTaskEvent).mockClear()
      const stats = holdCall("mutateTask", "updateTaskStats")
      const run = scheduler.runTaskNow(task.id)
      try {
        await stats.entered
        scheduler.stop()
      } finally {
        stats.release()
      }
      const receipt = await run
      expect(await schedulerDb.getExecution(receipt!.id)).toMatchObject({
        status: outcome === "complete" ? "completed" : "failed",
      })
      expect(notifyTaskEvent).not.toHaveBeenCalled()
    }
  )

  it.each(["complete", "failed", "thrown"])(
    "does not announce a %s result after the scheduler stops",
    async (outcome) => {
      const hooks = trackHooks()
      const task = liveDraft({ notification: { onStart: false, onComplete: true, onError: true } })
      await schedulerDb.createTask(task)
      registerTaskExecutor("test", async () => {
        if (outcome === "thrown") {
          scheduler.stop()
          throw new Error("interrupted")
        }
        return { success: outcome === "complete" }
      })
      if (outcome !== "thrown")
        jest.mocked(notifyTaskEvent).mockImplementationOnce(async () => scheduler.stop())
      const execution = await scheduler.runTaskNow(task.id)
      expect(hooks.dispatchOnScheduledTaskStart).toHaveBeenCalledWith(task.id, execution!.id)
      expect(hooks.dispatchOnScheduledTaskComplete).not.toHaveBeenCalled()
      expect(hooks.dispatchOnScheduledTaskError).not.toHaveBeenCalled()
    }
  )
})

describe("T066 uses the same recurring cursor on every activation path", () => {
  const start = Date.parse("2030-04-20T10:00:00Z")
  const hour = 3_600_000
  const at = (minutes: number) => new Date(start + minutes * 60_000)
  const interval = { type: "interval" as const, intervalMs: hour }
  const moved = { ...interval, nextRunOverride: { runAt: at(90), replacesSlot: at(60) } }

  beforeEach(() => {
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: start })
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  it("arms an explicit override first at creation", async () => {
    const created = await scheduler.createTask({ ...timingInput(), trigger: moved })
    expect(created.nextRunAt).toEqual(at(90))
    expect((await schedulerDb.getTask(created.id))?.nextRunAt).toEqual(at(90))
  })

  it.each([false, true])(
    "does not restore a skipped slot after pause, roundtrip %p",
    async (roundtrip) => {
      const task = await scheduler.createTask({ ...timingInput(), trigger: interval })
      jest.setSystemTime(at(5))
      expect((await scheduler.skipNextOccurrence(task.id))?.nextRunAt).toEqual(at(120))
      expect(await scheduler.pauseTask(task.id)).toBe(true)
      if (roundtrip) {
        const copy = await scheduler.exportTasks()
        expect((await scheduler.importTasks(copy, "replace")).imported).toBe(1)
      }
      jest.setSystemTime(at(15))
      expect(await scheduler.resumeTask(task.id)).toBe(true)
      expect((await schedulerDb.getTask(task.id))?.nextRunAt).toEqual(at(120))
    }
  )

  it.each(["active", "paused"] as const)(
    "does not lose a skipped interval when ownership returns as %s",
    async (status) => {
      const task = await scheduler.createTask({ ...timingInput(), trigger: interval })
      jest.setSystemTime(at(5))
      await scheduler.skipNextOccurrence(task.id)
      const owner = remoteOwner(task.id)
      await scheduler.setTaskOwner(task.id, owner)
      await scheduler.setTaskOwner(task.id, owner)
      jest.setSystemTime(at(15))
      await scheduler.setTaskOwner(task.id, undefined, { status })
      if (status === "paused") await scheduler.resumeTask(task.id)
      expect((await schedulerDb.getTask(task.id))?.nextRunAt).toEqual(at(120))
    }
  )

  it("does not reinstate a skipped interval when only its jitter changes", async () => {
    const task = await scheduler.createTask({ ...timingInput(), trigger: interval })
    jest.setSystemTime(at(5))
    await scheduler.skipNextOccurrence(task.id)
    await scheduler.pauseTask(task.id)
    await scheduler.updateTask(task.id, { trigger: { jitterMs: 1_000 } })
    await scheduler.resumeTask(task.id)
    expect((await schedulerDb.getTask(task.id))?.nextRunAt).toEqual(at(120))
  })

  it("skipping the last representable occurrence cannot revive it on resume", async () => {
    const task = await scheduler.createTask({
      ...timingInput(),
      trigger: { ...interval, intervalMs: 5_000_000_000_000_000 },
    })
    expect(task.nextRunAt).toBeDefined()
    const skipped = await scheduler.skipNextOccurrence(task.id)
    expect(skipped?.nextRunAt).toBeUndefined()
    expect(skipped?.status).toBe("expired")
    expect(await scheduler.resumeTask(task.id)).toBe(false)
    expect((await schedulerDb.getTask(task.id))?.nextRunAt).toBeUndefined()
  })

  it.each([0, 900])(
    "treats an override at +%i ms and a regular instant in the same second as one occurrence",
    async (ms) => {
      jest.setSystemTime(start + 750)
      const task = await scheduler.createTask({ ...timingInput(), trigger: interval })
      const override = new Date(+at(120) + ms)
      const updated = await scheduler.rescheduleNextOccurrence(task.id, override)
      const { projectTaskFireTimes } = await import("./upcoming-occurrences")
      const { latestElapsedSlot } = await import("./occurrence")
      const projection = projectTaskFireTimes(updated!, 2, at(5))
      const wake = latestElapsedSlot({
        trigger: updated!.trigger,
        nextRunAt: updated!.nextRunAt,
        now: at(121),
      })
      const remaining = await scheduler.skipNextOccurrence(task.id)
      const next = new Date(+at(180) + 750)
      expect({ projection, wake, afterSkip: remaining?.nextRunAt }).toEqual({
        projection: [override, next],
        wake: override,
        afterSkip: next,
      })
    }
  )

  it("charges the moved second once and executes the next distinct slot with the final run", async () => {
    jest.setSystemTime(start + 750)
    const input = timingInput()
    const task = await scheduler.createTask({
      ...input,
      trigger: interval,
      config: { ...input.config, maxRuns: 2 },
    })
    const first = at(120)
    const next = new Date(+at(180) + 750)
    await scheduler.rescheduleNextOccurrence(task.id, first)
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", executor)
    jest.setSystemTime(first)
    await deliverScheduledSlot(task.id, first)
    expect(await schedulerDb.getTask(task.id)).toMatchObject({
      runCount: 1,
      status: "active",
      nextRunAt: next,
    })
    jest.setSystemTime(next)
    await deliverScheduledSlot(task.id, next)
    expect(executor).toHaveBeenCalledTimes(2)
    expect(await schedulerDb.getTask(task.id)).toMatchObject({ runCount: 2, status: "expired" })
    const runs = await schedulerDb.getTaskExecutions(task.id)
    expect(runs).toHaveLength(2)
    expect(new Set(runs.map((run) => run.id)).size).toBe(2)
    expect(runs.map((run) => run.scheduledFor)).toEqual(expect.arrayContaining([first, next]))
  })

  it.each([false, true])(
    "expires the final representable interval occurrence, moved %p",
    async (move) => {
      const task = await scheduler.createTask({
        ...timingInput(),
        trigger: { ...interval, intervalMs: 5_000_000_000_000_000 },
      })
      const executor = jest.fn(async () => ({ success: true }))
      registerTaskExecutor("test", executor)
      const slot = move ? at(60) : task.nextRunAt!
      if (move) await scheduler.rescheduleNextOccurrence(task.id, slot)
      jest.setSystemTime(slot)
      await deliverScheduledSlot(task.id, slot)
      expect(executor).toHaveBeenCalledTimes(1)
      expect(await schedulerDb.getTask(task.id)).toMatchObject({ runCount: 1, status: "expired" })
    }
  )

  it.each(["resume", "take-back", "import", "missed"] as const)(
    "never restores an elapsed early replacement of the last interval on %s",
    async (path) => {
      const input = timingInput()
      const task = await scheduler.createTask({
        ...input,
        trigger: { ...interval, intervalMs: 5_000_000_000_000_000 },
        config: { ...input.config, missedRunPolicy: "skip", catchupWindowMs: 60_000 },
      })
      await scheduler.rescheduleNextOccurrence(task.id, at(60))
      if (path === "resume") await scheduler.pauseTask(task.id)
      if (path === "take-back") await scheduler.setTaskOwner(task.id, remoteOwner(task.id))
      const copy = await scheduler.exportTasks()
      jest.setSystemTime(at(120))
      if (path === "resume") await scheduler.resumeTask(task.id)
      if (path === "take-back")
        await scheduler.setTaskOwner(task.id, undefined, { status: "active" })
      if (path === "import")
        expect(await scheduler.importTasks(copy, "replace")).toMatchObject({
          imported: 1,
          errors: [],
        })
      if (path === "missed") await deliverScheduledSlot(task.id, at(60))
      const row = await schedulerDb.getTask(task.id)
      expect(row?.status).toBe("expired")
      expect(row?.nextRunAt).toBeUndefined()
      expect(row?.trigger.nextRunOverride).toBeUndefined()
      expect(row?.runCount).toBe(0)
    }
  )

  it("rejects moving a new slot into the second already consumed by its predecessor", async () => {
    jest.setSystemTime(start + 100)
    const input = timingInput()
    const task = await scheduler.createTask({
      ...input,
      trigger: interval,
      config: { ...input.config, maxRuns: 2 },
    })
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", executor)
    jest.setSystemTime(task.nextRunAt!)
    await deliverScheduledSlot(task.id, task.nextRunAt!)
    jest.setSystemTime(+at(60) + 200)
    const reused = new Date(+at(60) + 900)
    await expect(scheduler.rescheduleNextOccurrence(task.id, reused)).rejects.toThrow(/future/)
    const remaining = new Date(+at(120) + 100)
    expect(await schedulerDb.getTask(task.id)).toMatchObject({
      runCount: 1,
      status: "active",
      nextRunAt: remaining,
    })
    jest.setSystemTime(remaining)
    await deliverScheduledSlot(task.id, remaining)
    expect(executor).toHaveBeenCalledTimes(2)
    expect(await schedulerDb.getTask(task.id)).toMatchObject({ runCount: 2, status: "expired" })
  })

  it.each(["active", "paused"] as const)(
    "adopts the current host's skipped slot on %s take-back without overwriting later local edits",
    async (status) => {
      const task = await scheduler.createTask({ ...timingInput(), trigger: interval })
      await scheduler.setTaskOwner(task.id, remoteOwner(task.id))
      jest.setSystemTime(at(15))
      const timing = { trigger: interval, nextRunAt: at(120), intervalAnchorMs: start }
      const takeBackOperationId = "owner-restored"
      const restored = await scheduler.setTaskOwner(task.id, undefined, {
        status,
        takeBackOperationId,
        timing,
      })
      expect(restored?.nextRunAt).toEqual(at(120))
      if (status === "paused") await scheduler.resumeTask(task.id)
      await scheduler.skipNextOccurrence(task.id)
      await scheduler.setTaskOwner(task.id, undefined, { takeBackOperationId, timing })
      expect((await schedulerDb.getTask(task.id))?.nextRunAt).toEqual(at(180))
    }
  )

  it.each(["move", "consumed", "once"] as const)(
    "restores the live owner's %s timing exactly once",
    async (state) => {
      const once = { type: "once" as const, runAt: at(60) }
      const task = await scheduler.createTask({
        ...timingInput(),
        trigger: state === "once" ? once : interval,
      })
      if (state === "consumed") await scheduler.rescheduleNextOccurrence(task.id, at(10))
      await scheduler.setTaskOwner(task.id, remoteOwner(task.id))
      jest.setSystemTime(at(15))
      const nextRunAt = state === "consumed" ? at(120) : at(90)
      const trigger =
        state === "consumed" ? interval : state === "move" ? moved : { ...once, runAt: nextRunAt }
      const restored = await scheduler.setTaskOwner(task.id, undefined, {
        status: "active",
        timing: { trigger, nextRunAt, ...(state !== "once" && { intervalAnchorMs: start }) },
      })
      expect(restored?.nextRunAt).toEqual(nextRunAt)
      expect(restored?.trigger.nextRunOverride).toEqual(
        state === "move" ? moved.nextRunOverride : undefined
      )
      if (state === "once") expect(restored?.trigger.runAt).toEqual(at(90))
    }
  )

  it("keeps the moved first slot when ownership returns before it fires", async () => {
    const task = await scheduler.createTask({ ...timingInput(), trigger: interval })
    await scheduler.rescheduleNextOccurrence(task.id, at(90))
    await scheduler.setTaskOwner(task.id, remoteOwner(task.id))
    jest.setSystemTime(at(15))
    const restored = await scheduler.setTaskOwner(task.id, undefined, { status: "active" })
    expect(restored?.nextRunAt).toEqual(at(90))
  })

  it("does not restore the replaced instant when the moved one elapsed while paused", async () => {
    const task = await scheduler.createTask({ ...timingInput(), trigger: interval })
    await scheduler.rescheduleNextOccurrence(task.id, at(20))
    await scheduler.pauseTask(task.id)
    jest.setSystemTime(at(30))
    expect(await scheduler.resumeTask(task.id)).toBe(true)
    const row = await schedulerDb.getTask(task.id)
    expect(row?.trigger.nextRunOverride).toBeUndefined()
    expect(row?.nextRunAt).toEqual(at(120))
  })

  it.each([90, 105])(
    "uses the imported interval phase after moving the next run to minute %i, skipping or jumping past missed slots",
    async (minutes) => {
      const row = liveDraft({
        trigger: { ...interval, nextRunOverride: { runAt: at(90) } },
        intervalAnchorMs: start,
        nextRunAt: at(90),
        config: { ...draft().config, missedRunPolicy: "skip" },
      })
      await schedulerDb.createTask(row)
      const copy = await scheduler.exportTasks()
      expect((await scheduler.importTasks(copy, "replace")).imported).toBe(1)
      if (minutes !== 90) {
        jest.setSystemTime(at(5))
        await scheduler.rescheduleNextOccurrence(row.id, at(minutes))
      }
      const restored = (await schedulerDb.getTask(row.id))!
      const { projectTaskFireTimes } = await import("./upcoming-occurrences")
      const projection = projectTaskFireTimes(restored, 3, at(5))
      const missed = (
        scheduler as unknown as {
          collectMissedRunSlots(task: ScheduledTask, now: Date): { nextFutureSlot?: Date }
        }
      ).collectMissedRunSlots(restored, at(185))
      const skipped = await scheduler.skipNextOccurrence(row.id)
      expect({
        projection,
        afterJump: missed.nextFutureSlot,
        afterSkip: skipped?.nextRunAt,
      }).toEqual({
        projection: [at(minutes), at(120), at(180)],
        afterJump: at(240),
        afterSkip: at(120),
      })
    }
  )
})

it.each(["run-now", "remote"] as const)(
  "T130 concurrent %s requests cannot spend the same last run",
  async (triggerSource) => {
    const task = liveDraft({
      config: { ...draft().config, overlapPolicy: "allow", maxRuns: 1 },
    })
    await schedulerDb.createTask(task)
    const release = latch()
    const executor = jest
      .fn(async () => ({ success: true }))
      .mockImplementationOnce(async () => {
        await release.promise
        return { success: true }
      })
    registerTaskExecutor("test", executor)
    const reviewed = { triggerSource, expectedManualException: null }
    const first = scheduler.runTaskNow(task.id, { ...reviewed, requestId: "first" })
    try {
      await until(() => executor.mock.calls.length > 0, "first dispatch")
      const second = await scheduler.runTaskNow(task.id, { ...reviewed, requestId: "second" })
      expect(second).toBeNull()
    } finally {
      release.release()
      await first
    }
    expect(executor).toHaveBeenCalledTimes(1)
    expect(await schedulerDb.getTask(task.id)).toMatchObject({ runCount: 1 })
  }
)

it.each([true, false])(
  "T005 a held manual reservation cannot lose a due one-shot (cancelled=%s)",
  async (cancelled) => {
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: fixtureNow })
    const slot = new Date(+fixtureNow + 60_000)
    const task = liveDraft({
      trigger: { type: "once", runAt: slot },
      nextRunAt: slot,
      config: { ...draft().config, maxRuns: 1 },
      notification: { ...draft().notification, onStart: true },
    })
    await schedulerDb.createTask(task)
    const clock = controlledTiming()
    const arm = jest.spyOn(clock.driver, "arm")
    const execute = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", execute)
    await restartScheduler(clock.driver)
    const entered = latch(),
      release = latch()
    jest.mocked(notifyTaskEvent).mockImplementationOnce(async () => {
      entered.release()
      await release.promise
    })
    const manual = scheduler.runTaskNow(task.id, {
      requestId: "budget-holder",
      expectedManualException: null,
    })
    try {
      await entered.promise
      arm.mockClear()
      jest.setSystemTime(slot)
      await deliverScheduledSlot(task.id, slot)
      expect(execute).not.toHaveBeenCalled()
      await sweep()
      expect(await schedulerDb.getTask(task.id)).toMatchObject({
        status: "active",
        nextRunAt: slot,
        runCount: 1,
      })
      if (cancelled) await scheduler.cancelExecution("manual-budget-holder", task.id)
    } finally {
      release.release()
      await manual
    }
    expect((await manual)?.status).toBe(cancelled ? "cancelled" : "completed")
    if (cancelled) {
      await sweep()
      expect(await schedulerDb.getTask(task.id)).toMatchObject({
        status: "active",
        nextRunAt: slot,
        runCount: 0,
      })
      expect(arm).toHaveBeenCalledWith(task.id, +slot)
      await deliverScheduledSlot(task.id, slot)
    }
    expect(execute).toHaveBeenCalledTimes(1)
    expect(await schedulerDb.getTask(task.id)).toMatchObject({
      status: "expired",
      runCount: 1,
      successCount: 1,
    })
  }
)

it("T005 a peer pause during the manual start notice withdraws the unstarted executor", async () => {
  const task = liveDraft({ notification: { ...draft().notification, onStart: true } })
  await schedulerDb.createTask(task)
  const peer = createTaskScheduler(timing())
  await peer.initialize()
  const executor = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", executor)
  const notice = latch()
  const release = latch()
  jest.mocked(notifyTaskEvent).mockImplementationOnce(async () => {
    notice.release()
    await release.promise
  })
  const running = scheduler.runTaskNow(task.id, { requestId: "before-peer-pause" })
  try {
    await notice.promise
    expect(await peer.pauseTask(task.id)).toBe(true)
  } finally {
    release.release()
    peer.stop()
    await running
  }
  expect(executor).not.toHaveBeenCalled()
  expect(await running).toMatchObject({ status: "cancelled" })
  expect(await schedulerDb.getTask(task.id)).toMatchObject({ status: "paused", runCount: 0 })
})

it.each([0, 1])(
  "T005 a restore during manual notification cannot refund %i previous runs",
  async (runCount) => {
    const task = liveDraft({
      runCount,
      config: { ...draft().config, maxRuns: runCount + 1 },
      notification: { ...draft().notification, onStart: true },
    })
    await schedulerDb.createTask(task)
    const execute = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", execute)
    const backup = await getDb().scheduledTasks.get(task.id)
    jest.mocked(notifyTaskEvent).mockImplementationOnce(async () => {
      await getDb().scheduledTasks.put({
        ...backup!,
        definitionRevision: "restored",
        status: "paused",
      })
    })
    await scheduler.runTaskNow(task.id)
    expect(execute).not.toHaveBeenCalled()
    expect(await schedulerDb.getTask(task.id)).toMatchObject({ runCount, status: "paused" })
  }
)

it.each(["edit", "replace", "read failure"] as const)(
  "T005 unstarted manual dispatch after a peer %s cannot spend or transfer a run",
  async (change) => {
    const task = liveDraft({
      config: { ...draft().config, maxRuns: 1, maxRetries: 1, retryDelay: 1_000 },
      notification: { ...draft().notification, onStart: true },
    })
    await schedulerDb.createTask(task)
    const execute = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", execute)
    jest.mocked(notifyTaskEvent).mockImplementationOnce(async () => {
      if (change === "edit") {
        await schedulerDb.mutateTask(task.id, () => ({ payload: { message: "peer edit" } }))
      } else if (change === "replace") {
        await schedulerDb.deleteTask(task.id)
        await schedulerDb.createTask({ ...task, name: "other", runCount: 1 })
      } else {
        jest
          .spyOn(SchedulerDatabase.prototype, "confirmManualStart")
          .mockRejectedValueOnce(new Error("read failed"))
      }
    })
    const run = await scheduler.runTaskNow(task.id)
    expect(execute).not.toHaveBeenCalled()
    expect(await schedulerDb.getTask(task.id)).toMatchObject({
      runCount: change === "replace" ? 1 : 0,
      successCount: 0,
      failureCount: 0,
    })
    if (change === "read failure") {
      expect(run?.status).toBe("failed")
      expect(run?.terminalReason).not.toBe("retry-scheduled")
      expect(await rawPendingStarts(task.id)).toBeUndefined()
    } else if (change === "edit") {
      expect(run?.status).toBe("cancelled")
      expect(await scheduler.runTaskNow(task.id, { expectedManualException: null })).toMatchObject({
        status: "completed",
      })
    }
  }
)

it.each(["remote", "run-now"] as const)(
  "T130 queued %s cannot announce an unapproved second run after reaching the limit",
  async (triggerSource) => {
    mockPolicy.maxConcurrentExecutions = 1
    await restartScheduler()
    const busy = await scheduler.createTask(liveDraft({ id: "busy" }))
    const waiting = await scheduler.createTask(
      liveDraft({
        id: "waiting",
        status: "paused",
        nextRunAt: undefined,
        config: { ...draft().config, maxRuns: 1, overlapPolicy: "queue-all" },
        notification: { ...draft().notification, onStart: true },
      })
    )
    const hold = latch(),
      entered = latch()
    const calls: string[] = []
    registerTaskExecutor("test", async (task, run) => {
      if (task.id === busy.id) {
        entered.release()
        await hold.promise
      } else calls.push(run.id)
      return { success: true }
    })
    const running = scheduler.runTaskNow(busy.id)
    try {
      await entered.promise
      const options = { triggerSource, expectedManualException: null }
      const first = await scheduler.runTaskNow(waiting.id, { ...options, requestId: "queued-one" })
      const second = await scheduler.runTaskNow(waiting.id, { ...options, requestId: "queued-two" })
      expect([first?.status, second?.status]).toEqual(["pending", "pending"])
      const notify = jest.mocked(notifyTaskEvent)
      notify.mockClear()
      hold.release()
      await running
      await until(
        async () => Boolean((await schedulerDb.getExecution(second!.id))?.completedAt),
        "second queue receipt"
      )
      expect(await schedulerDb.getExecution(second!.id)).toMatchObject({
        status: "skipped",
        terminalReason: "max-runs-reached",
      })
      expect(calls).toEqual([first!.id])
      expect(
        notify.mock.calls.filter(([, , event]) => event === "start").map(([, run]) => run.id)
      ).toEqual([first!.id])
      expect(await schedulerDb.getTask(waiting.id)).toMatchObject({ status: "paused", runCount: 1 })
      expect(await rawPendingStarts(waiting.id)).toBeUndefined()
    } finally {
      hold.release()
      await running
    }
  }
)

it.each([
  ["local", "veto"],
  ["peer", "veto"],
  ["local", "approve"],
  ["peer", "approve"],
  ["local", "edited"],
  ["peer", "edited"],
] as const)("T129 %s replacement waits for plugin approval (%s)", async (host, decision) => {
  await withSchedulingPair(async (peer) => {
    const task = await scheduler.createTask(
      liveDraft({
        config: { ...draft().config, overlapPolicy: "cancel-previous" },
      })
    )
    const release = latch()
    const started = latch()
    const signals: AbortSignal[] = []
    registerTaskExecutor("test", async (_task, _run, signal) => {
      signals.push(signal)
      if (signals.length === 1) {
        signal.addEventListener("abort", release.release, { once: true })
        started.release()
        await release.promise
      }
      return { success: true }
    })
    const active = (host === "peer" ? peer : scheduler).runTaskNow(task.id, { requestId: "active" })
    try {
      await started.promise
      let cancelledOnEntry: boolean | undefined
      const approve = jest.fn(async () => {
        cancelledOnEntry = signals[0].aborted
        if (decision === "edited")
          await schedulerDb.mutateTask(task.id, () => ({ payload: { edited: true } }))
        return decision !== "veto"
      })
      mockPreRunGate = approve
      const next = await scheduler.runTaskNow(task.id, { requestId: "replacement" })
      expect(approve).toHaveBeenCalledTimes(1)
      expect(cancelledOnEntry).toBe(false)
      expect(signals[0].aborted).toBe(decision === "approve")
      expect(signals).toHaveLength(decision === "approve" ? 2 : 1)
      if (decision === "veto")
        expect(next).toMatchObject({ status: "skipped", terminalReason: "plugin-vetoed" })
      if (decision === "approve") expect(next?.status).toBe("completed")
    } finally {
      release.release()
      await active
    }
    if (decision === "veto") expect((await active)?.status).toBe("completed")
  })
})

it.each(["createExclusiveExecution", "markExecutionDispatched"] as const)(
  "T129 an in-flight dispatch owns the final run during %s",
  async (stage) => {
    const task = liveDraft({
      config: { ...draft().config, maxRuns: 1, overlapPolicy: "cancel-previous" },
    })
    await schedulerDb.createTask(task)
    const db = SchedulerDatabase.prototype
    const commit = holdCall(stage, "startTask")
    const running = latch(),
      finish = latch()
    let signal: AbortSignal | undefined
    registerTaskExecutor("test", async (_task, _run, abort) => {
      signal = abort
      running.release()
      abort.addEventListener("abort", finish.release, { once: true })
      await finish.promise
      return { success: true }
    })
    const first = scheduler.runTaskNow(task.id, { requestId: "first" })
    try {
      await commit.entered
      const read = db.getReplacementTargets
      jest.spyOn(db, "getReplacementTargets").mockImplementationOnce(async function (
        this: SchedulerDatabase,
        ...args
      ) {
        const targets = await read.apply(this, args)
        commit.release()
        await running.promise
        return targets
      })
      const second = await scheduler.runTaskNow(task.id, { triggerSource: "dependency" })
      expect(signal?.aborted).toBe(false)
      expect(second).toMatchObject({ status: "skipped", terminalReason: "overlap-skipped" })
    } finally {
      commit.release()
      finish.release()
      await first
    }
    expect((await first)?.status).toBe("completed")
    expect(await schedulerDb.getTask(task.id)).toMatchObject({ runCount: 1, successCount: 1 })
  }
)

it.each(["endAt", "maxRuns"] as const)(
  "T129 a replacement refused by %s must leave the current executor running",
  async (bound) => {
    const now = Date.now()
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now })
    const task = liveDraft({
      config: {
        ...draft().config,
        maxRuns: bound === "maxRuns" ? 1 : undefined,
        overlapPolicy: "cancel-previous",
      },
      endAt: bound === "endAt" ? new Date(now + 100) : undefined,
      notification: { ...draft().notification, onStart: true },
    })
    await schedulerDb.createTask(task)
    const release = latch()
    const signals: AbortSignal[] = []
    registerTaskExecutor("test", async (_row, _run, signal) => {
      signals.push(signal)
      signal.addEventListener("abort", release.release, { once: true })
      if (signals.length === 1) await release.promise
      return { success: true }
    })
    const active = scheduler.runTaskNow(task.id)
    try {
      await until(() => !!signals.length, "active manual")
      const notify = jest.mocked(notifyTaskEvent)
      notify.mockClear()
      const db = SchedulerDatabase.prototype
      const read = db.getReplacementTargets
      jest.spyOn(db, "getReplacementTargets").mockImplementationOnce(async function (
        this: SchedulerDatabase,
        ...args
      ) {
        const result = await read.apply(this, args)
        jest.setSystemTime(now + 100)
        return result
      })
      const next = await scheduler.runTaskNow(task.id, { triggerSource: "dependency" })
      expect(signals[0].aborted).toBe(false)
      expect(signals).toHaveLength(1)
      expect(notify.mock.calls.filter(([, , event]) => event === "start")).toHaveLength(0)
      expect(next).toMatchObject({
        status: "skipped",
        terminalReason: bound === "endAt" ? "ended" : "max-runs-reached",
      })
    } finally {
      release.release()
      await active
    }
    expect((await active)?.status).toBe("completed")
  }
)

describe("T130 manual approval is valid at admission", () => {
  const endAt = new Date("2030-12-31T09:00:00Z")
  beforeEach(() => {
    jest.useFakeTimers({ ...FAKE_DATE_ONLY, now: +endAt - 1 })
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  it.each(["lookup", "reserve", "commit", "budget", "once"] as const)(
    "does not dispatch a run that became exceptional during %s",
    async (stage) => {
      jest.mocked(notifyTaskEvent).mockClear()
      const task = liveDraft({
        status: "paused",
        notification: { ...draft().notification, onStart: true },
        nextRunAt: undefined,
        ...(stage === "once"
          ? { trigger: { type: "once" as const, runAt: endAt } }
          : stage === "budget"
            ? { config: { ...draft().config, maxRuns: 1 }, runCount: 0 }
            : { endAt }),
      })
      await schedulerDb.createTask(task)
      const executor = jest.fn(async () => ({ success: true }))
      registerTaskExecutor("test", executor)
      const db = SchedulerDatabase.prototype
      if (stage === "lookup") {
        const load = db.getTask
        jest.spyOn(db, "getTask").mockImplementationOnce(async function (
          this: SchedulerDatabase,
          ...args
        ) {
          const result = await load.apply(this, args)
          jest.setSystemTime(endAt)
          return result
        })
      } else if (stage === "reserve") {
        const create = db.createExclusiveExecution
        jest.spyOn(db, "createExclusiveExecution").mockImplementationOnce(function (
          this: SchedulerDatabase,
          ...args
        ) {
          jest.setSystemTime(endAt)
          return create.apply(this, args)
        })
      } else {
        const mark = db.markExecutionDispatched
        jest.spyOn(db, "markExecutionDispatched").mockImplementationOnce(async function (
          this: SchedulerDatabase,
          ...args
        ) {
          if (stage === "budget") await schedulerDb.mutateTask(task.id, () => ({ runCount: 1 }))
          else jest.setSystemTime(endAt)
          return mark.apply(this, args)
        })
      }
      const onAccepted = jest.fn()
      const reviewed = {
        expectedManualException: null,
        expectedNextRunAt: null,
        onAccepted,
        requestId: "deadline",
      }
      const result = await scheduler.runTaskNow(task.id, reviewed)
      expect(executor).not.toHaveBeenCalled()
      expect(result).toBeNull()
      expect(notifyTaskEvent).not.toHaveBeenCalled()
      expect(onAccepted).not.toHaveBeenCalled()
      if (stage !== "lookup" && stage !== "reserve") {
        expect(await schedulerDb.getExecution("manual-deadline")).toMatchObject({
          status: "skipped",
          terminalReason: "manual-review-changed",
        })
        expect(await scheduler.runTaskNow(task.id, reviewed)).toBeNull()
        expect(onAccepted).not.toHaveBeenCalled()
      }
      expect((await schedulerDb.getTask(task.id))?.runCount).toBe(
        stage === "budget" ? 1 : task.runCount
      )
    }
  )

  it.each(["queue-one", "cancel-previous"] as const)(
    "does not displace an admitted run when approval expires during %s admission",
    async (overlapPolicy) => {
      const task = liveDraft({
        status: "paused",
        nextRunAt: undefined,
        endAt,
        config: { ...draft().config, overlapPolicy },
      })
      await schedulerDb.createTask(task)
      const release = latch()
      let signal: AbortSignal | undefined
      const executor = jest.fn(
        async (_task: ScheduledTask, _run: TaskExecution, abort: AbortSignal) => {
          signal ??= abort
          abort.addEventListener("abort", release.release, { once: true })
          await release.promise
          return { success: true }
        }
      )
      registerTaskExecutor("test", executor)
      const active = scheduler.runTaskNow(task.id)
      const db = SchedulerDatabase.prototype
      try {
        await until(() => !!signal, "existing execution admitted")
        const pending =
          overlapPolicy === "queue-one"
            ? await scheduler.runTaskNow(task.id, { requestId: "approved-waiter" })
            : undefined
        if (overlapPolicy === "queue-one") {
          expect(pending?.status).toBe("pending")
          const record = db.recordBufferedStart
          jest.spyOn(db, "recordBufferedStart").mockImplementationOnce(function (
            this: SchedulerDatabase,
            ...args
          ) {
            jest.setSystemTime(endAt)
            return record.apply(this, args)
          })
        } else {
          const read = db.getReplacementTargets
          jest.spyOn(db, "getReplacementTargets").mockImplementationOnce(async function (
            this: SchedulerDatabase,
            ...args
          ) {
            const rows = await read.apply(this, args)
            jest.setSystemTime(endAt)
            return rows
          })
        }
        const next = await scheduler.runTaskNow(task.id, {
          expectedManualException: null,
          expectedNextRunAt: null,
          requestId: "stale-replacement",
        })
        expect(signal?.aborted).toBe(false)
        expect(next).toBeNull()
        expect(await schedulerDb.getExecution("manual-stale-replacement")).toBeNull()
        expect(executor).toHaveBeenCalledTimes(1)
        if (pending)
          expect(await schedulerDb.getExecution(pending.id)).toMatchObject({ status: "pending" })
        release.release()
        expect((await active)?.status).toBe("completed")
        if (pending) {
          await until(
            async () => (await schedulerDb.getExecution(pending.id))?.status === "completed",
            "approved waiter executed once"
          )
          expect(executor).toHaveBeenCalledTimes(2)
        }
      } finally {
        release.release()
        await active
      }
    }
  )

  it.each([
    ["full", "pending"],
    ["full", "running"],
    ["compact", "pending"],
    ["compact", "running"],
  ] as const)(
    "T062/T130 never acknowledges a crashed %s %s admission on replay",
    async (history, status) => {
      const task = liveDraft()
      const execute = jest.fn(async () => ({ success: true }))
      registerTaskExecutor("test", execute)
      await schedulerDb.createTask(task)
      const runId = "manual-abandoned"
      await schedulerDb.createExecution(
        {
          id: runId,
          taskId: task.id,
          taskName: task.name,
          taskType: task.type,
          status,
          triggerSource: "run-now",
          runRevision: "initial",
          retryAttempt: 0,
          startedAt: new Date(),
          logs: [],
        },
        { preDispatch: true }
      )
      if (history === "compact") await getDb().scheduledTaskRuns.delete(runId)
      const accepted = jest.fn()
      const replay = await scheduler.runTaskNow(task.id, {
        requestId: "abandoned",
        onAccepted: accepted,
      })
      expect(execute).not.toHaveBeenCalled()
      expect(accepted).not.toHaveBeenCalled()
      expect(await schedulerDb.getExecution(runId)).toMatchObject({
        status,
        runRevision: "initial",
      })
      expect(replay).toBeNull()
    }
  )

  it.each(["retry", "paired", "list"] as const)(
    "T062/T130 keeps an uncommitted execution out of a successful %s acknowledgement",
    async (via) => {
      const { requestRunReceipt } = await import("./run-snapshot")
      const { dispatchScheduledTaskRpc } = await import("./scheduled-task-rpc")
      const task = liveDraft({ status: "paused", endAt, nextRunAt: undefined })
      await schedulerDb.createTask(task)
      const execute = jest.fn(async () => ({ success: true }))
      registerTaskExecutor("test", execute)
      const stop = latch(),
        resume = latch()
      const mark = SchedulerDatabase.prototype.markExecutionDispatched
      jest
        .spyOn(SchedulerDatabase.prototype, "markExecutionDispatched")
        .mockImplementationOnce(async function (this: SchedulerDatabase, ...args) {
          stop.release()
          await resume.promise
          return mark.apply(this, args)
        })
      const submit = () =>
        requestRunReceipt((onAccepted) =>
          scheduler.runTaskNow(task.id, {
            expectedNextRunAt: null,
            expectedManualException: null,
            requestId: "reservation",
            onAccepted,
          })
        )
      const first = submit()
      const runId = "manual-reservation"
      let retry: ReturnType<typeof submit> | undefined
      try {
        await stop.promise
        if (via === "paired") {
          expect(
            await dispatchScheduledTaskRpc("scheduled_task_get_run", { runId, receiptOnly: true })
          ).toBeNull()
          expect(await dispatchScheduledTaskRpc("scheduled_task_get_run", { runId })).toMatchObject(
            { id: runId, status: "pending" }
          )
        } else if (via === "list") {
          expect(await schedulerDb.getTaskExecutions(task.id)).toMatchObject([
            { id: runId, status: "pending" },
          ])
        } else {
          retry = submit()
          const started = jest.fn()
          void retry.then(started)
          await schedulerDb.getTaskExecutions(task.id)
          await new Promise((resolve) => setTimeout(resolve, 20))
          expect(started).not.toHaveBeenCalled()
        }
        jest.setSystemTime(endAt)
        resume.release()
        expect(await first).toBeNull()
        if (retry) expect(await retry).toBeNull()
        expect(execute).not.toHaveBeenCalled()
        expect(
          await dispatchScheduledTaskRpc("scheduled_task_get_run", { runId, receiptOnly: true })
        ).toMatchObject({
          status: "skipped",
          terminalReason: "manual-review-changed",
        })
      } finally {
        resume.release()
        await Promise.allSettled([first, retry])
      }
    }
  )

  it("accepts exactly the reviewed exception and returns the prior receipt after another limit", async () => {
    jest.setSystemTime(endAt)
    const task = liveDraft({
      status: "paused",
      endAt,
      nextRunAt: undefined,
      runCount: 0,
      config: { ...draft().config, maxRuns: 1 },
    })
    const executor = jest.fn(async () => ({ success: true }))
    registerTaskExecutor("test", executor)
    await schedulerDb.createTask(task)
    const request = {
      requestId: "manual-exception-bound",
      expectedNextRunAt: null,
      expectedManualException: { deadline: +endAt, once: false, limit: false },
    }
    const first = await scheduler.runTaskNow(task.id, request)
    expect(first?.status).toBe("completed")
    expect(await scheduler.runTaskNow(task.id, request)).toMatchObject({ id: first!.id })
    expect(
      await scheduler.runTaskNow(task.id, { ...request, requestId: "manual-new-attempt" })
    ).toBeNull()
    expect(executor).toHaveBeenCalledTimes(1)
  })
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
    await expect(scheduler.resumeTask(off.id, undefined, proof)).resolves.toBe(true)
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
