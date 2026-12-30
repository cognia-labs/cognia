import {
  SCHEDULED_DUE_MUTE_COMMAND,
  SCHEDULER_OPEN_TASK_COMMAND,
  SCHEDULER_RUN_NOW_COMMAND,
  SCHEDULER_PAUSE_TASK_COMMAND,
  SCHEDULER_RESUME_TASK_COMMAND,
  installScheduledNotificationCommands,
  scheduledActionArgs,
  scheduledActionTarget,
} from "./notification-commands"
import {
  __resetNotificationCommandsForTesting,
  dispatchNotificationCommand,
} from "@/lib/notifications/action-registry"
import type { ScheduledTask } from "@/types/scheduler"
const mockController = {
  updateTask: jest.fn(),
  pauseTask: jest.fn(),
  resumeTask: jest.fn(),
  runTaskNow: jest.fn(),
}
jest.mock("./task-scheduler", () => ({ getTaskScheduler: () => mockController }))

const mockRemoteUpdate = jest.fn()
jest.mock("@/stores/scheduler/scheduler-store", () => ({
  useSchedulerStore: { getState: () => ({ updateTask: mockRemoteUpdate }) },
}))

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "t1",
    name: "Backup",
    type: "agent",
    trigger: { type: "interval", intervalMs: 3_600_000 },
    config: { timeout: 60_000, maxRetries: 0, retryDelay: 0, runMissedOnStartup: false },
    notification: {
      onStart: false,
      onComplete: true,
      onError: true,
      channels: ["toast", "desktop"],
    },
    status: "active",
    runCount: 3,
    successCount: 3,
    failureCount: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  }
}

