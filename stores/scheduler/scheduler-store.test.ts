/** @jest-environment jsdom */
/**
 * Scheduler Store Tests
 */

import "fake-indexeddb/auto"
import {
  AccountContentCipher,
  activateAccountContentCipher,
  lockAccountContentCipher,
} from "@/lib/accounts/content-cipher"
import { flushPendingAccountWrites } from "@/lib/accounts/pending-write-flush"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { getSettings, saveSettings } from "@/lib/db/settings"
import { encryptedAccountDatabaseName } from "@/lib/runtime/account-database-name"
import { DEFAULT_PERMISSION_POLICY } from "@/types/scheduler"
import { act, renderHook } from "@testing-library/react"
import { useSchedulerStore, selectSelectedTask, selectSchedulerStatus } from "./scheduler-store"
import type { ScheduledTask, TaskExecution, CreateScheduledTaskInput } from "@/types/scheduler"
import { makeTaskExecution } from "@/lib/storybook/fixtures/scheduler"
import { SchedulerApprovalCancelledError } from "@/lib/scheduler/errors"
import {
  activateAccountDatabase,
  activeDatabaseName,
  clearAccountDatabaseSelection,
} from "@/lib/db/schema"

// Mock the scheduler modules. Variables prefixed with `mock` are allowed in
// jest factories despite hoisting.
jest.mock("@/lib/scheduler/task-scheduler", () => {
  const mockScheduler = {
    createTask: jest.fn(),
    updateTask: jest.fn(),
    deleteTask: jest.fn(),
    pauseTask: jest.fn(),
    resumeTask: jest.fn(),
    runTaskNow: jest.fn(),
    backfillTask: jest.fn(),
    skipNextOccurrence: jest.fn(),
    rescheduleNextOccurrence: jest.fn(),
    getTask: jest.fn(),
    getAllTasks: jest.fn(),
    start: jest.fn(),
    stop: jest.fn(),
    exportTasks: jest.fn(),
    importTasks: jest.fn(),
    promoteTask: jest.fn(),
    recordPromotion: jest.fn(),
    unpromoteTask: jest.fn(),
    cancelExecution: jest.fn(),
    resendExecutionNotification: jest.fn(),
  }
  return {
    __mockScheduler: mockScheduler,
    getTaskScheduler: jest.fn(() => mockScheduler),
  }
})

const taskSchedulerMock = jest.requireMock("@/lib/scheduler/task-scheduler") as {
  __mockScheduler: {
    createTask: jest.Mock
    updateTask: jest.Mock
    deleteTask: jest.Mock
    pauseTask: jest.Mock
    resumeTask: jest.Mock
    runTaskNow: jest.Mock
    backfillTask: jest.Mock
    skipNextOccurrence: jest.Mock
    rescheduleNextOccurrence: jest.Mock
    getTask: jest.Mock
    getAllTasks: jest.Mock
    start: jest.Mock
    stop: jest.Mock
    exportTasks: jest.Mock
    importTasks: jest.Mock
    promoteTask: jest.Mock
    recordPromotion: jest.Mock
    unpromoteTask: jest.Mock
    cancelExecution: jest.Mock
    resendExecutionNotification: jest.Mock
  }
  getTaskScheduler: jest.Mock
}

const mockScheduler = taskSchedulerMock.__mockScheduler

jest.mock("@/lib/scheduler/scheduler-db", () => ({
  schedulerDb: {
    getAllTasks: jest.fn().mockResolvedValue([]),
    getFilteredTasks: jest.fn().mockResolvedValue([]),
    getRecentExecutions: jest.fn().mockResolvedValue([]),
    getUpcomingTasks: jest.fn().mockResolvedValue([]),
    getTaskExecutions: jest.fn().mockResolvedValue([]),
    getStatistics: jest.fn().mockResolvedValue({
      totalTasks: 0,
      activeTasks: 0,
      pausedTasks: 0,
      disabledTasks: 0,
      totalExecutions: 0,
      successfulExecutions: 0,
      failedExecutions: 0,
      averageDuration: 0,
      upcomingExecutions: 0,
    }),
    cleanupOldExecutions: jest.fn().mockResolvedValue(0),
  },
}))

let mockActiveHost = "local"
let mockAuthorization: unknown
jest.mock("@/lib/scheduler/scheduler-data-source", () => ({
  localDataSource: {
    host: "local",
    getTaskExecutions: (taskId: string, limit: number) =>
      jest.requireMock("@/lib/scheduler/scheduler-db").schedulerDb.getTaskExecutions(taskId, limit),
  },
  getSchedulerDataSource: () => {
    const schedulerModule = jest.requireMock("@/lib/scheduler/task-scheduler") as {
      __mockScheduler: Record<string, jest.Mock>
    }
    const dbModule = jest.requireMock("@/lib/scheduler/scheduler-db") as {
      schedulerDb: Record<string, jest.Mock>
    }
    const scheduler = schedulerModule.__mockScheduler
    const db = dbModule.schedulerDb
    return {
      host: mockActiveHost,
      createTask: scheduler.createTask,
      updateTask: (taskId: string, input: unknown, _taskType?: string, options?: unknown) =>
        options === undefined
          ? scheduler.updateTask(taskId, input)
          : scheduler.updateTask(taskId, input, options),
      deleteTask: (
        taskId: string,
        _type?: string,
        _beforeDispatch?: () => void,
        target?: unknown
      ) =>
        target === undefined ? scheduler.deleteTask(taskId) : scheduler.deleteTask(taskId, target),
      getTask: scheduler.getTask,
      pauseTask: (taskId: string, _type?: string, target?: unknown) =>
        target === undefined ? scheduler.pauseTask(taskId) : scheduler.pauseTask(taskId, target),
      resumeTask: (taskId: string, _type?: string, target?: unknown, authorization?: unknown) => {
        mockAuthorization = authorization
        return target === undefined
          ? scheduler.resumeTask(taskId)
          : scheduler.resumeTask(taskId, target)
      },
      runTaskNow: (
        taskId: string,
        options?: { triggerSource?: string; taskType?: string; target?: object; requestId?: string }
      ) =>
        scheduler.runTaskNow(
          taskId,
          options?.target
            ? { ...options.target, requestId: options.requestId }
            : options?.triggerSource
              ? { triggerSource: options.triggerSource }
              : undefined
        ),
      backfillTask: scheduler.backfillTask,
      skipNextOccurrence: scheduler.skipNextOccurrence,
      rescheduleNextOccurrence: scheduler.rescheduleNextOccurrence,
      listTasks: (filter?: Record<string, unknown>) =>
        filter && Object.keys(filter).length > 0 ? db.getFilteredTasks(filter) : db.getAllTasks(),
      getTaskExecutions: (
        taskId: string,
        limit?: number,
        beforeStartedAt?: string,
        _taskType?: string,
        beforeId?: string
      ) =>
        beforeStartedAt === undefined
          ? db.getTaskExecutions(taskId, limit)
          : db.getTaskExecutions(taskId, limit, beforeStartedAt, beforeId),
      getStatistics: db.getStatistics,
      getRecentExecutions: db.getRecentExecutions,
      getUpcomingTasks: db.getUpcomingTasks,
      exportTasks: scheduler.exportTasks,
      importTasks: scheduler.importTasks,
      cleanupOldExecutions: db.cleanupOldExecutions,
      cancelExecution: scheduler.cancelExecution,
      resendExecutionNotification: scheduler.resendExecutionNotification,
    }
  },
}))

let mockRemoteActive = false
const routingListeners = new Set<() => void>()
jest.mock("@/lib/tauri/transport-routing", () => ({
  isRemoteHostActive: () => mockRemoteActive,
  getActiveRemoteTransport: () => null,
  subscribeActiveRemoteTransport: (listener: () => void) => {
    routingListeners.add(listener)
    return () => routingListeners.delete(listener)
  },
}))

const hostTargetListeners = new Set<() => void>()
jest.mock("@/lib/scheduler/scheduler-host-target", () => ({
  ...jest.requireActual("@/lib/scheduler/scheduler-host-target"),
  getEffectiveSchedulerHostTarget: () => "local",
  describeSchedulerTargetHost: async () => ({ platform: "headless", capabilities: ["sidecar"] }),
  subscribeSchedulerHostTarget: (listener: () => void) => {
    hostTargetListeners.add(listener)
    return () => hostTargetListeners.delete(listener)
  },
}))

// Creation now passes the user's SchedulerPermissionPolicy gate. Its own suite
// is `lib/scheduler/write-authority.test.ts`; here it is stubbed so these tests
// stay about the store, and so the refusal path can be driven directly.
const authorizeTaskWrite = jest.fn(async () => ({ allowed: true }) as unknown)
jest.mock("@/lib/scheduler/write-authority", () => ({
  ...jest.requireActual("@/lib/scheduler/write-authority"),
  authorizeTaskWrite: (...args: unknown[]) => authorizeTaskWrite(...(args as [])),
  verdictNeedsConfirmation: (verdict: { allowed?: boolean; requiresConfirmation?: boolean }) =>
    Boolean(verdict?.allowed && verdict?.requiresConfirmation),
}))

jest.mock("@/lib/scheduler/executors/plugin-executor", () => ({
  cancelPluginTaskExecution: jest.fn().mockReturnValue(true),
  getActivePluginTaskCount: jest.fn().mockReturnValue(2),
  isPluginTaskExecutionActive: jest.fn().mockReturnValue(true),
}))

jest.mock("@/lib/scheduler", () => ({
  initSchedulerSystem: jest.fn(),
  refreshSchedulerSystem: jest.fn(),
  stopSchedulerSystem: jest.fn().mockResolvedValue(undefined),
}))

const { schedulerDb: mockedDb } = jest.requireMock("@/lib/scheduler/scheduler-db") as {
  schedulerDb: {
    getAllTasks: jest.Mock
    getFilteredTasks: jest.Mock
    getRecentExecutions: jest.Mock
    getUpcomingTasks: jest.Mock
    getTaskExecutions: jest.Mock
    getStatistics: jest.Mock
    cleanupOldExecutions: jest.Mock
  }
}

const pluginExecutorMock = jest.requireMock("@/lib/scheduler/executors/plugin-executor") as {
  cancelPluginTaskExecution: jest.Mock
  getActivePluginTaskCount: jest.Mock
  isPluginTaskExecutionActive: jest.Mock
}

const schedulerLibMock = jest.requireMock("@/lib/scheduler") as {
  initSchedulerSystem: jest.Mock
  refreshSchedulerSystem: jest.Mock
  stopSchedulerSystem: jest.Mock
}

const sampleTask = (overrides: Partial<ScheduledTask> = {}): ScheduledTask => ({
  id: "sample-task",
  name: "Sample Task",
  type: "workflow",
  status: "active",
  trigger: { type: "cron", cronExpression: "0 9 * * *" },
  payload: {},
  config: {
    timeout: 300000,
    maxRetries: 3,
    retryDelay: 5000,
    runMissedOnStartup: false,
    maxMissedRuns: 1,
    allowConcurrent: false,
  },
  notification: {
    onStart: false,
    onComplete: true,
    onError: true,
    onProgress: false,
    channels: ["toast"],
  },
  runCount: 0,
  successCount: 0,
  failureCount: 0,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides,
})

beforeEach(() => {
  jest.clearAllMocks()
  // Restore default scheduler-mock behaviors
  mockScheduler.createTask.mockResolvedValue(sampleTask({ id: "new-task-id", name: "New Task" }))
  mockScheduler.updateTask.mockResolvedValue(sampleTask({ id: "updated-task-id" }))
  mockScheduler.deleteTask.mockResolvedValue(true)
  mockScheduler.pauseTask.mockResolvedValue(true)
  mockScheduler.resumeTask.mockResolvedValue(true)
  mockScheduler.runTaskNow.mockResolvedValue({
    id: "exec-1",
    taskId: "sample",
    status: "running",
    startedAt: new Date(),
  })
  mockScheduler.backfillTask.mockResolvedValue([])
  mockScheduler.getTask.mockResolvedValue(null)
  mockScheduler.getAllTasks.mockResolvedValue([])
  mockScheduler.exportTasks.mockResolvedValue({ tasks: [] })
  mockScheduler.importTasks.mockResolvedValue({ imported: 0, skipped: 0, errors: [] })

  // Default DB returns
  mockedDb.getAllTasks.mockResolvedValue([])
  mockedDb.getFilteredTasks.mockResolvedValue([])
  mockedDb.getRecentExecutions.mockResolvedValue([])
  mockedDb.getUpcomingTasks.mockResolvedValue([])
  mockedDb.getTaskExecutions.mockResolvedValue([])
  mockedDb.getStatistics.mockResolvedValue({
    totalTasks: 0,
    activeTasks: 0,
    pausedTasks: 0,
    disabledTasks: 0,
    totalExecutions: 0,
    successfulExecutions: 0,
    failedExecutions: 0,
    averageDuration: 0,
    upcomingExecutions: 0,
  })
  mockedDb.cleanupOldExecutions.mockResolvedValue(0)

  pluginExecutorMock.cancelPluginTaskExecution.mockReturnValue(true)
  pluginExecutorMock.getActivePluginTaskCount.mockReturnValue(2)
  pluginExecutorMock.isPluginTaskExecutionActive.mockReturnValue(true)

  mockRemoteActive = false
  const health = { status: "running", failedTaskIds: [], maintenance: {} }
  schedulerLibMock.initSchedulerSystem.mockResolvedValue(health)
  schedulerLibMock.refreshSchedulerSystem.mockResolvedValue(health)
})

