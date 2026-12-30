/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { getDb } from "@/lib/db/schema"
import type { CreateSystemTaskInput } from "@cognia/plugin-contract/types/scheduler/system-scheduler"
import {
  makeExecutionConfig,
  makeScheduledTask,
  makeSystemTask,
} from "@/lib/storybook/fixtures/scheduler"
import {
  getTaskScheduler,
  initSchedulerSystem,
  refreshSchedulerSystem,
  registerTaskExecutor,
  unregisterTaskExecutor,
  stopSchedulerSystem,
} from "./index"
import { planPrewarmAt, prewarmAlarmId } from "./prewarm"
import { schedulerDb } from "./scheduler-db"

const mockProvider = jest.fn()
const mockTrash = jest.fn()
const mockArchive = jest.fn()
jest.mock("@/lib/provider-diagnostics/refresh", () => ({
  installProviderDiagnosticsRefreshSchedule: () => mockProvider(),
}))
jest.mock("@/lib/chat/auto-archive-schedule", () => ({
  installConversationAutoArchiveSchedule: () => mockArchive(),
}))
jest.mock("@/lib/files-library/trash-purge-schedule", () => ({
  installFilesTrashPurgeSchedule: (...args: unknown[]) => mockTrash(...args),
}))
jest.mock("@/lib/harness/runtime/background", () => ({
  installHarnessEvolutionSweepSchedule: jest.fn(),
}))
jest.mock("./executors/radar-report-executor", () => ({ reconcileRadarTask: jest.fn() }))
jest.mock("./executors", () => ({ registerBuiltInExecutors: jest.fn() }))

afterAll(async () => {
  await getDb().delete()
})