describe("installScheduledNotificationCommands", () => {
  beforeEach(() => {
    __resetNotificationCommandsForTesting()
    for (const operation of Object.values(mockController)) operation.mockReset()
  })

  it("T104 retains the original action target across a statistics update", () => {
    const task = makeTask({ definitionRevision: "first" })
    const target = scheduledActionTarget(task)
    expect(target).toEqual({
      taskId: task.id,
      createdAt: task.createdAt.toISOString(),
      definitionRevision: "first",
    })
    const first = scheduledActionArgs(task)
    const updated = makeTask({
      definitionRevision: "first",
      runCount: 10,
      updatedAt: new Date(500),
    })
    expect(scheduledActionTarget(updated)).toEqual(target)
    const second = scheduledActionArgs(updated)
    expect(first).toMatchObject(target)
    expect(second).toMatchObject(target)
    expect(second.actionRevision).not.toBe(first.actionRevision)
  })

  it.each([
    SCHEDULED_DUE_MUTE_COMMAND,
    SCHEDULER_PAUSE_TASK_COMMAND,
    SCHEDULER_RESUME_TASK_COMMAND,
    SCHEDULER_RUN_NOW_COMMAND,
  ])("T104 refuses unversioned %s commands without mutating a replacement", async (command) => {
    const task = makeTask({
      status: command === SCHEDULER_RESUME_TASK_COMMAND ? "paused" : "active",
    })
    installScheduledNotificationCommands({ navigate: jest.fn(), getTask: async () => task })
    const result = await dispatchNotificationCommand({
      command,
      notificationId: "old",
      args: { taskId: task.id },
    })
    expect(result).toMatchObject({ ok: false, reason: "expired" })
    for (const operation of Object.values(mockController)) expect(operation).not.toHaveBeenCalled()
  })

  it.each([
    SCHEDULED_DUE_MUTE_COMMAND,
    SCHEDULER_PAUSE_TASK_COMMAND,
    SCHEDULER_RESUME_TASK_COMMAND,
    SCHEDULER_RUN_NOW_COMMAND,
  ])("T104 %s cannot operate a copy of the same definition in another account", async (command) => {
    const { activateAccountDatabase, clearAccountDatabaseSelection } =
      await import("@/lib/db/schema")
    const task = makeTask({
      status: command === SCHEDULER_RESUME_TASK_COMMAND ? "paused" : "active",
      definitionRevision: "copied",
    })
    installScheduledNotificationCommands({ navigate: jest.fn(), getTask: async () => task })
    const args = scheduledActionArgs(task)
    try {
      activateAccountDatabase("copied-card")
      const outcome = await dispatchNotificationCommand({ notificationId: "prior", command, args })
      expect(outcome).toMatchObject({ ok: false, reason: "expired" })
      for (const operation of Object.values(mockController))
        expect(operation).not.toHaveBeenCalled()
    } finally {
      clearAccountDatabaseSelection()
    }
  })

  it("T104 issues an opaque callback reference for each card", () => {
    const task = makeTask({ definitionRevision: "local-definition-revision" })
    const first = scheduledActionArgs(task)
    const second = scheduledActionArgs(task)
    expect(first.actionRevision).not.toBe(second.actionRevision)
    expect(first.actionRevision).not.toContain(task.definitionRevision)
    expect(first.actionRevision).not.toContain(first.namespaceId)
  })

  it.each([
    { reason: "deadline", change: { endAt: new Date(1) } },
    { reason: "limit", change: { config: { ...makeTask().config, maxRuns: 3 } } },
    { reason: "single slot", change: { trigger: { type: "once" as const, runAt: new Date(1) } } },
  ])(
    "T130 requires detail review for a notification past its $reason while still active",
    async ({ change }) => {
      const task = makeTask({ ...change, status: "active" })
      const navigate = jest.fn()
      installScheduledNotificationCommands({ navigate, getTask: async () => task })
      mockController.runTaskNow.mockResolvedValueOnce({ status: "running" })
      const args = scheduledActionArgs(task)
      expect(
        await dispatchNotificationCommand({
          command: SCHEDULER_RUN_NOW_COMMAND,
          notificationId: "unconfirmed",
          args,
        })
      ).toMatchObject({ ok: false, reason: "expired" })
      expect(mockController.runTaskNow).not.toHaveBeenCalled()
      expect(navigate).not.toHaveBeenCalled()
      await dispatchNotificationCommand({
        command: SCHEDULER_OPEN_TASK_COMMAND,
        notificationId: "unconfirmed",
        args,
      })
      expect(navigate).toHaveBeenCalledWith("/scheduler?item=app%3At1")
    }
  )

  it.each(["failed", "cancelled", "skipped", "completed", "running", "pending"])(
    "returns the real %s run outcome to the notification center",
    async (status) => {
      mockController.runTaskNow.mockResolvedValueOnce({ status })
      installScheduledNotificationCommands({ navigate: jest.fn(), getTask: async () => makeTask() })
      expect(
        await dispatchNotificationCommand({
          command: SCHEDULER_RUN_NOW_COMMAND,
          notificationId: "n",
          args: scheduledActionArgs(makeTask()),
        })
      ).toMatchObject({ ok: ["completed", "running", "pending"].includes(status) })
      expect(mockController.runTaskNow).toHaveBeenCalledWith(
        "t1",
        expect.objectContaining({ expectedManualException: null, expectedNextRunAt: null })
      )
    }
  )

  it.each([
    SCHEDULED_DUE_MUTE_COMMAND,
    SCHEDULER_PAUSE_TASK_COMMAND,
    SCHEDULER_RESUME_TASK_COMMAND,
    SCHEDULER_RUN_NOW_COMMAND,
  ])("rejects a stale %s notification", async (command) => {
    installScheduledNotificationCommands({ navigate: jest.fn(), getTask: async () => null })
    const result = await dispatchNotificationCommand({
      command,
      notificationId: "notification",
      args: { taskId: "missing" },
    })
    expect(result).toMatchObject({ ok: false, reason: "gone" })
  })

  it.each([
    [SCHEDULER_PAUSE_TASK_COMMAND, "paused", "already-handled"],
    [SCHEDULER_RESUME_TASK_COMMAND, "active", "already-handled"],
    [SCHEDULER_RESUME_TASK_COMMAND, "expired", "expired"],
    [SCHEDULER_RUN_NOW_COMMAND, "active", "already-handled"],
  ] as const)("does not mark an ineffective %s on %s as done", async (command, status, reason) => {
    mockController.runTaskNow.mockResolvedValueOnce(null)
    installScheduledNotificationCommands({
      navigate: jest.fn(),
      getTask: async () => makeTask({ status }),
    })
    expect(
      await dispatchNotificationCommand({
        command,
        notificationId: "n",
        args: scheduledActionArgs(makeTask({ status })),
      })
    ).toMatchObject({ ok: false, reason })
  })

  it("open-task navigates to the task's ?item= address", async () => {
    const navigate = jest.fn()
    const off = installScheduledNotificationCommands({ navigate })
    await dispatchNotificationCommand({
      notificationId: "n1",
      command: SCHEDULER_OPEN_TASK_COMMAND,
      args: { taskId: "t 1" },
    })
    expect(navigate).toHaveBeenCalledWith("/scheduler?item=app%3At%201")
    off()
  })

  it("open-task prefers a valid itemId arg — plugin tasks resolve under plugin:", async () => {
    const navigate = jest.fn()
    installScheduledNotificationCommands({ navigate })
    await dispatchNotificationCommand({
      notificationId: "n1",
      command: SCHEDULER_OPEN_TASK_COMMAND,
      args: { taskId: "p9", itemId: "plugin:p9" },
    })
    expect(navigate).toHaveBeenCalledWith("/scheduler?item=plugin%3Ap9")
  })

  it("open-task falls back to app: when the itemId arg is absent or malformed", async () => {
    const navigate = jest.fn()
    installScheduledNotificationCommands({ navigate })
    // Records persisted before itemId existed only carry taskId.
    await dispatchNotificationCommand({
      notificationId: "n1",
      command: SCHEDULER_OPEN_TASK_COMMAND,
      args: { taskId: "t1" },
    })
    await dispatchNotificationCommand({
      notificationId: "n2",
      command: SCHEDULER_OPEN_TASK_COMMAND,
      args: { taskId: "t1", itemId: "not-a-unified-id" },
    })
    expect(navigate).toHaveBeenNthCalledWith(1, "/scheduler?item=app%3At1")
    expect(navigate).toHaveBeenNthCalledWith(2, "/scheduler?item=app%3At1")
  })

  it("open-task is a no-op without a taskId arg", async () => {
    const navigate = jest.fn()
    installScheduledNotificationCommands({ navigate })
    await dispatchNotificationCommand({
      notificationId: "n1",
      command: SCHEDULER_OPEN_TASK_COMMAND,
    })
    expect(navigate).not.toHaveBeenCalled()
  })

  it("mutes the local card owner even if a paired item has the same ID", async () => {
    const local = makeTask()
    mockController.updateTask.mockResolvedValueOnce(local)
    mockRemoteUpdate.mockResolvedValueOnce(makeTask({ name: "same-id paired" }))
    installScheduledNotificationCommands({ navigate: jest.fn(), getTask: async () => local })
    expect(
      await dispatchNotificationCommand({
        command: SCHEDULED_DUE_MUTE_COMMAND,
        notificationId: "local",
        args: scheduledActionArgs(local),
      })
    ).toMatchObject({ ok: true })
    expect(mockRemoteUpdate).not.toHaveBeenCalled()
    expect(mockController.updateTask).toHaveBeenCalledWith(
      local.id,
      { notification: { dueReminder: false } },
      {
        source: "user",
        expectedCreatedAt: new Date(0).toISOString(),
        expectedUpdatedAt: new Date(0).toISOString(),
        expectedDefinitionRevision: null,
      }
    )
  })

  it("mute merges dueReminder:false into the existing notification config", async () => {
    const task = makeTask()
    const getTask = jest.fn().mockResolvedValue(task)
    const updateTask = jest.fn().mockResolvedValue(task)
    installScheduledNotificationCommands({ navigate: jest.fn(), getTask, updateTask })

    await dispatchNotificationCommand({
      notificationId: "n1",
      command: SCHEDULED_DUE_MUTE_COMMAND,
      args: scheduledActionArgs(task),
    })

    expect(getTask).toHaveBeenCalledWith("t1")
    expect(updateTask).toHaveBeenCalledWith(
      "t1",
      { notification: { dueReminder: false } },
      {
        source: "user",
        expectedCreatedAt: new Date(0).toISOString(),
        expectedUpdatedAt: new Date(0).toISOString(),
        expectedDefinitionRevision: null,
      }
    )
  })

  it("mute is a no-op when the task is gone or the id is missing", async () => {
    const updateTask = jest.fn()
    installScheduledNotificationCommands({
      navigate: jest.fn(),
      getTask: jest.fn().mockResolvedValue(null),
      updateTask,
    })
    await dispatchNotificationCommand({
      notificationId: "n1",
      command: SCHEDULED_DUE_MUTE_COMMAND,
      args: { taskId: "ghost" },
    })
    await dispatchNotificationCommand({
      notificationId: "n1",
      command: SCHEDULED_DUE_MUTE_COMMAND,
    })
    expect(updateTask).not.toHaveBeenCalled()
  })

  it("returns an unregister function that removes both handlers", async () => {
    const navigate = jest.fn()
    const off = installScheduledNotificationCommands({ navigate })
    off()
    await dispatchNotificationCommand({
      notificationId: "n1",
      command: SCHEDULER_OPEN_TASK_COMMAND,
      args: { taskId: "t1" },
    })
    expect(navigate).not.toHaveBeenCalled()
  })
})