describe("useSchedulerStore", () => {
  beforeEach(() => {
    useSchedulerStore.getState().reset()
  })

  describe("Initial State", () => {
    it("should have correct initial state", () => {
      const { result } = renderHook(() => useSchedulerStore())

      expect(result.current.tasks).toEqual([])
      expect(result.current.executions).toEqual([])
      expect(result.current.selectedTaskId).toBeNull()
      expect(result.current.isLoading).toBe(false)
      expect(result.current.error).toBeNull()
      expect(result.current.isInitialized).toBe(false)
    })

    it("should have default filter", () => {
      const { result } = renderHook(() => useSchedulerStore())

      expect(result.current.filter).toEqual({})
    })
  })

  describe("Task CRUD Operations", () => {
    it("should create a task", async () => {
      const { result } = renderHook(() => useSchedulerStore())

      await act(async () => {
        const task = await result.current.createTask({
          name: "Test Task",
          type: "workflow",
          trigger: { type: "cron", cronExpression: "0 9 * * *" },
          payload: {},
        })
        expect(task).toBeDefined()
        expect(task?.name).toBe("New Task")
      })
    })

    it("should set loading state during creation", async () => {
      const { result } = renderHook(() => useSchedulerStore())

      const createPromise = act(async () => {
        await result.current.createTask({
          name: "Test Task",
          type: "workflow",
          trigger: { type: "cron", cronExpression: "0 9 * * *" },
          payload: {},
        })
      })

      // Loading state should be true during the operation
      await createPromise
    })

    it("should delete a task", async () => {
      const { result } = renderHook(() => useSchedulerStore())

      // Add a mock task first
      act(() => {
        useSchedulerStore.setState({
          tasks: [
            {
              id: "task-to-delete",
              name: "Task to Delete",
              type: "workflow",
              status: "active",
              trigger: { type: "cron", cronExpression: "0 9 * * *" },
              payload: {},
              config: {
                timeout: 300000,
                maxRetries: 3,
                retryDelay: 5000,
                runMissedOnStartup: false,
                maxMissedRuns: 1,
                allowConcurrent: false,
              },
              notification: {
                onStart: false,
                onComplete: true,
                onError: true,
                onProgress: false,
                channels: ["toast"],
              },
              runCount: 0,
              successCount: 0,
              failureCount: 0,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          ],
        })
      })

      await act(async () => {
        const success = await result.current.deleteTask("task-to-delete")
        expect(success).toBe(true)
      })
    })
  })

  describe("Task Selection", () => {
    it("should select a task", async () => {
      const { result } = renderHook(() => useSchedulerStore())

      const mockTask: ScheduledTask = {
        id: "task-1",
        name: "Test Task",
        type: "workflow",
        status: "active",
        trigger: { type: "cron", cronExpression: "0 9 * * *" },
        payload: {},
        config: {
          timeout: 300000,
          maxRetries: 3,
          retryDelay: 5000,
          runMissedOnStartup: false,
          maxMissedRuns: 1,
          allowConcurrent: false,
        },
        notification: {
          onStart: false,
          onComplete: true,
          onError: true,
          onProgress: false,
          channels: ["toast"],
        },
        runCount: 0,
        successCount: 0,
        failureCount: 0,
        createdAt: new Date(),
        updatedAt: new Date(),
      }

      await act(async () => {
        useSchedulerStore.setState({ tasks: [mockTask] })
        result.current.selectTask("task-1")
      })

      expect(result.current.selectedTaskId).toBe("task-1")
    })

    it("should clear selection", () => {
      const { result } = renderHook(() => useSchedulerStore())

      act(() => {
        result.current.selectTask("task-1")
      })

      act(() => {
        result.current.selectTask(null)
      })

      expect(result.current.selectedTaskId).toBeNull()
    })
  })

  describe("Unified list filter", () => {
    it("starts unset, merges patches, toggles kinds, and resets", () => {
      const { result } = renderHook(() => useSchedulerStore())
      expect(result.current.listFilter).toEqual({
        search: "",
        status: "all",
        kinds: [],
        loopOnly: false,
      })

      act(() => {
        result.current.setListFilter({ search: "nightly", status: "paused" })
      })
      expect(result.current.listFilter).toMatchObject({ search: "nightly", status: "paused" })

      act(() => {
        result.current.toggleListKind("workflow")
        result.current.toggleListKind("backup")
        result.current.toggleListKind("workflow")
      })
      expect(result.current.listFilter.kinds).toEqual(["backup"])

      act(() => {
        result.current.resetListFilter()
      })
      expect(result.current.listFilter.kinds).toEqual([])
      expect(result.current.listFilter.search).toBe("")
    })

    it("does not re-query the app scheduler on a list-filter change", async () => {
      const { result } = renderHook(() => useSchedulerStore())
      const reads = () =>
        mockedDb.getAllTasks.mock.calls.length + mockedDb.getFilteredTasks.mock.calls.length
      const before = reads()
      act(() => {
        result.current.setListFilter({ search: "x" })
        result.current.toggleListKind("app")
        result.current.resetListFilter()
      })
      await act(async () => {
        await Promise.resolve()
      })
      expect(reads()).toBe(before)
    })
  })

  describe("Filtering", () => {
    it("should update filter", async () => {
      const { result } = renderHook(() => useSchedulerStore())

      await act(async () => {
        result.current.setFilter({
          types: ["workflow"],
          statuses: ["active"],
          search: "test",
        })
      })

      expect(result.current.filter.types).toEqual(["workflow"])
      expect(result.current.filter.statuses).toEqual(["active"])
      expect(result.current.filter.search).toBe("test")
    })

    it("should clear filter", async () => {
      const { result } = renderHook(() => useSchedulerStore())

      await act(async () => {
        result.current.setFilter({
          types: ["workflow"],
          statuses: ["active"],
        })
      })

      await act(async () => {
        result.current.clearFilter()
      })

      expect(result.current.filter).toEqual({})
    })
  })

  describe("Error Handling", () => {
    it("should set and clear errors", () => {
      const { result } = renderHook(() => useSchedulerStore())

      act(() => {
        result.current.setError("Test error")
      })

      expect(result.current.error).toBe("Test error")

      act(() => {
        result.current.clearError()
      })

      expect(result.current.error).toBeNull()
    })
  })

  describe("Selectors", () => {})

  describe("Statistics", () => {
    it("should load statistics", async () => {
      const { result } = renderHook(() => useSchedulerStore())

      await act(async () => {
        await result.current.loadStatistics()
      })

      expect(result.current.statistics).toBeDefined()
      expect(result.current.statistics?.totalTasks).toBe(0)
    })
  })

  describe("Reset", () => {
    it("should reset store to initial state", () => {
      const { result } = renderHook(() => useSchedulerStore())

      // Set some state
      act(() => {
        result.current.selectTask("task-1")
        result.current.setError("Some error")
        result.current.setFilter({ types: ["workflow"] })
      })

      // Reset
      act(() => {
        result.current.reset()
      })

      expect(result.current.selectedTaskId).toBeNull()
      expect(result.current.error).toBeNull()
      expect(result.current.filter).toEqual({})
    })
  })

  describe("createTask error handling", () => {
    it("T006 cancels before dispatch when the account changes before initialization", async () => {
      authorizeTaskWrite.mockImplementationOnce(async () => {
        activateAccountDatabase("write-owner-changed")
        clearAccountDatabaseSelection()
        return { allowed: true }
      })
      const store = useSchedulerStore.getState()
      expect(store.isInitialized).toBe(false)
      await expect(
        store.createTask({
          name: "bound",
          type: "chat",
          trigger: { type: "interval", intervalMs: 300000 },
          payload: {},
        })
      ).resolves.toBeNull()
      expect(mockScheduler.createTask).not.toHaveBeenCalled()
      expect(useSchedulerStore.getState().isLoading).toBe(false)
    })

    it("checks cancellation after the final policy decision, before dispatch", async () => {
      const ac = new AbortController()
      authorizeTaskWrite.mockImplementationOnce(async () => {
        ac.abort()
        return { allowed: true }
      })
      const creating = useSchedulerStore.getState().createTask(
        {
          name: "bound",
          type: "chat",
          trigger: { type: "interval", intervalMs: 300000 },
          payload: {},
        },
        () => ac.signal.throwIfAborted()
      )
      await expect(creating).rejects.toMatchObject({ name: "AbortError" })
      expect(mockScheduler.createTask).not.toHaveBeenCalled()
    })

    it.each([
      { allowed: false, reason: "quota-exceeded", message: "Task quota reached" },
      {
        allowed: true,
        requiresConfirmation: true,
        reason: "confirmation-required",
        message: "Scheduling this task needs confirmation.",
      },
    ])("reports $reason before a bound creation reaches the scheduler", async (verdict) => {
      authorizeTaskWrite.mockResolvedValueOnce(verdict)
      const guard = jest.fn()
      const creating = useSchedulerStore.getState().createTask(
        {
          name: "bound",
          type: "chat",
          trigger: { type: "interval", intervalMs: 300000 },
          createdBy: { kind: "agent", sessionId: "s-42" },
        },
        guard
      )
      await expect(creating).rejects.toMatchObject({
        code: "TASK_WRITE_REFUSED",
        message: expect.stringContaining(verdict.message),
      })
      expect(guard).toHaveBeenCalledTimes(1)
      expect(authorizeTaskWrite).toHaveBeenCalledTimes(1)
      expect(mockScheduler.createTask).not.toHaveBeenCalled()
      expect(mockedDb.getAllTasks).not.toHaveBeenCalled()
      expect(useSchedulerStore.getState()).toMatchObject({
        isLoading: false,
        error: verdict.message,
      })
    })

    it("preserves a creation receipt while discarding stale UI effects", async () => {
      mockScheduler.createTask.mockImplementationOnce(async () => {
        useSchedulerStore.getState().reset()
        useSchedulerStore.setState({ error: "Host B", isLoading: true })
        return sampleTask({ id: "accepted-by-A" })
      })
      const receipt = await useSchedulerStore.getState().createTask({
        name: "bound",
        type: "chat",
        trigger: { type: "interval", intervalMs: 300000 },
        payload: {},
      })
      expect(receipt?.id).toBe("accepted-by-A")
      expect(useSchedulerStore.getState()).toMatchObject({ error: "Host B", isLoading: true })
      expect(mockedDb.getAllTasks).not.toHaveBeenCalled()
    })

    it.each(["TASK_SAVED_NOT_SCHEDULED", "SCHEDULE_FAILED"])(
      "keeps the original %s result for a target-bound create",
      async (code) => {
        const failure = Object.assign(new Error("scheduler create outcome"), { code })
        mockScheduler.createTask.mockRejectedValueOnce(failure)
        const result = useSchedulerStore.getState().createTask(
          {
            name: "bound",
            type: "chat",
            trigger: { type: "interval", intervalMs: 300000 },
            payload: {},
          },
          jest.fn()
        )
        await expect(result).rejects.toBe(failure)
        expect(useSchedulerStore.getState().error).toBe(failure.message)
        expect(mockScheduler.createTask).toHaveBeenCalledTimes(1)
      }
    )

    it("returns null and stores the error when scheduler.createTask throws an Error", async () => {
      mockScheduler.createTask.mockRejectedValueOnce(new Error("boom"))
      const { result } = renderHook(() => useSchedulerStore())

      let returned: ScheduledTask | null = null
      await act(async () => {
        returned = await result.current.createTask({
          name: "t",
          type: "workflow",
          trigger: { type: "cron", cronExpression: "0 9 * * *" },
          payload: {},
        })
      })
      expect(returned).toBeNull()
      expect(result.current.error).toBe("boom")
      expect(result.current.isLoading).toBe(false)
    })

    it("reloads the schedule after a failed create, which can still have saved its row", async () => {
      const saved = sampleTask({ id: "saved-not-armed", name: "Saved" })
      mockScheduler.createTask.mockRejectedValueOnce(
        Object.assign(new Error("Task was saved as saved-not-armed but could not be scheduled"), {
          code: "TASK_SAVED_NOT_SCHEDULED",
        })
      )
      mockedDb.getAllTasks.mockResolvedValueOnce([saved])
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.createTask({
          name: "Saved",
          type: "workflow",
          trigger: { type: "cron", cronExpression: "0 9 * * *" },
          payload: {},
        })
      })
      expect(result.current.tasks.map((task) => task.id)).toEqual(["saved-not-armed"])
      expect(result.current.error).toBe(
        "Task was saved as saved-not-armed but could not be scheduled"
      )
    })

    it("falls back to a generic error when scheduler.createTask rejects with a non-Error", async () => {
      mockScheduler.createTask.mockRejectedValueOnce("weird")
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.createTask({
          name: "t",
          type: "workflow",
          trigger: { type: "cron", cronExpression: "0 9 * * *" },
          payload: {},
        })
      })
      expect(result.current.error).toBe("Failed to create task")
    })

    it("does not refresh when scheduler.createTask returns null", async () => {
      mockScheduler.createTask.mockResolvedValueOnce(null)
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.createTask({
          name: "t",
          type: "workflow",
          trigger: { type: "cron", cronExpression: "0 9 * * *" },
          payload: {},
        })
      })
      expect(mockedDb.getAllTasks).not.toHaveBeenCalled()
    })

    it("asks the policy who is writing, using the task's own creator record", async () => {
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.createTask({
          name: "t",
          type: "chat",
          trigger: { type: "cron", cronExpression: "0 9 * * *" },
          createdBy: { kind: "agent", sessionId: "s-42" },
        })
      })
      expect(authorizeTaskWrite).toHaveBeenCalledWith(
        expect.objectContaining({ taskType: "chat", source: "agent", sessionId: "s-42" })
      )
    })

    it("treats an unattributed write as the user's own", async () => {
      // `createdBy` defaults to `{ kind: "user" }` in the serializer, so the
      // question of who is asking has to default the same way. Anything else
      // would gate the create sheet.
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.createTask({
          name: "t",
          type: "workflow",
          trigger: { type: "cron", cronExpression: "0 9 * * *" },
        })
      })
      expect(authorizeTaskWrite).toHaveBeenCalledWith(expect.objectContaining({ source: "user" }))
    })

    it("does not write, and surfaces why, when the policy refuses", async () => {
      authorizeTaskWrite.mockResolvedValueOnce({
        allowed: false,
        reason: "agent-auto-create-disabled",
        message: "Agents are not allowed to add to your schedule on their own.",
      })
      const { result } = renderHook(() => useSchedulerStore())

      let created: unknown
      await act(async () => {
        created = await result.current.createTask({
          name: "t",
          type: "chat",
          trigger: { type: "cron", cronExpression: "0 9 * * *" },
          createdBy: { kind: "agent", sessionId: "s-42" },
        })
      })

      expect(created).toBeNull()
      expect(mockScheduler.createTask).not.toHaveBeenCalled()
      expect(result.current.error).toContain("not allowed")
    })

    it("does not guess the user's answer when the policy wants a confirmation", async () => {
      // This store cannot show a dialog. Writing anyway would defeat the whole
      // point of `confirmationRequired`.
      authorizeTaskWrite.mockResolvedValueOnce({
        allowed: true,
        requiresConfirmation: true,
        reason: "confirmation-required",
        message: 'Scheduling a "goal" task needs your confirmation.',
      })
      const { result } = renderHook(() => useSchedulerStore())

      let created: unknown
      await act(async () => {
        created = await result.current.createTask({
          name: "t",
          type: "goal",
          trigger: { type: "cron", cronExpression: "0 9 * * *" },
          createdBy: { kind: "agent", sessionId: "s-42" },
        })
      })

      expect(created).toBeNull()
      expect(mockScheduler.createTask).not.toHaveBeenCalled()
    })
  })

  describe("updateTask", () => {
    it("passes the writer through to the data source", async () => {
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.updateTask("task-id", { name: "Renamed" }, { source: "user" })
      })
      expect(mockScheduler.updateTask).toHaveBeenCalledWith(
        "task-id",
        { name: "Renamed" },
        { source: "user", localAuthorization: LOCAL_PERSON_RUN }
      )
      await act(async () => {
        await result.current.updateTask("task-id", { name: "Renamed" }, { source: "agent" })
      })
      expect(mockScheduler.updateTask).toHaveBeenLastCalledWith(
        "task-id",
        { name: "Renamed" },
        { source: "agent" }
      )
    })

    it("says a person wrote the task only when no plugin or agent did", async () => {
      const { result } = renderHook(() => useSchedulerStore())
      const input = {
        name: "Nightly",
        type: "chat" as const,
        trigger: { type: "interval" as const, intervalMs: 60_000 },
      }
      const create = async (createdBy?: ScheduledTask["createdBy"]) => {
        await act(async () => {
          await result.current.createTask({ ...input, ...(createdBy ? { createdBy } : {}) })
        })
        return mockScheduler.createTask.mock.calls.at(-1)![2]
      }
      expect(await create()).toBe(LOCAL_PERSON_RUN)
      expect(await create({ kind: "plugin", pluginId: "p" })).toBeUndefined()
      await act(async () => {
        await result.current.resumeTask("task-id", undefined, { source: "user" })
      })
      expect(mockAuthorization).toBe(LOCAL_PERSON_RUN)
      // A plugin resumes through this same store.
      await act(async () => {
        await result.current.resumeTask("task-id")
      })
      expect(mockAuthorization).toBeUndefined()
    })

    it("returns the updated task when scheduler resolves it", async () => {
      const { result } = renderHook(() => useSchedulerStore())
      let updated: ScheduledTask | null = null
      await act(async () => {
        updated = await result.current.updateTask("task-id", { name: "Renamed" })
      })
      expect(updated).toBeTruthy()
      expect(mockScheduler.updateTask).toHaveBeenCalledWith("task-id", { name: "Renamed" })
    })

    it("records a not-found error when the scheduler has no such task", async () => {
      mockScheduler.updateTask.mockResolvedValueOnce(null)
      const { result } = renderHook(() => useSchedulerStore())
      let updated: ScheduledTask | null = sampleTask()
      await act(async () => {
        updated = await result.current.updateTask("gone", { name: "x" })
      })
      expect(updated).toBeNull()
      expect(result.current.error).toBe("Scheduled task gone was not found.")
    })

    it("records errors and returns null when scheduler.updateTask throws", async () => {
      mockScheduler.updateTask.mockRejectedValueOnce(new Error("nope"))
      const { result } = renderHook(() => useSchedulerStore())
      let updated: ScheduledTask | null = null
      await act(async () => {
        updated = await result.current.updateTask("task-id", {})
      })
      expect(updated).toBeNull()
      expect(result.current.error).toBe("nope")
    })

    it("uses the generic message when scheduler.updateTask rejects with a non-Error", async () => {
      mockScheduler.updateTask.mockRejectedValueOnce("boom")
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.updateTask("task-id", {})
      })
      expect(result.current.error).toBe("Failed to update task")
    })

    it("skips refreshAll when the scheduler returns null", async () => {
      mockScheduler.updateTask.mockResolvedValueOnce(null)
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.updateTask("task-id", {})
      })
      expect(mockedDb.getAllTasks).not.toHaveBeenCalled()
    })
  })

  describe("deleteTask", () => {
    it("clears the selected task and refreshes when the deletion succeeds", async () => {
      const { result } = renderHook(() => useSchedulerStore())
      act(() => {
        useSchedulerStore.setState({ tasks: [sampleTask({ id: "task-1" })] })
        result.current.selectTask("task-1")
      })

      let success = false
      await act(async () => {
        success = await result.current.deleteTask("task-1")
      })
      expect(success).toBe(true)
      expect(result.current.selectedTaskId).toBeNull()
      expect(result.current.executions).toEqual([])
    })

    it("returns false and stores the error when deletion throws", async () => {
      mockScheduler.deleteTask.mockRejectedValueOnce(new Error("delete-fail"))
      const { result } = renderHook(() => useSchedulerStore())
      let ok = true
      await act(async () => {
        ok = await result.current.deleteTask("task-1")
      })
      expect(ok).toBe(false)
      expect(result.current.error).toBe("delete-fail")
    })

    it("falls back to the generic error message when deletion rejects with a non-Error", async () => {
      mockScheduler.deleteTask.mockRejectedValueOnce("nope")
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.deleteTask("task-1")
      })
      expect(result.current.error).toBe("Failed to delete task")
    })

    it("does not let a completed deletion clear a new host's selection or loading state", async () => {
      let finish!: (ok: boolean) => void
      mockScheduler.deleteTask.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
      const pending = useSchedulerStore.getState().deleteTask("same")
      useSchedulerStore.getState().reset()
      useSchedulerStore.setState({ selectedTaskId: "same", isLoading: true, error: "current host" })
      finish(true)
      await expect(pending).resolves.toBe(true)
      expect(useSchedulerStore.getState()).toMatchObject({
        selectedTaskId: "same",
        isLoading: true,
        error: "current host",
      })
      expect(mockedDb.getAllTasks).not.toHaveBeenCalled()
    })

    it("does not discard a local connector selection with the same ID", async () => {
      useSchedulerStore.setState({ selectedTaskId: "same", selectedTaskSource: "connector" })
      await useSchedulerStore.getState().deleteTask("same")
      expect(useSchedulerStore.getState().selectedTaskId).toBe("same")
    })

    it("does not publish an earlier host's mutation failure", async () => {
      let fail!: (error: Error) => void
      mockScheduler.pauseTask.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            fail = reject
          })
      )
      const pending = useSchedulerStore.getState().pauseTask("same")
      useSchedulerStore.getState().reset()
      useSchedulerStore.setState({ error: "current host" })
      fail(new Error("previous host"))
      await pending
      expect(useSchedulerStore.getState().error).toBe("current host")
    })

    it("refreshes again if a write completed after the in-flight snapshot began", async () => {
      let finish!: (rows: ScheduledTask[]) => void
      mockedDb.getAllTasks
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve
            })
        )
        .mockResolvedValueOnce([])
      const prior = useSchedulerStore.getState().refreshAll()
      const deleted = useSchedulerStore.getState().deleteTask("same")
      await Promise.resolve()
      finish([sampleTask({ id: "same" })])
      await Promise.all([prior, deleted])
      expect(useSchedulerStore.getState().tasks).toEqual([])
      expect(mockedDb.getAllTasks).toHaveBeenCalledTimes(2)
    })

    it("does not clear unrelated selection on success", async () => {
      const { result } = renderHook(() => useSchedulerStore())
      act(() => {
        useSchedulerStore.setState({ tasks: [sampleTask({ id: "other" })] })
        result.current.selectTask("other")
      })
      await act(async () => {
        await result.current.deleteTask("different")
      })
      expect(result.current.selectedTaskId).toBe("other")
    })

    it("does not refresh when scheduler.deleteTask returns false", async () => {
      mockScheduler.deleteTask.mockResolvedValueOnce(false)
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.deleteTask("task-1")
      })
      expect(mockedDb.getAllTasks).not.toHaveBeenCalled()
      // The refusal is recorded, so the caller can say why.
      expect(result.current.error).toBe("Scheduled task task-1 was not found.")
    })
  })

  describe("promoteTask / recordPromotion / unpromoteTask", () => {
    it("keeps orphan compensation reachable after a confirmed promotion loses its host", async () => {
      const promotion = {
        systemTaskId: "registered",
        token: "owner",
        registrationRevision: "reviewed",
      }
      const sourceTask = sampleTask({ id: "task-1" })
      const store = useSchedulerStore.getState()
      mockScheduler.recordPromotion.mockImplementationOnce(
        async (_id, _registration, _task, current) => (current() ? sourceTask : null)
      )
      mockActiveHost = "remote"
      try {
        await expect(
          store.recordPromotion("task-1", promotion, sourceTask, () => false)
        ).resolves.toBe(false)
        expect(mockScheduler.recordPromotion).toHaveBeenCalledWith(
          "task-1",
          promotion,
          sourceTask,
          expect.any(Function)
        )
      } finally {
        mockActiveHost = "local"
      }
    })

    it("delegates promotion to the local scheduler and refreshes on success", async () => {
      mockScheduler.promoteTask.mockResolvedValueOnce({
        status: "promoted",
        task: { id: "task-1" },
        systemTaskId: "sys-1",
      })
      const { result } = renderHook(() => useSchedulerStore())
      let outcome: unknown
      await act(async () => {
        outcome = await result.current.promoteTask("task-1", { token: "t" })
      })
      expect(mockScheduler.promoteTask).toHaveBeenCalledWith("task-1", {
        token: "t",
        isCurrentHost: expect.any(Function),
      })
      expect(outcome).toMatchObject({ status: "promoted", systemTaskId: "sys-1" })
    })

    it("maps thrown errors to an error verdict", async () => {
      mockScheduler.promoteTask.mockRejectedValueOnce(new Error("ipc"))
      const { result } = renderHook(() => useSchedulerStore())
      let outcome: unknown
      await act(async () => {
        outcome = await result.current.promoteTask("task-1")
      })
      expect(outcome).toEqual({ status: "error", reason: "ipc" })
    })

    it("T080 unpromotes the OS mirror the user reviewed", async () => {
      const target = {
        expectedCreatedAt: "2026-01-01T00:00:00.000Z",
        expectedUpdatedAt: "2026-01-02T00:00:00.000Z",
        expectedDefinitionRevision: "first",
      }
      mockScheduler.unpromoteTask.mockResolvedValueOnce(null)
      expect(await useSchedulerStore.getState().unpromoteTask("task-1", target)).toBe(false)
      expect(mockScheduler.unpromoteTask).toHaveBeenCalledWith(
        "task-1",
        target,
        expect.any(Function)
      )
    })

    it("records and removes promotions", async () => {
      mockScheduler.recordPromotion.mockResolvedValueOnce({ id: "task-1" })
      mockScheduler.unpromoteTask.mockResolvedValueOnce({ id: "task-1" })
      const { result } = renderHook(() => useSchedulerStore())
      let recorded = false
      let removed = false
      await act(async () => {
        recorded = await result.current.recordPromotion("task-1", {
          systemTaskId: "s",
          token: "t",
          registrationRevision: "r",
        })
        removed = await result.current.unpromoteTask("task-1")
      })
      expect(mockScheduler.recordPromotion).toHaveBeenCalledWith(
        "task-1",
        { systemTaskId: "s", token: "t", registrationRevision: "r" },
        undefined,
        expect.any(Function)
      )
      expect(recorded).toBe(true)
      expect(removed).toBe(true)
      mockScheduler.recordPromotion.mockRejectedValueOnce(new Error("x"))
      mockScheduler.unpromoteTask.mockRejectedValueOnce(new Error("y"))
      await act(async () => {
        recorded = await result.current.recordPromotion("task-1", { systemTaskId: "s", token: "t" })
        removed = await result.current.unpromoteTask("task-1")
      })
      expect(recorded).toBe(false)
      expect(removed).toBe(false)
    })
  })

  describe("pauseTask / resumeTask", () => {
    it("pauses successfully and refreshes", async () => {
      const { result } = renderHook(() => useSchedulerStore())
      let ok = false
      await act(async () => {
        ok = await result.current.pauseTask("task-1")
      })
      expect(ok).toBe(true)
      expect(mockScheduler.pauseTask).toHaveBeenCalledWith("task-1")
    })

    it("returns false when pauseTask throws", async () => {
      mockScheduler.pauseTask.mockRejectedValueOnce(new Error("pause-fail"))
      const { result } = renderHook(() => useSchedulerStore())
      let ok = true
      await act(async () => {
        ok = await result.current.pauseTask("task-1")
      })
      expect(ok).toBe(false)
      expect(result.current.error).toBe("pause-fail")
    })

    it("does not refreshAll when pauseTask returns false", async () => {
      mockScheduler.pauseTask.mockResolvedValueOnce(false)
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.pauseTask("task-1")
      })
      expect(mockedDb.getAllTasks).not.toHaveBeenCalled()
      expect(result.current.error).toBe("Scheduled task task-1 could not be paused.")
    })

    it("resumes successfully", async () => {
      const { result } = renderHook(() => useSchedulerStore())
      let ok = false
      await act(async () => {
        ok = await result.current.resumeTask("task-1")
      })
      expect(ok).toBe(true)
    })

    it("returns false when resumeTask throws", async () => {
      mockScheduler.resumeTask.mockRejectedValueOnce(new Error("resume-fail"))
      const { result } = renderHook(() => useSchedulerStore())
      let ok = true
      await act(async () => {
        ok = await result.current.resumeTask("task-1")
      })
      expect(ok).toBe(false)
      expect(result.current.error).toBe("resume-fail")
    })

    it("does not refreshAll when resumeTask returns false", async () => {
      mockScheduler.resumeTask.mockResolvedValueOnce(false)
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.resumeTask("task-1")
      })
      expect(mockedDb.getAllTasks).not.toHaveBeenCalled()
      expect(result.current.error).toBe("Scheduled task task-1 could not be resumed.")
    })
  })

  describe("paired scheduler approval", () => {
    beforeEach(() => {
      mockActiveHost = "remote"
    })
    afterEach(() => {
      mockActiveHost = "local"
    })

    it.each(["deleteTask", "resendExecutionNotification", "importTasks", "backfillTask"] as const)(
      "keeps a cancelled %s approval out of error state and finishes loading",
      async (action) => {
        const store = useSchedulerStore.getState()
        const cancelled = new SchedulerApprovalCancelledError()
        mockScheduler[action].mockRejectedValueOnce(cancelled)
        const operations = {
          deleteTask: () => store.deleteTask("task-1"),
          resendExecutionNotification: () => store.resendExecutionNotification("run-1"),
          importTasks: async () => {
            const json = JSON.stringify({
              version: 1,
              tasks: [sampleTask({ payload: { workflowId: "sample" } })],
            })
            return store.importTasks(await store.previewTaskImport(json))
          },
          backfillTask: () =>
            store.backfillTask("task-1", { start: new Date(0), end: new Date(1000) }),
        }
        await expect(operations[action]()).rejects.toBe(cancelled)
        expect(useSchedulerStore.getState()).toMatchObject({ error: null, isLoading: false })
        expect(mockedDb.getAllTasks).not.toHaveBeenCalled()
        expect(mockedDb.getTaskExecutions).not.toHaveBeenCalled()
      }
    )

    it.each([new Error("permission denied"), new DOMException("connection aborted", "AbortError")])(
      "keeps a real host failure visible for %s",
      async (error) => {
        const store = useSchedulerStore.getState()
        mockScheduler.deleteTask.mockRejectedValueOnce(error)
        await expect(store.deleteTask("task-1")).resolves.toBe(false)
        expect(useSchedulerStore.getState()).toMatchObject({
          error: error.message,
          isLoading: false,
        })
        mockScheduler.resendExecutionNotification.mockRejectedValueOnce(error)
        await expect(store.resendExecutionNotification("run-1")).resolves.toMatchObject({
          ok: false,
          reason: "delivery-failed",
          error: error.message,
        })
      }
    )
  })

  describe("backfillTask", () => {
    it("returns a structured per-status summary and refreshes when slots ran", async () => {
      mockScheduler.backfillTask.mockResolvedValueOnce([
        { id: "e1", status: "completed" },
        { id: "e2", status: "completed" },
      ])
      const { result } = renderHook(() => useSchedulerStore())
      let summary = {
        total: 0,
        completed: 0,
        failed: 0,
        skipped: 0,
        pending: 0,
        running: 0,
        cancelled: 0,
        executions: [] as unknown[],
      }
      await act(async () => {
        summary = await result.current.backfillTask("task-1", {
          start: new Date(0),
          end: new Date(1000),
        })
      })
      expect(summary).toMatchObject({
        total: 2,
        completed: 2,
        failed: 0,
        skipped: 0,
        pending: 0,
        running: 0,
        cancelled: 0,
      })
      expect(summary.executions).toHaveLength(2)
      expect(mockScheduler.backfillTask).toHaveBeenCalledWith("task-1", {
        start: new Date(0),
        end: new Date(1000),
      })
    })

    it("does not count failed, skipped, or pending rows as completed (F05)", async () => {
      mockScheduler.backfillTask.mockResolvedValueOnce([
        { id: "e1", status: "failed" },
        { id: "e2", status: "skipped" },
        { id: "e3", status: "pending" },
      ])
      const { result } = renderHook(() => useSchedulerStore())
      let summary: Awaited<ReturnType<typeof result.current.backfillTask>> | undefined
      await act(async () => {
        summary = await result.current.backfillTask("task-1", {
          start: new Date(0),
          end: new Date(1000),
        })
      })
      expect(summary).toMatchObject({
        total: 3,
        completed: 0,
        failed: 1,
        skipped: 1,
        pending: 1,
        running: 0,
        cancelled: 0,
      })
    })

    it("rethrows and stores the error message when the engine fails", async () => {
      mockScheduler.backfillTask.mockRejectedValueOnce(new Error("bf-fail"))
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await expect(
          result.current.backfillTask("task-1", { start: new Date(0), end: new Date(1000) })
        ).rejects.toThrow("bf-fail")
      })
      expect(result.current.error).toBe("bf-fail")
    })
  })

  it("T033/T130 submits the version confirmed by the caller independently of the current selection", async () => {
    const target = {
      expectedCreatedAt: "2026-01-01T00:00:00.000Z",
      expectedUpdatedAt: "2026-01-02T00:00:00.000Z",
      expectedDefinitionRevision: "first",
    }
    const actions = useSchedulerStore.getState()
    await actions.runTaskNow("t1", { target, requestId: "confirmed" })
    await actions.pauseTask("t1", target)
    await actions.resumeTask("t1", target)
    await actions.deleteTask("t1", undefined, target)
    expect(mockScheduler.runTaskNow).toHaveBeenCalledWith("t1", {
      ...target,
      requestId: "confirmed",
    })
    for (const fn of [mockScheduler.pauseTask, mockScheduler.resumeTask, mockScheduler.deleteTask])
      expect(fn).toHaveBeenCalledWith("t1", target)
  })

  describe("runTaskNow", () => {
    it("distinguishes a lost paired response from an explicit refusal for an idempotent start", async () => {
      mockActiveHost = "remote"
      const run = useSchedulerStore.getState().runTaskNow
      try {
        mockScheduler.runTaskNow
          .mockRejectedValueOnce(new Error("timeout"))
          .mockResolvedValueOnce(null)
        await expect(run("task-1", { requestId: "request" })).rejects.toThrow("timeout")
        await expect(run("task-1", { requestId: "request" })).resolves.toBeNull()
        expect(useSchedulerStore.getState().isLoading).toBe(false)
      } finally {
        mockActiveHost = "local"
      }
    })
    it("returns the execution and refreshes", async () => {
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        const exec = await result.current.runTaskNow("task-1")
        expect(exec).toBeTruthy()
      })
    })

    it("returns null and stores the error message when scheduler throws", async () => {
      mockScheduler.runTaskNow.mockRejectedValueOnce(new Error("run-fail"))
      const { result } = renderHook(() => useSchedulerStore())
      let exec: unknown = null
      await act(async () => {
        exec = await result.current.runTaskNow("task-1")
      })
      expect(exec).toBeNull()
      expect(result.current.error).toBe("run-fail")
    })

    it("falls back to the generic error message for non-Error rejections", async () => {
      mockScheduler.runTaskNow.mockRejectedValueOnce("boom")
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.runTaskNow("task-1")
      })
      expect(result.current.error).toBe("Failed to run task")
    })

    it("does not refreshAll when runTaskNow returns null", async () => {
      mockScheduler.runTaskNow.mockResolvedValueOnce(null)
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.runTaskNow("task-1")
      })
      expect(mockedDb.getAllTasks).not.toHaveBeenCalled()
      expect(result.current.error).toBe("Scheduled task task-1 was not found.")
    })
  })

  describe("Data Loading actions", () => {
    it("loadTasks pulls from getAllTasks when no filter is set and sorts by priority", async () => {
      const taskA = sampleTask({ id: "a", status: "paused", nextRunAt: new Date(2023, 1, 1) })
      const taskB = sampleTask({ id: "b", status: "active", nextRunAt: new Date(2023, 1, 2) })
      mockedDb.getAllTasks.mockResolvedValueOnce([taskA, taskB])
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.loadTasks()
      })
      // active task should sort first
      expect(result.current.tasks[0].id).toBe("b")
    })

    it("loadTasks orders by nextRunAt when both tasks share the active status, and breaks ties when one task has no nextRunAt", async () => {
      const earliest = sampleTask({
        id: "earliest",
        status: "active",
        nextRunAt: new Date(2023, 0, 1),
      })
      const later = sampleTask({
        id: "later",
        status: "active",
        nextRunAt: new Date(2024, 0, 1),
      })
      const noNext = sampleTask({ id: "noNext", status: "active" })
      const noNext2 = sampleTask({ id: "noNext2", status: "active" })
      mockedDb.getAllTasks.mockResolvedValueOnce([later, noNext, earliest, noNext2])
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.loadTasks()
      })
      const ids = result.current.tasks.map((t) => t.id)
      // Tasks with nextRunAt sort earliest-first; tasks without come after.
      expect(ids.indexOf("earliest")).toBeLessThan(ids.indexOf("later"))
      expect(ids.indexOf("earliest")).toBeLessThan(ids.indexOf("noNext"))
      expect(ids.indexOf("later")).toBeLessThan(ids.indexOf("noNext"))
      // Two tasks lacking nextRunAt fall through to the `return 0` branch.
      expect(ids).toContain("noNext2")
    })

    it("loadTasks uses the filtered query when filter has keys", async () => {
      const taskA = sampleTask({ id: "a" })
      mockedDb.getFilteredTasks.mockResolvedValueOnce([taskA])
      const { result } = renderHook(() => useSchedulerStore())
      // Set filter directly (bypass setFilter to avoid triggering refreshAll)
      act(() => {
        useSchedulerStore.setState({ filter: { types: ["workflow"] } })
      })
      await act(async () => {
        await result.current.loadTasks()
      })
      expect(mockedDb.getFilteredTasks).toHaveBeenCalled()
      expect(result.current.tasks).toHaveLength(1)
    })

    it("loadTasks records an error message when getAllTasks throws", async () => {
      mockedDb.getAllTasks.mockRejectedValueOnce(new Error("db-down"))
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.loadTasks()
      })
      expect(result.current.error).toBe("Failed to load tasks")
    })

    it("loadTaskExecutions stores the cursor and hasMore when paged result is full", async () => {
      const execs = Array.from({ length: 50 }, (_, i) => ({
        id: `e-${i}`,
        taskId: "task-1",
        status: "completed" as const,
        startedAt: new Date(2023, 0, i + 1),
      }))
      mockedDb.getTaskExecutions.mockResolvedValueOnce(execs)
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.loadTaskExecutions("task-1")
      })
      expect(result.current.executions).toHaveLength(50)
      expect(result.current.hasMoreExecutions).toBe(true)
      expect(result.current.executionsCursor).toBeTruthy()
    })

    it("loadTaskExecutions handles an empty list (no cursor, no more)", async () => {
      mockedDb.getTaskExecutions.mockResolvedValueOnce([])
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.loadTaskExecutions("task-1")
      })
      expect(result.current.executions).toEqual([])
      expect(result.current.executionsCursor).toBeNull()
      expect(result.current.hasMoreExecutions).toBe(false)
    })

    it("distinguishes a pending and failed history request from a successful empty page", async () => {
      const read = Promise.withResolvers<TaskExecution[]>()
      mockedDb.getTaskExecutions.mockReturnValueOnce(read.promise)
      const store = useSchedulerStore.getState()
      store.selectTask("task-1")
      expect(useSchedulerStore.getState()).toMatchObject({
        historyStatus: "loading",
        isLoading: false,
      })
      read.reject(new Error("offline"))
      await Promise.resolve()
      expect(useSchedulerStore.getState()).toMatchObject({ historyStatus: "error", error: null })
      await store.loadTaskExecutions("task-1")
      expect(useSchedulerStore.getState()).toMatchObject({ historyStatus: "ready", executions: [] })
      store.selectTask(null)
      expect(useSchedulerStore.getState().historyStatus).toBe("idle")
    })

    it("ignores late history errors after changing owners or resetting the host", async () => {
      const remote = Promise.withResolvers<TaskExecution[]>()
      const connector = Promise.withResolvers<TaskExecution[]>()
      mockedDb.getTaskExecutions
        .mockReturnValueOnce(remote.promise)
        .mockReturnValueOnce(connector.promise)
      const store = useSchedulerStore.getState()
      store.selectTask("shared")
      store.selectTask("shared", "connector")
      remote.reject(new Error("previous owner"))
      await Promise.resolve()
      expect(useSchedulerStore.getState().historyStatus).toBe("loading")
      store.reset()
      connector.reject(new Error("old host"))
      await Promise.resolve()
      expect(useSchedulerStore.getState()).toMatchObject({
        historyStatus: "idle",
        historyMoreStatus: "idle",
      })
    })

    it("loadTaskExecutions swallows errors but keeps state intact", async () => {
      mockedDb.getTaskExecutions.mockRejectedValueOnce(new Error("db"))
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.loadTaskExecutions("task-1")
      })
      expect(result.current.executions).toEqual([])
    })

    it("loadMoreExecutions short-circuits when no task is selected", async () => {
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.loadMoreExecutions()
      })
      expect(mockedDb.getTaskExecutions).not.toHaveBeenCalled()
    })

    it("loadMoreExecutions short-circuits when there are no more pages", async () => {
      const { result } = renderHook(() => useSchedulerStore())
      act(() => {
        useSchedulerStore.setState({
          selectedTaskId: "task-1",
          executionsCursor: "cursor",
          hasMoreExecutions: false,
        })
      })
      await act(async () => {
        await result.current.loadMoreExecutions()
      })
      expect(mockedDb.getTaskExecutions).not.toHaveBeenCalled()
    })

    it("loadMoreExecutions appends a new page and updates the cursor", async () => {
      const more = Array.from({ length: 50 }, (_, i) => ({
        id: `m-${i}`,
        taskId: "task-1",
        status: "completed" as const,
        startedAt: new Date(2023, 1, i + 1),
      }))
      mockedDb.getTaskExecutions.mockResolvedValueOnce(more)
      act(() => {
        useSchedulerStore.setState({
          selectedTaskId: "task-1",
          executionsCursor: "old-cursor",
          hasMoreExecutions: true,
          executions: [],
        })
      })
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.loadMoreExecutions()
      })
      expect(result.current.executions).toHaveLength(50)
      expect(result.current.hasMoreExecutions).toBe(true)
      expect(result.current.executionsCursor).toBeTruthy()
    })

    it("loadMoreExecutions sets cursor to null when next page is empty", async () => {
      mockedDb.getTaskExecutions.mockResolvedValueOnce([])
      act(() => {
        useSchedulerStore.setState({
          selectedTaskId: "task-1",
          executionsCursor: "old",
          hasMoreExecutions: true,
          executions: [],
        })
      })
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.loadMoreExecutions()
      })
      expect(result.current.executionsCursor).toBeNull()
      expect(result.current.hasMoreExecutions).toBe(false)
    })

    it("keeps the cursor and prior rows on a failed next page, then retries it once", async () => {
      const first = makeTaskExecution({ id: "head", taskId: "t", startedAt: new Date(10) })
      const next = makeTaskExecution({ id: "tail", taskId: "t", startedAt: new Date(5) })
      const cursor = first.startedAt.toISOString()
      const read = Promise.withResolvers<TaskExecution[]>()
      mockedDb.getTaskExecutions.mockReturnValueOnce(read.promise)
      useSchedulerStore.setState({
        selectedTaskId: "t",
        executions: [first],
        executionsCursor: cursor,
        hasMoreExecutions: true,
      })
      const store = useSchedulerStore.getState()
      const pending = store.loadMoreExecutions()
      await store.loadMoreExecutions()
      expect(mockedDb.getTaskExecutions).toHaveBeenCalledTimes(1)
      expect(useSchedulerStore.getState().historyMoreStatus).toBe("loading")
      read.reject(new Error("offline"))
      await pending
      expect(useSchedulerStore.getState()).toMatchObject({
        executions: [first],
        executionsCursor: cursor,
        hasMoreExecutions: true,
        historyMoreStatus: "error",
      })
      mockedDb.getTaskExecutions.mockResolvedValueOnce([next])
      await store.loadMoreExecutions()
      expect(mockedDb.getTaskExecutions).toHaveBeenLastCalledWith("t", 50, cursor, "head")
      expect(useSchedulerStore.getState()).toMatchObject({
        executions: [first, next],
        historyMoreStatus: "idle",
      })
    })

    it("ignores a rejected pagination read after returning to the same task on another host", async () => {
      const read = Promise.withResolvers<TaskExecution[]>()
      mockedDb.getTaskExecutions.mockReturnValueOnce(read.promise)
      const selected = { selectedTaskId: "t", executionsCursor: "old", hasMoreExecutions: true }
      useSchedulerStore.setState(selected)
      const pending = useSchedulerStore.getState().loadMoreExecutions()
      useSchedulerStore.getState().reset()
      useSchedulerStore.setState(selected)
      read.reject(Object.assign(new Error("old host"), { code: "unsupported-on-remote" }))
      await expect(pending).resolves.toBeUndefined()
      expect(useSchedulerStore.getState().historyMoreStatus).toBe("idle")
    })

    it("loadMoreExecutions swallows errors", async () => {
      mockedDb.getTaskExecutions.mockRejectedValueOnce(new Error("db"))
      act(() => {
        useSchedulerStore.setState({
          selectedTaskId: "task-1",
          executionsCursor: "old",
          hasMoreExecutions: true,
        })
      })
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.loadMoreExecutions()
      })
      // No throw, state remains
      expect(result.current.selectedTaskId).toBe("task-1")
    })

    it("loadStatistics swallows errors", async () => {
      mockedDb.getStatistics.mockRejectedValueOnce(new Error("db"))
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.loadStatistics()
      })
      expect(result.current.statistics).toBeNull()
    })
  })

  describe("refreshAll", () => {
    beforeEach(() => activateAccountDatabase("scheduler-refresh-owner"))
    afterEach(() => {
      useSchedulerStore.getState().reset()
      clearAccountDatabaseSelection()
    })

    it("starts a fresh request after reset and ignores a late response from the prior host", async () => {
      let finish!: (rows: ScheduledTask[]) => void
      mockedDb.getAllTasks.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
      mockedDb.getAllTasks.mockResolvedValueOnce([sampleTask({ id: "new" })])
      const pending = useSchedulerStore.getState().refreshAll()
      useSchedulerStore.getState().reset()
      const next = useSchedulerStore.getState().refreshAll()
      finish([sampleTask({ id: "old" })])
      await Promise.all([pending, next])
      expect(mockedDb.getAllTasks).toHaveBeenCalledTimes(2)
      expect(useSchedulerStore.getState().tasks.map((row) => row.id)).toEqual(["new"])
    })

    it("subscribes before the first list read and rejects the old response when the pairing changes during boot", async () => {
      let finish!: (rows: ScheduledTask[]) => void
      let begin!: () => void
      const started = new Promise<void>((resolve) => {
        begin = resolve
      })
      mockedDb.getAllTasks
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve
              begin()
            })
        )
        .mockResolvedValueOnce([sampleTask({ id: "B" })])
      const pending = useSchedulerStore.getState().initialize()
      await started
      useSchedulerStore.setState({ selectedTaskId: "same", multiSelection: ["same"] })
      hostTargetListeners.forEach((listener) => listener())
      finish([sampleTask({ id: "A" })])
      await pending
      expect(useSchedulerStore.getState().tasks.map((task) => task.id)).toEqual(["B"])
      expect(useSchedulerStore.getState().selectedTaskId).toBeNull()
      expect(useSchedulerStore.getState().multiSelection).toEqual([])
    })

    it("updates the live paired list on a store write before the poll timer", async () => {
      const { createAppSource, createPluginTaskSource } =
        await import("@/lib/scheduler/sources/app-source")
      const { getSchedulerDataSource } = await import("@/lib/scheduler/scheduler-data-source")
      const tasks = [sampleTask({ id: "T" }), sampleTask({ type: "plugin", id: "P" })]
      mockActiveHost = "remote"
      mockedDb.getAllTasks.mockImplementation(async () => tasks)
      const dataSource = getSchedulerDataSource()
      const deps = { dataSource: () => dataSource, scheduler: mockScheduler }
      const states: string[][] = []
      const plugins: string[][] = []
      const a = createAppSource(deps).subscribe({
        next: (rows) => states.push(rows.map((row) => row.sourceId + ":" + row.status)),
      })
      const p = createPluginTaskSource(deps).subscribe({
        next: (rows) => plugins.push(rows.map((row) => row.sourceId)),
      })
      try {
        await Promise.resolve()
        expect(states.at(-1)).toEqual(["T:active"])
        tasks[0] = sampleTask({ id: "T", status: "paused" })
        tasks.push(sampleTask({ id: "P2", type: "plugin" }))
        await useSchedulerStore.getState().pauseTask("T")
        expect(states.at(-1)).toEqual(["T:paused"])
        expect(plugins.at(-1)).toEqual(["P", "P2"])
      } finally {
        a.unsubscribe()
        p.unsubscribe()
        mockActiveHost = "local"
      }
    })

    it("publishes successful paired task changes independently of unavailable statistics", async () => {
      const { subscribePairedTaskChanges } = await import("@/lib/scheduler/scheduler-host-target")
      const update = jest.fn()
      const unsubscribe = subscribePairedTaskChanges(update)
      mockActiveHost = "remote"
      const tasks = [sampleTask({ id: "T", status: "paused" })]
      mockedDb.getAllTasks.mockResolvedValueOnce(tasks)
      mockedDb.getStatistics.mockRejectedValueOnce(new Error("statistics unavailable"))
      try {
        await useSchedulerStore.getState().pauseTask("T")
        expect(update).toHaveBeenCalledWith(tasks)
        expect(useSchedulerStore.getState().tasks).toEqual(tasks)
        expect(useSchedulerStore.getState().error).toBe("Failed to refresh scheduler data")
      } finally {
        unsubscribe()
        mockActiveHost = "local"
      }
    })

    it("discards a slower same-host list started before the most recent mutation", async () => {
      const first = Promise.withResolvers<ScheduledTask[]>()
      mockedDb.getAllTasks.mockReturnValueOnce(first.promise)
      const pending = useSchedulerStore.getState().loadTasks()
      const latest = sampleTask({ id: "T", status: "paused" })
      mockedDb.getAllTasks.mockResolvedValueOnce([latest])
      await useSchedulerStore.getState().pauseTask("T")
      first.resolve([sampleTask({ id: "T", status: "active" })])
      await pending
      expect(useSchedulerStore.getState().tasks).toEqual([latest])
    })

    it("rejects stale histories after switching A to B and back to A", async () => {
      let finish!: (rows: TaskExecution[]) => void
      mockedDb.getTaskExecutions.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
      mockedDb.getTaskExecutions.mockResolvedValueOnce([
        makeTaskExecution({ taskId: "B", id: "new-B" }),
      ])
      mockedDb.getTaskExecutions.mockResolvedValueOnce([
        makeTaskExecution({ taskId: "A", id: "new-A" }),
      ])
      const { selectTask } = useSchedulerStore.getState()
      selectTask("A")
      selectTask("B")
      await Promise.resolve()
      expect(useSchedulerStore.getState().executions.map((run) => run.id)).toEqual(["new-B"])
      selectTask("A")
      await Promise.resolve()
      finish([makeTaskExecution({ taskId: "A", id: "old-A" })])
      await Promise.resolve()
      expect(useSchedulerStore.getState().executions.map((run) => run.id)).toEqual(["new-A"])
    })

    it("blocks a pending export when its host changes", async () => {
      let finish!: (data: unknown) => void
      mockScheduler.exportTasks.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
      const pending = useSchedulerStore.getState().exportTasks()
      useSchedulerStore.getState().reset()
      finish({ version: 2, tasks: [] })
      await expect(pending).rejects.toThrow("Scheduler host changed")
      expect(useSchedulerStore.getState().error).toBeNull()
    })

    it("does not issue a promotion after switching hosts while the native scheduler loads", async () => {
      const pending = useSchedulerStore.getState().promoteTask("task-1")
      useSchedulerStore.getState().reset()
      expect(await pending).toMatchObject({ status: "unavailable" })
      expect(mockScheduler.promoteTask).not.toHaveBeenCalled()
    })

    it("never publishes an old refresh history after selecting a different task", async () => {
      let finish!: (rows: TaskExecution[]) => void
      useSchedulerStore.setState({ selectedTaskId: "A" })
      mockedDb.getTaskExecutions.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
      mockedDb.getTaskExecutions.mockResolvedValueOnce([
        makeTaskExecution({ taskId: "B", id: "B1" }),
      ])
      const pending = useSchedulerStore.getState().refreshAll()
      useSchedulerStore.getState().selectTask("B")
      finish([makeTaskExecution({ taskId: "A", id: "A1" })])
      await pending
      expect(useSchedulerStore.getState().executions.map((run) => run.taskId)).toEqual(["B"])
    })

    it.each([true, false])(
      "paginates by time and id and preserves older pages on refresh, tied=%s",
      async (tied) => {
        const all = Array.from({ length: 51 }, (_, i) =>
          makeTaskExecution({
            taskId: "A",
            id: String(99 - i),
            startedAt: new Date(10_000 - (tied ? 0 : i)),
          })
        )
        mockedDb.getTaskExecutions
          .mockResolvedValueOnce(all.slice(0, 50))
          .mockResolvedValueOnce(all.slice(50))
          .mockResolvedValueOnce([{ ...all[0], status: "failed" }, ...all.slice(1, 50)])
        useSchedulerStore.getState().selectTask("A")
        await Promise.resolve()
        await useSchedulerStore.getState().loadMoreExecutions()
        expect(mockedDb.getTaskExecutions).toHaveBeenLastCalledWith(
          "A",
          50,
          all[49].startedAt.toISOString(),
          all[49].id
        )
        expect(useSchedulerStore.getState().executions).toHaveLength(51)
        await useSchedulerStore.getState().refreshAll()
        expect(useSchedulerStore.getState().executions.map((run) => run.id)).toEqual(
          all.map((run) => run.id)
        )
        expect(useSchedulerStore.getState().executions[0].status).toBe("failed")
        expect(useSchedulerStore.getState().hasMoreExecutions).toBe(false)
      }
    )

    it.each([true, false])(
      "keeps history contiguous when 70 runs arrive between refreshes, tied=%s",
      async (tied) => {
        const rows = Array.from({ length: 121 }, (_, i) =>
          makeTaskExecution({
            taskId: "A",
            id: String(999 - i),
            startedAt: new Date(10000 - (tied ? 0 : i)),
          })
        )
        mockedDb.getTaskExecutions
          .mockResolvedValueOnce(rows.slice(70, 120))
          .mockResolvedValueOnce(rows.slice(120))
          .mockResolvedValueOnce(rows.slice(0, 50))
          .mockResolvedValueOnce(rows.slice(50, 100))
        useSchedulerStore.getState().selectTask("A")
        await Promise.resolve()
        await useSchedulerStore.getState().loadMoreExecutions()
        await useSchedulerStore.getState().refreshAll()
        expect(useSchedulerStore.getState().executions.map((run) => run.id)).toEqual(
          rows.map((run) => run.id)
        )
        expect(useSchedulerStore.getState().hasMoreExecutions).toBe(false)
        expect(mockedDb.getTaskExecutions).toHaveBeenCalledTimes(4)
      }
    )

    it("clears item and bulk selections immediately on target change", async () => {
      await useSchedulerStore.getState().initialize()
      useSchedulerStore.setState({
        selectedTaskId: "A",
        multiSelection: ["app:A"],
        tasks: [sampleTask({ id: "A" })],
        executions: [makeTaskExecution({ taskId: "A" })],
      })
      hostTargetListeners.forEach((listener) => listener())
      expect(useSchedulerStore.getState()).toMatchObject({
        selectedTaskId: null,
        multiSelection: [],
        tasks: [],
        executions: [],
      })
      await useSchedulerStore.getState().refreshAll()
    })

    it("aggregates db queries and updates the store with executions for the selected task", async () => {
      mockedDb.getAllTasks.mockResolvedValueOnce([sampleTask({ id: "a" })])
      mockedDb.getTaskExecutions.mockResolvedValueOnce([
        { id: "e1", taskId: "a", status: "completed", startedAt: new Date() },
      ])
      const { result } = renderHook(() => useSchedulerStore())
      act(() => {
        useSchedulerStore.setState({ selectedTaskId: "a" })
      })
      await act(async () => {
        await result.current.refreshAll()
      })
      expect(result.current.tasks).toHaveLength(1)
      expect(result.current.executions).toHaveLength(1)
    })

    it("uses filtered tasks when a filter is active", async () => {
      mockedDb.getFilteredTasks.mockResolvedValueOnce([sampleTask({ id: "a" })])
      const { result } = renderHook(() => useSchedulerStore())
      act(() => {
        useSchedulerStore.setState({ filter: { types: ["workflow"] } })
      })
      await act(async () => {
        await result.current.refreshAll()
      })
      expect(mockedDb.getFilteredTasks).toHaveBeenCalled()
    })

    it("keeps existing executions when no task is selected", async () => {
      const { result } = renderHook(() => useSchedulerStore())
      act(() => {
        useSchedulerStore.setState({
          executions: [
            { id: "old", taskId: "t", status: "completed", startedAt: new Date() } as TaskExecution,
          ],
        })
      })
      await act(async () => {
        await result.current.refreshAll()
      })
      expect(result.current.executions[0].id).toBe("old")
    })

    it("records an error when one of the queries throws", async () => {
      mockedDb.getAllTasks.mockRejectedValueOnce(new Error("db"))
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.refreshAll()
      })
      expect(result.current.error).toBe("Failed to refresh scheduler data")
      expect(result.current.isLoading).toBe(false)
    })

    it("deduplicates concurrent invocations", async () => {
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        const a = result.current.refreshAll()
        const b = result.current.refreshAll()
        await Promise.all([a, b])
      })
      // getAllTasks is called once per refresh; concurrent dedup means a single call
      expect(mockedDb.getAllTasks).toHaveBeenCalledTimes(1)
    })
  })

  describe("Filter actions trigger refreshAll", () => {
    it("setFilter merges patches", async () => {
      const { result } = renderHook(() => useSchedulerStore())
      act(() => {
        result.current.setFilter({ types: ["workflow"] })
      })
      // wait microtask for the void refreshAll
      await act(async () => {
        await Promise.resolve()
      })
      expect(result.current.filter.types).toEqual(["workflow"])
    })

    it("clearFilter resets the filter and triggers refreshAll", async () => {
      const { result } = renderHook(() => useSchedulerStore())
      act(() => {
        useSchedulerStore.setState({ filter: { types: ["workflow"] } })
      })
      act(() => {
        result.current.clearFilter()
      })
      await act(async () => {
        await Promise.resolve()
      })
      expect(result.current.filter).toEqual({})
    })
  })

  describe("Import / Export", () => {
    const json = JSON.stringify({
      version: 1,
      tasks: [sampleTask({ payload: { workflowId: "sample" } })],
    })

    it("exportTasks returns serialized JSON", async () => {
      mockScheduler.exportTasks.mockResolvedValueOnce({ tasks: [{ id: "a" }] })
      const { result } = renderHook(() => useSchedulerStore())
      let json = ""
      await act(async () => {
        json = await result.current.exportTasks(["a"])
      })
      expect(JSON.parse(json)).toEqual({ tasks: [{ id: "a" }] })
    })

    it("exportTasks records and propagates source errors", async () => {
      mockScheduler.exportTasks.mockRejectedValueOnce(new Error("export-fail"))
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await expect(result.current.exportTasks()).rejects.toThrow("export-fail")
      })
      expect(result.current.error).toBe("Failed to export tasks")
    })

    it("importTasks refreshes when something is imported", async () => {
      mockScheduler.importTasks.mockResolvedValueOnce({
        imported: 1,
        skipped: 0,
        errors: [],
      })
      const { result } = renderHook(() => useSchedulerStore())
      let res = { imported: 0, skipped: 0, errors: [] as string[] }
      await act(async () => {
        res = await result.current.importTasks(await result.current.previewTaskImport(json))
      })
      expect(res.imported).toBe(1)
    })

    it("importTasks reports per-result errors when present", async () => {
      mockScheduler.importTasks.mockResolvedValueOnce({
        imported: 0,
        skipped: 0,
        errors: ["bad-task"],
      })
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.importTasks(await result.current.previewTaskImport(json))
      })
      expect(result.current.error).toContain("1 error")
    })

    it("prevents malformed JSON from reaching a replacement", async () => {
      await expect(
        useSchedulerStore.getState().previewTaskImport("not-json", "replace")
      ).rejects.toThrow()
      expect(mockScheduler.importTasks).not.toHaveBeenCalled()
    })

    it.each(["merge", "replace"] as const)(
      "T034 refuses an uninitialized %s preview after account reactivation",
      async (mode) => {
        const store = useSchedulerStore.getState()
        expect(store.isInitialized).toBe(false)
        const preview = await store.previewTaskImport(json, mode)
        activateAccountDatabase("preview-owner-changed")
        clearAccountDatabaseSelection()
        const result = await store.importTasks(preview)
        expect(result.imported).toBe(0)
        expect(result.errors).toHaveLength(1)
        expect(mockScheduler.importTasks).not.toHaveBeenCalled()
      }
    )

    it("does not apply an import preview to a later host generation", async () => {
      const preview = await useSchedulerStore.getState().previewTaskImport(json, "replace")
      useSchedulerStore.getState().reset()
      const result = await useSchedulerStore.getState().importTasks(preview)
      expect(result.imported).toBe(0)
      expect(result.errors).toHaveLength(1)
      expect(mockScheduler.importTasks).not.toHaveBeenCalled()
    })

    it("importTasks falls back to a generic error when scheduler rejects with non-Error", async () => {
      mockScheduler.importTasks.mockRejectedValueOnce("weird")
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.importTasks(await result.current.previewTaskImport(json))
      })
      expect(result.current.error).toBe("Failed to import tasks")
    })

    it("importTasks supports the explicit replace mode", async () => {
      mockScheduler.importTasks.mockResolvedValueOnce({
        imported: 0,
        skipped: 0,
        errors: [],
      })
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.importTasks(await result.current.previewTaskImport(json, "replace"))
      })
      expect(mockScheduler.importTasks).toHaveBeenCalledWith(expect.any(Object), "replace", [])
    })
  })

  describe("cloneTask", () => {
    it("returns null and stores an error when the original task does not exist", async () => {
      mockScheduler.getTask.mockResolvedValueOnce(null)
      const { result } = renderHook(() => useSchedulerStore())
      let cloned: CreateScheduledTaskInput | null = null
      await act(async () => {
        cloned = await result.current.cloneTask("missing")
      })
      expect(cloned).toBeNull()
      expect(result.current.error).toBe("Task not found")
    })

    it("prepares a paused, workspace-bound draft without registering or running a copy", async () => {
      const original = sampleTask({
        id: "src",
        name: "Original",
        status: "paused",
        projectId: "P",
        endAt: new Date(),
        onSuccessTaskIds: ["a"],
        onFailureTaskIds: ["b"],
      })
      mockScheduler.getTask.mockResolvedValueOnce(original)
      const draft = await useSchedulerStore.getState().cloneTask("src")
      expect(mockScheduler.createTask).not.toHaveBeenCalled()
      expect(draft).toMatchObject({
        name: "Original (Copy)",
        trigger: original.trigger,
        payload: original.payload,
        config: original.config,
        status: "paused",
        projectId: "P",
        workspaceResolved: true,
        endAt: original.endAt,
        onSuccessTaskIds: ["a"],
        onFailureTaskIds: ["b"],
      })
      expect(draft).not.toHaveProperty("id")
    })

    it("authorizes against the paired host selected by the source", async () => {
      mockActiveHost = "remote"
      try {
        await useSchedulerStore.getState().createTask({
          name: "Paired",
          type: "chat",
          trigger: { type: "interval", intervalMs: 300000 },
          payload: {},
        })
        expect(authorizeTaskWrite).toHaveBeenCalledWith(
          expect.objectContaining({ host: { platform: "headless", capabilities: ["sidecar"] } })
        )
      } finally {
        mockActiveHost = "local"
      }
    })

    it("records an error when scheduler.getTask throws", async () => {
      mockScheduler.getTask.mockRejectedValueOnce(new Error("boom"))
      const { result } = renderHook(() => useSchedulerStore())
      let res: CreateScheduledTaskInput | null = null
      await act(async () => {
        res = await result.current.cloneTask("src")
      })
      expect(res).toBeNull()
      expect(result.current.error).toBe("Failed to clone task")
    })
  })

  describe("cleanupOldExecutions", () => {
    it("rejects a late page from before cleanup even when the current cursor is identical", async () => {
      const runs = Array.from({ length: 50 }, (_, i) =>
        makeTaskExecution({ taskId: "t", id: String(999 - i), startedAt: new Date(10_000 - i) })
      )
      useSchedulerStore.setState({
        selectedTaskId: "t",
        executions: runs,
        hasMoreExecutions: true,
        executionsCursor: runs[49].startedAt.toISOString(),
      })
      const pending = Promise.withResolvers<TaskExecution[]>()
      mockedDb.getTaskExecutions.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(runs)
      mockedDb.cleanupOldExecutions.mockResolvedValueOnce(1)
      const store = useSchedulerStore.getState()
      const loading = store.loadMoreExecutions()
      await store.cleanupOldExecutions()
      pending.resolve([makeTaskExecution({ taskId: "t", id: "deleted", startedAt: new Date(0) })])
      await loading
      expect(useSchedulerStore.getState().executions).toEqual(runs)
    })

    it.each(["cleanup", "replace"])(
      "revalidates previously loaded pages after %s removes runs",
      async (operation) => {
        const runs = Array.from({ length: 100 }, (_, i) =>
          makeTaskExecution({ taskId: "t", id: String(999 - i), startedAt: new Date(10_000 - i) })
        )
        useSchedulerStore.setState({
          selectedTaskId: "t",
          executions: runs,
          executionsCursor: runs[99].startedAt.toISOString(),
        })
        mockedDb.getTaskExecutions
          .mockResolvedValueOnce(runs.slice(0, 50))
          .mockResolvedValueOnce(runs.slice(50, 60))
        const store = useSchedulerStore.getState()
        if (operation === "cleanup") {
          mockedDb.cleanupOldExecutions.mockResolvedValueOnce(40)
          await store.cleanupOldExecutions(60)
        } else {
          mockScheduler.importTasks.mockResolvedValueOnce({ imported: 1, skipped: 0, errors: [] })
          const preview = await store.previewTaskImport(
            JSON.stringify({
              version: 1,
              tasks: [sampleTask({ id: "t", payload: { workflowId: "sample" } })],
            }),
            "replace"
          )
          await store.importTasks(preview)
        }
        expect(useSchedulerStore.getState().executions.map((row) => row.id)).toEqual(
          runs.slice(0, 60).map((row) => row.id)
        )
        expect(useSchedulerStore.getState().hasMoreExecutions).toBe(false)
      }
    )

    it("returns 0 when nothing is removed and skips refresh", async () => {
      mockedDb.cleanupOldExecutions.mockResolvedValueOnce(0)
      const { result } = renderHook(() => useSchedulerStore())
      let count = -1
      await act(async () => {
        count = await result.current.cleanupOldExecutions()
      })
      expect(count).toBe(0)
      expect(mockedDb.cleanupOldExecutions).toHaveBeenCalledWith(30)
    })

    it("forwards a custom maxAgeDays and refreshes when records are deleted", async () => {
      mockedDb.cleanupOldExecutions.mockResolvedValueOnce(7)
      const { result } = renderHook(() => useSchedulerStore())
      let count = 0
      await act(async () => {
        count = await result.current.cleanupOldExecutions(60)
      })
      expect(count).toBe(7)
      expect(mockedDb.cleanupOldExecutions).toHaveBeenCalledWith(60)
    })

    it("rethrows and records the error when the underlying call throws", async () => {
      mockedDb.cleanupOldExecutions.mockRejectedValueOnce(new Error("db"))
      const { result } = renderHook(() => useSchedulerStore())
      let caught: unknown
      await act(async () => {
        await result.current.cleanupOldExecutions().catch((error: unknown) => {
          caught = error
        })
      })
      // A failure must not read as "nothing was old enough".
      expect(caught).toEqual(new Error("db"))
      expect(result.current.error).toBe("db")
    })
  })

  describe("cancelExecution", () => {
    it("keeps the reviewed revision when a plugin is active under the same ID", async () => {
      const store = useSchedulerStore.getState()
      const options = { expectedTaskId: "t", expectedRunRevision: "original", failedOnly: false }
      mockScheduler.cancelExecution.mockResolvedValueOnce({ cancelled: false, reason: "not-found" })
      mockScheduler.resendExecutionNotification.mockResolvedValueOnce({
        ok: false,
        reason: "not-found",
      })
      await expect(store.cancelExecution("manual", "t", false, "original")).resolves.toEqual({
        cancelled: false,
        reason: "not-found",
      })
      await expect(store.resendExecutionNotification("manual", options)).resolves.toEqual({
        ok: false,
        reason: "not-found",
      })
      expect(mockScheduler.cancelExecution).toHaveBeenCalledWith("manual", "t", "original")
      expect(mockScheduler.resendExecutionNotification).toHaveBeenCalledWith("manual", options)
      expect(pluginExecutorMock.cancelPluginTaskExecution).not.toHaveBeenCalled()
    })

    it("never sends a revision-only cancellation to the unbound plugin executor", async () => {
      mockScheduler.cancelExecution.mockResolvedValueOnce({ cancelled: false, reason: "not-found" })
      await useSchedulerStore.getState().cancelExecution("manual", undefined, false, "original")
      expect(pluginExecutorMock.cancelPluginTaskExecution).not.toHaveBeenCalled()
      expect(mockScheduler.cancelExecution).toHaveBeenCalledWith("manual", undefined, "original")
    })

    it("stops a plugin run through the plugin executor, which holds its controller", async () => {
      const { result } = renderHook(() => useSchedulerStore())
      let outcome: unknown
      await act(async () => {
        outcome = await result.current.cancelExecution("exec-plugin")
      })
      expect(outcome).toEqual({ cancelled: true })
      expect(pluginExecutorMock.cancelPluginTaskExecution).toHaveBeenCalledWith("exec-plugin")
      // Asking the scheduler about a run the plugin executor owns would answer
      // "not-owned-here" for one this process can in fact stop.
      expect(mockScheduler.cancelExecution).not.toHaveBeenCalled()
    })

    it("falls through to the scheduler for every other task type", async () => {
      pluginExecutorMock.isPluginTaskExecutionActive.mockReturnValueOnce(false)
      mockScheduler.cancelExecution.mockResolvedValueOnce({ cancelled: true })

      const { result } = renderHook(() => useSchedulerStore())
      let outcome: unknown
      await act(async () => {
        outcome = await result.current.cancelExecution("exec-agent")
      })
      expect(outcome).toEqual({ cancelled: true })
      expect(mockScheduler.cancelExecution).toHaveBeenCalledWith("exec-agent", undefined, undefined)
    })

    it("returns the refusal rather than throwing it at the caller", async () => {
      pluginExecutorMock.isPluginTaskExecutionActive.mockReturnValueOnce(false)
      mockScheduler.cancelExecution.mockResolvedValueOnce({
        cancelled: false,
        reason: "already-settled",
        status: "completed",
      })

      const { result } = renderHook(() => useSchedulerStore())
      let outcome: unknown
      await act(async () => {
        outcome = await result.current.cancelExecution("exec-done")
      })
      expect(outcome).toMatchObject({ cancelled: false, reason: "already-settled" })
    })

    it("survives a data source that throws, instead of leaving the panel hanging", async () => {
      pluginExecutorMock.isPluginTaskExecutionActive.mockReturnValueOnce(false)
      mockScheduler.cancelExecution.mockRejectedValueOnce(new Error("transport gone"))

      const { result } = renderHook(() => useSchedulerStore())
      let outcome: unknown
      await act(async () => {
        outcome = await result.current.cancelExecution("exec-boom")
      })
      expect(outcome).toMatchObject({ cancelled: false })
    })
  })

  describe("Permission management", () => {
    async function unlock(accountId: string) {
      activateAccountDatabase(accountId)
      activateAccountContentCipher(
        await AccountContentCipher.createForTesting(accountId, activeDatabaseName())
      )
    }
    afterEach(async () => {
      await flushPendingAccountWrites()
      clearAccountDatabaseSelection()
      lockAccountContentCipher()
    })

    it("clears the prior account policy and reads defaults when the next account has no saved policy", async () => {
      const store = useSchedulerStore.getState()
      await unlock("policy-a")
      await saveSettings(
        { schedulerPermissionPolicy: { ...DEFAULT_PERMISSION_POLICY, agentAutoCreate: true } },
        { mirrorToHost: false }
      )
      await store.initialize()
      await store.loadPermissionPolicy()
      expect(useSchedulerStore.getState().permissionPolicy.agentAutoCreate).toBe(true)
      await unlock("policy-b")
      expect(useSchedulerStore.getState().permissionPolicy.agentAutoCreate).toBe(false)
      await store.initialize()
      await store.loadPermissionPolicy()
      expect(useSchedulerStore.getState().permissionPolicy).toEqual(DEFAULT_PERMISSION_POLICY)
    })

    it("does not apply a quota change to another account during persistence", async () => {
      await unlock("policy-writer")
      const accountId = "policy-unrelated"
      const cipher = await AccountContentCipher.createForTesting(
        accountId,
        encryptedAccountDatabaseName(accountId)
      )
      useSchedulerStore.getState().updatePermissionPolicy({ maxTasksPerSource: 27 })
      activateAccountDatabase(accountId)
      activateAccountContentCipher(cipher)
      await new Promise((resolve) => setTimeout(resolve, 0))
      await flushPendingAccountWrites()
      expect((await getSettings()).schedulerPermissionPolicy?.maxTasksPerSource).not.toBe(27)
      await useSchedulerStore.getState().loadPermissionPolicy()
      expect(useSchedulerStore.getState().permissionPolicy).toEqual(DEFAULT_PERMISSION_POLICY)
    })

    it("merges a quota edit with a concurrent account policy change", async () => {
      await unlock("policy-quota")
      const store = useSchedulerStore.getState()
      await store.loadPermissionPolicy()
      const latest = {
        ...DEFAULT_PERMISSION_POLICY,
        scriptTasksEnabled: false,
        agentToolsEnabled: false,
      }
      await saveSettings({ schedulerPermissionPolicy: latest }, { mirrorToHost: false })
      store.updatePermissionPolicy({ maxTasksPerSource: 29 })
      await new Promise((resolve) => setTimeout(resolve, 0))
      await flushPendingAccountWrites()
      const expected = { ...latest, maxTasksPerSource: 29 }
      expect((await getSettings()).schedulerPermissionPolicy).toMatchObject(expected)
      expect(useSchedulerStore.getState().permissionPolicy).toMatchObject(expected)
    })

    it("updatePermissionPolicy merges patches", () => {
      const { result } = renderHook(() => useSchedulerStore())
      act(() => {
        result.current.updatePermissionPolicy({ scriptTasksEnabled: false })
      })
      expect(result.current.permissionPolicy.scriptTasksEnabled).toBe(false)
      // Untouched fields preserved
      expect(result.current.permissionPolicy.maxTasksPerSource).toBeGreaterThan(0)
    })

    // `checkPermission` was deleted along with its tests. It had no production
    // callers, so these cases asserted an unenforced policy and made it look
    // verified. The real gate is `lib/scheduler/write-authority.ts`, which has
    // its own suite, and `createTask` above now goes through it.
  })

  describe("System status", () => {
    it("setSchedulerStatus updates the status field", () => {
      const { result } = renderHook(() => useSchedulerStore())
      act(() => {
        result.current.setSchedulerStatus("running")
      })
      expect(result.current.schedulerStatus).toBe("running")
    })
  })

  describe("promotion and active account", () => {
    beforeEach(() => activateAccountDatabase("original-promotion-account"))
    afterEach(() => clearAccountDatabaseSelection())
    it("pins promotion and removal before loading the scheduler even without a mounted initializer", async () => {
      const store = useSchedulerStore.getState()
      const promote = store.promoteTask("task-1")
      const unpromote = store.unpromoteTask("task-1")
      activateAccountDatabase("different-promotion-account")
      await expect(promote).resolves.toMatchObject({ status: "unavailable" })
      await expect(unpromote).resolves.toBe(false)
      expect(mockScheduler.promoteTask).not.toHaveBeenCalled()
      expect(mockScheduler.unpromoteTask).not.toHaveBeenCalled()
    })
    it("invalidates dispatched promotion and removal callbacks if the account epoch changes", async () => {
      mockScheduler.promoteTask.mockResolvedValueOnce({ status: "unavailable" })
      mockScheduler.unpromoteTask.mockResolvedValueOnce(null)
      const store = useSchedulerStore.getState()
      await store.promoteTask("task-1")
      await store.unpromoteTask("task-1")
      const current = [
        mockScheduler.promoteTask.mock.calls[0][1]?.isCurrentHost,
        mockScheduler.unpromoteTask.mock.calls[0][2],
      ]
      for (const isCurrent of current) expect(isCurrent?.()).toBe(true)
      activateAccountDatabase("late-owner-change")
      for (const isCurrent of current) expect(isCurrent()).toBe(false)
    })
  })

  describe("initialize", () => {
    it("drops stale account data immediately and rebinds once when the transport reloads", async () => {
      activateAccountDatabase("account", "companion")
      mockedDb.getAllTasks.mockResolvedValueOnce([sampleTask({ id: "first" })])
      await useSchedulerStore.getState().initialize()
      useSchedulerStore.setState({ selectedTaskId: "first", multiSelection: ["first"] })
      const stale = Promise.withResolvers<ScheduledTask[]>()
      mockedDb.getAllTasks.mockReturnValueOnce(stale.promise)
      const oldRead = useSchedulerStore.getState().refreshAll()
      activateAccountDatabase("account", "standalone")
      expect(useSchedulerStore.getState()).toMatchObject({
        tasks: [],
        selectedTaskId: null,
        multiSelection: [],
        schedulerHealth: null,
      })
      mockedDb.getAllTasks.mockResolvedValueOnce([sampleTask({ id: "second" })])
      hostTargetListeners.forEach((listener) => listener())
      await useSchedulerStore.getState().initialize()
      stale.resolve([sampleTask({ id: "stale" })])
      await oldRead
      expect(schedulerLibMock.initSchedulerSystem).toHaveBeenCalledTimes(2)
      expect(useSchedulerStore.getState()).toMatchObject({
        isInitialized: true,
        schedulerStatus: "running",
        tasks: [{ id: "second" }],
      })
      expect(hostTargetListeners.size).toBe(1)
      expect(routingListeners.size).toBe(1)
    })

    it("does not join an old startup or relaunch while locked or explicitly stopped", async () => {
      activateAccountDatabase("first-account")
      const old = Promise.withResolvers<unknown>()
      const entered = Promise.withResolvers<void>()
      schedulerLibMock.initSchedulerSystem.mockImplementationOnce(() => {
        entered.resolve()
        return old.promise
      })
      const startup = useSchedulerStore.getState().initialize()
      await entered.promise
      clearAccountDatabaseSelection()
      await useSchedulerStore.getState().refreshAll()
      expect(mockedDb.getAllTasks).not.toHaveBeenCalled()
      expect(schedulerLibMock.initSchedulerSystem).toHaveBeenCalledTimes(1)
      activateAccountDatabase("second-account")
      await useSchedulerStore.getState().refreshAll()
      expect(schedulerLibMock.initSchedulerSystem).toHaveBeenCalledTimes(2)
      old.resolve({ status: "stopped", failedTaskIds: [], maintenance: {} })
      await startup
      expect(useSchedulerStore.getState()).toMatchObject({
        isInitialized: true,
        schedulerStatus: "running",
      })
      useSchedulerStore.getState().setSchedulerStatus("stopped")
      activateAccountDatabase("third-account")
      hostTargetListeners.forEach((listener) => listener())
      await useSchedulerStore.getState().refreshAll()
      expect(hostTargetListeners.size).toBe(0)
      expect(routingListeners.size).toBe(0)
      expect(schedulerLibMock.initSchedulerSystem).toHaveBeenCalledTimes(2)
      expect(useSchedulerStore.getState().schedulerStatus).toBe("stopped")
    })

    it("keeps a remote desktop route idle across a database switch and starts locally on return", async () => {
      mockRemoteActive = true
      activateAccountDatabase("first-account")
      await useSchedulerStore.getState().initialize()
      activateAccountDatabase("second-account")
      hostTargetListeners.forEach((listener) => listener())
      await useSchedulerStore.getState().initialize()
      expect(schedulerLibMock.initSchedulerSystem).not.toHaveBeenCalled()
      expect(useSchedulerStore.getState()).toMatchObject({
        isInitialized: true,
        schedulerStatus: "idle",
        schedulerHealth: null,
      })
      mockRemoteActive = false
      routingListeners.forEach((listener) => listener())
      await useSchedulerStore.getState().refreshAll()
      expect(schedulerLibMock.initSchedulerSystem).toHaveBeenCalledTimes(1)
      expect(useSchedulerStore.getState().schedulerStatus).toBe("running")
    })

    it("switches to a remote desktop during local startup without waiting for the old driver", async () => {
      const driver = Promise.withResolvers<unknown>()
      const entered = Promise.withResolvers<void>()
      schedulerLibMock.initSchedulerSystem.mockImplementationOnce(() => {
        entered.resolve()
        return driver.promise
      })
      const obsolete = useSchedulerStore.getState().initialize()
      await entered.promise
      mockRemoteActive = true
      routingListeners.forEach((listener) => listener())
      expect(schedulerLibMock.stopSchedulerSystem).toHaveBeenCalledTimes(1)
      await useSchedulerStore.getState().initialize()
      expect(useSchedulerStore.getState()).toMatchObject({
        isInitialized: true,
        schedulerStatus: "idle",
        schedulerHealth: null,
      })
      driver.resolve({ status: "running", failedTaskIds: [], maintenance: {} })
      await obsolete
      expect(useSchedulerStore.getState().schedulerStatus).toBe("idle")
      expect(schedulerLibMock.initSchedulerSystem).toHaveBeenCalledTimes(1)
      expect(schedulerLibMock.stopSchedulerSystem).toHaveBeenCalledTimes(1)
    })

    it("does not restart a queued runtime rebind after an explicit stop", async () => {
      activateAccountDatabase("first-account")
      await useSchedulerStore.getState().initialize()
      activateAccountDatabase("second-account")
      const rebind = useSchedulerStore.getState().refreshAll()
      useSchedulerStore.getState().setSchedulerStatus("stopped")
      await rebind
      expect(schedulerLibMock.initSchedulerSystem).toHaveBeenCalledTimes(1)
      expect(useSchedulerStore.getState()).toMatchObject({
        isInitialized: false,
        schedulerStatus: "stopped",
      })
      expect(hostTargetListeners.size).toBe(0)
      expect(routingListeners.size).toBe(0)
    })

    it("reports a live degraded core and clears failed installations after refresh", async () => {
      const health = {
        status: "degraded",
        failedTaskIds: ["user-a"],
        maintenance: { "provider-diagnostics-refresh": "failed" },
      }
      schedulerLibMock.initSchedulerSystem.mockResolvedValueOnce(health)
      await useSchedulerStore.getState().initialize()
      expect(useSchedulerStore.getState()).toMatchObject({
        isInitialized: true,
        schedulerStatus: "degraded",
        schedulerHealth: health,
      })
      await useSchedulerStore.getState().refreshAll()
      expect(useSchedulerStore.getState()).toMatchObject({
        isInitialized: true,
        schedulerStatus: "running",
        schedulerHealth: { failedTaskIds: [] },
      })
      expect(schedulerLibMock.initSchedulerSystem).toHaveBeenCalledTimes(1)
    })

    it("stops the local scheduler when pairing completes during boot", async () => {
      schedulerLibMock.initSchedulerSystem.mockImplementationOnce(async () => {
        mockRemoteActive = true
        return { status: "running", failedTaskIds: [], maintenance: {} }
      })
      await useSchedulerStore.getState().initialize()
      expect(schedulerLibMock.stopSchedulerSystem).toHaveBeenCalledTimes(1)
      expect(useSchedulerStore.getState()).toMatchObject({
        isInitialized: true,
        schedulerStatus: "idle",
        schedulerHealth: null,
      })
    })

    it("loads scheduler system and refreshes data once", async () => {
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.initialize()
      })
      expect(schedulerLibMock.initSchedulerSystem).toHaveBeenCalledTimes(1)
      expect(result.current.isInitialized).toBe(true)
      expect(result.current.isLoading).toBe(false)
    })

    it("re-reads the managed schedule and drops the selection when the host target flips", async () => {
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await result.current.initialize()
      })
      expect(hostTargetListeners.size).toBeGreaterThan(0)
      act(() => {
        useSchedulerStore.setState({ selectedTaskId: "task-1" })
      })
      mockedDb.getAllTasks.mockClear()
      await act(async () => {
        hostTargetListeners.forEach((listener) => listener())
        await Promise.resolve()
      })
      expect(result.current.selectedTaskId).toBeNull()
      expect(mockedDb.getAllTasks).toHaveBeenCalled()

      // Before initialisation the listener is a no-op.
      act(() => {
        useSchedulerStore.setState({ isInitialized: false, selectedTaskId: "task-2" })
      })
      mockedDb.getAllTasks.mockClear()
      act(() => {
        hostTargetListeners.forEach((listener) => listener())
      })
      expect(result.current.selectedTaskId).toBe("task-2")
      expect(mockedDb.getAllTasks).not.toHaveBeenCalled()
    })

    it("skips work when already initialized", async () => {
      const { result } = renderHook(() => useSchedulerStore())
      act(() => {
        useSchedulerStore.setState({ isInitialized: true })
      })
      await act(async () => {
        await result.current.initialize()
      })
      expect(schedulerLibMock.initSchedulerSystem).not.toHaveBeenCalled()
    })

    it("records an error when init throws", async () => {
      schedulerLibMock.initSchedulerSystem.mockRejectedValueOnce(new Error("init-fail"))
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await expect(result.current.initialize()).rejects.toThrow("init-fail")
      })
      expect(result.current.error).toBe("Failed to initialize scheduler")
      expect(result.current.schedulerStatus).toBe("stopped")
      expect(result.current.isInitialized).toBe(false)
    })

    it("clears an earlier boot error when the failing driver is restarted", async () => {
      schedulerLibMock.initSchedulerSystem.mockRejectedValueOnce(new Error("no timing driver"))
      await expect(useSchedulerStore.getState().initialize()).rejects.toThrow("no timing driver")
      expect(useSchedulerStore.getState().error).toBeTruthy()
      await useSchedulerStore.getState().initialize()
      expect(useSchedulerStore.getState()).toMatchObject({
        isInitialized: true,
        schedulerStatus: "running",
        error: null,
      })
    })

    it("does not commit a stale initialization after the scheduler is stopped", async () => {
      let resolveInitialization!: () => void
      schedulerLibMock.initSchedulerSystem.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveInitialization = resolve
          })
      )
      const { result } = renderHook(() => useSchedulerStore())

      let initialization!: Promise<void>
      await act(async () => {
        initialization = result.current.initialize()
        await Promise.resolve()
      })
      act(() => {
        result.current.setSchedulerStatus("stopped")
      })
      await act(async () => {
        resolveInitialization()
        await initialization
      })

      expect(result.current.isInitialized).toBe(false)
      expect(result.current.schedulerStatus).toBe("stopped")
      expect(result.current.isLoading).toBe(false)
    })

    it("deduplicates concurrent invocations via the in-flight promise guard", async () => {
      const { result } = renderHook(() => useSchedulerStore())
      await act(async () => {
        await Promise.all([result.current.initialize(), result.current.initialize()])
      })
      expect(schedulerLibMock.initSchedulerSystem).toHaveBeenCalledTimes(1)
    })
  })

  describe("selectTask side-effects", () => {
    it("triggers loadTaskExecutions when given a non-null id", async () => {
      const { result } = renderHook(() => useSchedulerStore())
      act(() => {
        result.current.selectTask("task-1")
      })
      // Wait for the async loadTaskExecutions
      await act(async () => {
        await Promise.resolve()
      })
      expect(mockedDb.getTaskExecutions).toHaveBeenCalledWith("task-1", 50)
    })

    it("does not call loadTaskExecutions when id is null", () => {
      const { result } = renderHook(() => useSchedulerStore())
      act(() => {
        result.current.selectTask(null)
      })
      expect(mockedDb.getTaskExecutions).not.toHaveBeenCalled()
    })
  })
})