it("keeps the real scheduled alarm through a failed installer and its repair", async () => {
  const nextRunAt = new Date(Date.now() + 3600000)
  await schedulerDb.createTask(
    makeScheduledTask({
      id: "boot-test",
      type: "test",
      status: "active",
      trigger: { type: "interval", intervalMs: 3600000 },
      nextRunAt,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
  )
  mockProvider.mockRejectedValueOnce(new Error("schedule persistence failed"))
  const arm = jest.fn()
  const stop = jest.fn()
  try {
    const report = await initSchedulerSystem({
      supportsLeaderElection: false,
      start: async () => {},
      stop,
      arm,
      disarm: jest.fn(),
      onDue: jest.fn(),
    })
    const alarms = [
      ["boot-test", nextRunAt.getTime()],
      [prewarmAlarmId("boot-test"), planPrewarmAt(nextRunAt.getTime(), Date.now())],
    ]
    expect(arm.mock.calls).toEqual(alarms)
    expect(report.status).toBe("degraded")
    expect(getTaskScheduler().getStatus()).toMatchObject({ initialized: true, scheduledCount: 1 })
    expect(mockArchive).toHaveBeenCalledTimes(1)
    expect((await refreshSchedulerSystem()).status).toBe("running")
    expect(mockProvider).toHaveBeenCalledTimes(2)
    expect(mockArchive).toHaveBeenCalledTimes(1)
    expect(arm.mock.calls).toEqual(alarms)
    expect(stop).not.toHaveBeenCalled()
  } finally {
    await stopSchedulerSystem()
    await schedulerDb.clearAll()
  }
  expect(stop).toHaveBeenCalledTimes(1)
})

it.each([false, true])(
  "stopping during a real installer read cannot revive a driver, restart=%s",
  async (restart) => {
    let entered!: () => void, release!: () => void
    const ready = new Promise<void>((resolve) => {
      entered = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const arm = jest.fn()
    const start = jest.fn(async () => {})
    const driver = {
      supportsLeaderElection: false,
      start,
      arm,
      stop: jest.fn(),
      disarm: jest.fn(),
      onDue: jest.fn(),
    }
    mockTrash.mockImplementationOnce((...args: unknown[]) => {
      const scheduler = getTaskScheduler()
      const read = scheduler.getAllTasks.bind(scheduler)
      jest.spyOn(scheduler, "getAllTasks").mockImplementationOnce(async () => {
        const rows = await read()
        entered()
        await gate
        return rows
      })
      return jest
        .requireActual("@/lib/files-library/trash-purge-schedule")
        .installFilesTrashPurgeSchedule(...args)
    })
    const pending = initSchedulerSystem(driver)
    const old = getTaskScheduler()
    try {
      await Promise.race([
        ready,
        pending.then(() => {
          throw Error("trash installer did not reach storage")
        }),
      ])
      stopSchedulerSystem()
      const newArm = jest.fn()
      if (restart) await initSchedulerSystem({ ...driver, start: async () => {}, arm: newArm })
      release()
      expect((await pending).status).toBe("stopped")
      expect(old.getStatus().initialized).toBe(false)
      expect(start).toHaveBeenCalledTimes(1)
      expect(arm).not.toHaveBeenCalled()
      expect(newArm).not.toHaveBeenCalled()
      expect(await schedulerDb.getAllTasks()).toHaveLength(0)
    } finally {
      release()
      old.stop()
      stopSchedulerSystem()
      await schedulerDb.clearAll()
    }
  }
)

it.each([
  { cold: false, missed: false },
  { cold: true, missed: false },
  { cold: false, missed: true },
  { cold: true, missed: true },
])(
  "delegates each hourly wake once after an 08:15 promotion, cold=$cold, missed first=$missed",
  async ({ cold, missed }) => {
    jest.useFakeTimers({
      now: Date.UTC(2027, 0, 1, 8, 15),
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
    })
    const nextRunAt = new Date(Date.UTC(2027, 0, 1, 9))
    const task = makeScheduledTask({
      id: "hourly-test",
      type: "test",
      trigger: { type: "interval", intervalMs: 3_600_000 },
      runCount: 0,
      successCount: 0,
      failureCount: 0,
      lastRunAt: undefined,
      config: makeExecutionConfig({
        missedRunPolicy: "skip",
        runMissedOnStartup: false,
        maxRetries: 0,
      }),
      notification: { onStart: false, onError: false, onComplete: false },
      createdAt: new Date(Date.UTC(2027, 0, 1, 8)),
      updatedAt: new Date(),
      nextRunAt,
    })
    const createSystemTask = jest.fn(async (input: CreateSystemTaskInput) => ({
      status: "success" as const,
      task: makeSystemTask({ trigger: input.trigger, action: input.action }),
    }))
    const executor = jest.fn(async () => ({ success: true }))
    try {
      await initSchedulerSystem({
        supportsLeaderElection: false,
        start: async () => {},
        stop: jest.fn(),
        arm: jest.fn(),
        disarm: jest.fn(),
        onDue: jest.fn(),
      })
      const scheduler = getTaskScheduler()
      scheduler.setSystemSchedulerPort({
        createSystemTask,
        deleteSystemTask: async () => true,
        disableSystemTask: async () => true,
        enableSystemTask: async () => true,
        getSchedulerCapabilities: async () => ({ available: true, backend: "windows" }),
        getSystemTask: async () => ({ status: "enabled" }),
      })
      registerTaskExecutor("test", executor)
      await schedulerDb.createTask(task)
      const promotion = await scheduler.promoteTask(task.id, {
        platform: "windows",
        token: "fixture",
      })
      expect(promotion.status).toBe("promoted")
      const trigger = createSystemTask.mock.calls[0][0].trigger
      if (trigger.type !== "interval" || !trigger.start_at)
        throw Error("OS did not receive the original interval phase")
      expect(trigger.start_at).toBe(nextRunAt.toISOString())
      const period = trigger.seconds * 1000
      const first = Date.parse(trigger.start_at) + (missed ? period : 0)
      for (let i = 0; i < 2; i++) {
        if (cold) scheduler.stop()
        jest.setSystemTime(first + i * period + (cold ? 10_000 : 0))
        if (cold) await scheduler.initialize()
        await scheduler.runPromotedTask(task.id, "fixture")
        await scheduler.runPromotedTask(task.id, "fixture")
      }
      expect(executor).toHaveBeenCalledTimes(2)
      const history = await schedulerDb.getTaskExecutions(task.id)
      expect(history).toHaveLength(missed ? 3 : 2)
      if (missed) {
        expect(history.filter((run) => run.status === "skipped")).toMatchObject([
          { scheduledFor: nextRunAt, terminalReason: "missed-run-skipped" },
        ])
      }
      const firstHour = missed ? 10 : 9
      const completed = history.filter((run) => run.status === "completed")
      expect(completed.map((run) => run.scheduledFor?.getTime())).toEqual(
        expect.arrayContaining([
          Date.UTC(2027, 0, 1, firstHour),
          Date.UTC(2027, 0, 1, firstHour + 1),
        ])
      )
      expect((await scheduler.getTask(task.id))?.nextRunAt).toEqual(
        new Date(Date.UTC(2027, 0, 1, firstHour + 2))
      )
    } finally {
      unregisterTaskExecutor("test")
      await stopSchedulerSystem()
      await schedulerDb.clearAll()
      jest.useRealTimers()
    }
  }
)

it("T048 keeps local tasks dormant while the desktop drives a paired host", async () => {
  const arm = jest.fn()
  const driver = {
    supportsLeaderElection: false,
    start: async () => {},
    stop: jest.fn(),
    onDue: jest.fn(),
    arm,
    disarm: jest.fn(),
  }
  const executor = jest.fn(async () => ({ success: true }))
  registerTaskExecutor("test", executor)
  try {
    await initSchedulerSystem(driver)
    const previous = getTaskScheduler()
    const task = await previous.createTask({
      type: "test",
      name: "suspended",
      trigger: { type: "interval", intervalMs: 60000 },
    })
    await previous.pauseTask(task.id)
    stopSchedulerSystem()
    arm.mockClear()
    const current = getTaskScheduler()
    await current.resumeTask(task.id)
    await previous.createTask({
      type: "test",
      name: "from stale caller",
      trigger: { type: "interval", intervalMs: 60000 },
    })
    const event = await current.createTask({
      type: "test",
      name: "offline",
      trigger: { type: "event", eventType: "update" },
    })
    expect(await current.fireEventTasks("update")).toBe(0)
    await expect(current.runTaskNow(event.id)).rejects.toThrow(/stopped|cancel/i)
    expect(executor).not.toHaveBeenCalled()
    expect(arm).not.toHaveBeenCalled()
    expect(current.getStatus().initialized).toBe(false)
    expect(previous.getStatus().initialized).toBe(false)
    await initSchedulerSystem(driver)
    expect(arm.mock.calls.filter(([id]) => id === task.id)).toHaveLength(1)
    expect(await getTaskScheduler().fireEventTasks("update")).toBe(1)
    const { waitFor } = await import("@testing-library/dom")
    await waitFor(async () => {
      expect(await schedulerDb.getTask(event.id)).toMatchObject({ successCount: 1 })
      expect(getTaskScheduler().getStatus().runningCount).toBe(0)
      expect(await schedulerDb.getTaskExecutions(event.id)).toMatchObject([{ status: "completed" }])
    })
  } finally {
    unregisterTaskExecutor("test")
    stopSchedulerSystem()
    await schedulerDb.clearAll()
  }
})