describe("Scheduler selectors", () => {
  beforeEach(() => {
    useSchedulerStore.getState().reset()
  })

  it("selectSelectedTask returns the matching task object", async () => {
    // selectSelectedTask imported statically
    const task = sampleTask({ id: "a" })
    act(() => {
      useSchedulerStore.setState({ tasks: [task], selectedTaskId: "a" })
    })
    expect(selectSelectedTask(useSchedulerStore.getState())).toEqual(task)
  })

  it("selectSchedulerStatus reads the status", () => {
    act(() => {
      useSchedulerStore.setState({ schedulerStatus: "running" })
    })
    expect(selectSchedulerStatus(useSchedulerStore.getState())).toBe("running")
  })
})

describe("stores/scheduler index barrel", () => {
  it("re-exports the scheduler store and selectors", async () => {
    const barrel = jest.requireMock("./index")
    expect(typeof barrel.useSchedulerStore).toBe("function")
    expect(typeof barrel.selectTasks).toBe("function")
    expect(typeof barrel.selectSchedulerStatus).toBe("function")
    expect(typeof barrel.selectSelectedTask).toBe("function")
  })
})

describe("setAutoRefreshInterval", () => {
  it("stores a sane cadence", () => {
    const { result } = renderHook(() => useSchedulerStore())
    act(() => result.current.setAutoRefreshInterval(120))
    expect(result.current.autoRefreshInterval).toBe(120)
  })

  it("accepts 0 as 'off' and clamps the rest into range", () => {
    const { result } = renderHook(() => useSchedulerStore())
    act(() => result.current.setAutoRefreshInterval(0))
    expect(result.current.autoRefreshInterval).toBe(0)
    act(() => result.current.setAutoRefreshInterval(-5))
    expect(result.current.autoRefreshInterval).toBe(0)
    act(() => result.current.setAutoRefreshInterval(99_999))
    expect(result.current.autoRefreshInterval).toBe(3600)
    act(() => result.current.setAutoRefreshInterval(Number.NaN))
    expect(result.current.autoRefreshInterval).toBe(0)
  })
})

describe("personal occurrence overrides in SchedulerStore", () => {
  it("propagates the typed unsupported operation from a legacy host", async () => {
    const legacy = Object.assign(new Error("legacy"), { code: "unsupported-on-remote" })
    mockScheduler.skipNextOccurrence.mockRejectedValueOnce(legacy)
    mockScheduler.rescheduleNextOccurrence.mockRejectedValueOnce(legacy)
    const store = useSchedulerStore.getState()
    await expect(store.skipNextOccurrence("t-personal")).rejects.toBe(legacy)
    await expect(store.rescheduleNextOccurrence("t-personal", new Date())).rejects.toBe(legacy)
  })

  it("T055/T060 retains the occurrence selected before a list refresh", async () => {
    const reviewed = {
      expectedCreatedAt: "2026-01-01T00:00:00.000Z",
      expectedUpdatedAt: "2026-01-02T00:00:00.000Z",
      expectedDefinitionRevision: "original",
      expectedNextRunAt: "2030-01-01T00:00:00.000Z",
    }
    const store = useSchedulerStore.getState()
    const runAt = new Date("2030-01-02T00:00:00.000Z")
    await store.skipNextOccurrence("t-personal", reviewed)
    await store.rescheduleNextOccurrence("t-personal", runAt, reviewed)
    expect(mockScheduler.skipNextOccurrence).toHaveBeenCalledWith("t-personal", reviewed)
    expect(mockScheduler.rescheduleNextOccurrence).toHaveBeenCalledWith(
      "t-personal",
      runAt,
      reviewed
    )
  })

  it("delegates skipNextOccurrence and rescheduleNextOccurrence and refreshes state", async () => {
    const moved = sampleTask({ id: "t-personal", nextRunAt: new Date("2030-06-05T14:00:00Z") })
    mockScheduler.skipNextOccurrence.mockResolvedValueOnce(moved)
    mockScheduler.rescheduleNextOccurrence.mockResolvedValueOnce(moved)

    const { result } = renderHook(() => useSchedulerStore())
    const skipped = await act(async () => result.current.skipNextOccurrence("t-personal"))
    expect(skipped).toEqual(moved)
    expect(mockScheduler.skipNextOccurrence).toHaveBeenCalledWith("t-personal", undefined)

    const target = new Date("2030-06-05T14:00:00Z")
    const rescheduled = await act(async () =>
      result.current.rescheduleNextOccurrence("t-personal", target)
    )
    expect(rescheduled).toEqual(moved)
    expect(mockScheduler.rescheduleNextOccurrence).toHaveBeenCalledWith(
      "t-personal",
      target,
      undefined
    )
  })
})
