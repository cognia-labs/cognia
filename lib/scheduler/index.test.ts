/**
 * @jest-environment jsdom
 *
 * Tests for the scheduler module barrel — every named export must resolve
 * to a defined value, and initSchedulerSystem/stopSchedulerSystem must wire
 * into the executor and scheduler lifecycles.
 */

const registerBuiltInExecutorsMock = jest.fn()
const initTaskSchedulerMock = jest.fn(async (_driver?: unknown) => undefined)
const stopTaskSchedulerMock = jest.fn()
const getStatusMock = jest.fn(() => ({ initialized: true, failedTaskIds: [] as string[] }))
const installProviderDiagnosticsRefreshScheduleMock = jest.fn(
  async (_isCurrent: () => boolean) => undefined
)
const installConversationAutoArchiveScheduleMock = jest.fn(async () => undefined)
const installFilesTrashPurgeScheduleMock = jest.fn(async () => undefined)
const installHarnessEvolutionSweepScheduleMock = jest.fn(async () => undefined)
const reconcileRadarScheduleMock = jest.fn(async () => undefined)

jest.mock("@/lib/provider-diagnostics/refresh", () => ({
  installProviderDiagnosticsRefreshSchedule: (isCurrent: () => boolean) =>
    installProviderDiagnosticsRefreshScheduleMock(isCurrent),
}))

jest.mock("@/lib/chat/auto-archive-schedule", () => ({
  installConversationAutoArchiveSchedule: () => installConversationAutoArchiveScheduleMock(),
}))

jest.mock("@/lib/files-library/trash-purge-schedule", () => ({
  installFilesTrashPurgeSchedule: () => installFilesTrashPurgeScheduleMock(),
}))

jest.mock("@/lib/harness/runtime/background", () => ({
  installHarnessEvolutionSweepSchedule: () => installHarnessEvolutionSweepScheduleMock(),
}))

jest.mock("@/lib/radar/radar-cron-bridge", () => ({
  reconcileRadarSchedule: () => reconcileRadarScheduleMock(),
}))

jest.mock("./executors", () => ({
  registerBuiltInExecutors: () => registerBuiltInExecutorsMock(),
  executeChatTask: jest.fn(),
  executeAgentTask: jest.fn(),
  executeSkillTask: jest.fn(),
  executeScriptTask: jest.fn(),
  executePluginTask: jest.fn(),
  executeBackupTask: jest.fn(),
  executeCustomTask: jest.fn(),
}))

jest.mock("./executors/plugin-executor", () => ({
  cancelPluginTaskExecution: jest.fn(),
  getActivePluginTaskCount: jest.fn(),
  isPluginTaskExecutionActive: jest.fn(),
  executePluginTask: jest.fn(),
}))

jest.mock("./task-scheduler", () => ({
  __esModule: true,
  getTaskScheduler: () => ({ getStatus: getStatusMock }),
  createTaskScheduler: jest.fn(),
  initTaskScheduler: (driver?: unknown) => initTaskSchedulerMock(driver),
  stopTaskScheduler: () => stopTaskSchedulerMock(),
  registerTaskExecutor: jest.fn(),
  unregisterTaskExecutor: jest.fn(),
}))

jest.mock("@cognia/logging", () => {
  const stub = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    child: jest.fn(),
  }
  stub.child.mockReturnValue(stub)
  return {
    createLogger: () => stub,
    loggers: new Proxy({}, { get: () => stub }),
  }
})

import * as barrel from "./index"
import { activateAccountDatabase, clearAccountDatabaseSelection } from "@/lib/db/schema"
import type { SchedulerTimingDriver } from "@/types/scheduler"

beforeEach(() => {
  void barrel.stopSchedulerSystem()
  getStatusMock.mockReturnValue({ initialized: true, failedTaskIds: [] })
  registerBuiltInExecutorsMock.mockClear()
  initTaskSchedulerMock.mockClear()
  stopTaskSchedulerMock.mockClear()
  installProviderDiagnosticsRefreshScheduleMock.mockClear()
  installConversationAutoArchiveScheduleMock.mockClear()
  installFilesTrashPurgeScheduleMock.mockClear()
  installHarnessEvolutionSweepScheduleMock.mockClear()
})

describe("scheduler barrel re-exports", () => {
  const expectedExports = [
    // Core scheduler
    "getTaskScheduler",
    "createTaskScheduler",
    "initTaskScheduler",
    "stopTaskScheduler",
    "registerTaskExecutor",
    "unregisterTaskExecutor",
    // Cron
    "parseCronExpression",
    "validateCronExpression",
    "getNextCronTime",
    "getNextCronTimes",
    "describeCronExpression",
    "formatCronExpression",
    "matchesCronExpression",
    // Trigger normalization
    "normalizeTaskTrigger",
    "isValidTimezone",
    // Conversational authoring
    "createScheduledAgentTaskDraft",
    "createScheduledChatTaskDraft",
    "normalizeConversationalTaskPayload",
    // DB
    "schedulerDb",
    "SchedulerDatabase",
    // Notifications
    "notifyTaskEvent",
    "testNotificationChannel",
    // Executors
    "registerBuiltInExecutors",
    "executeChatTask",
    "executeAgentTask",
    "executeSkillTask",
    "executeScriptTask",
    "executePluginTask",
    "executeBackupTask",
    "executeCustomTask",
    "cancelPluginTaskExecution",
    "getActivePluginTaskCount",
    "isPluginTaskExecutionActive",
    // Scripts
    "executeScript",
    "validateScript",
    "getScriptTemplate",
    "getSupportedLanguages",
    // Errors
    "SchedulerError",
    // Tab lock
    "isLeaderTab",
    "startLeaderElection",
    "stopLeaderElection",
    "onLeaderChange",
    "getTabId",
    // Format
    "formatDuration",
    "formatRelativeTime",
    "formatNextRun",
    // Event
    "emitSchedulerEvent",
    "createEventData",
    "isValidEventType",
    // Lifecycle
    "initSchedulerSystem",
    "stopSchedulerSystem",
  ]

  for (const name of expectedExports) {
    it(`re-exports ${name}`, () => {
      const exportsRecord = barrel as Record<string, unknown>
      expect(exportsRecord[name]).toBeDefined()
    })
  }
})

describe("initSchedulerSystem", () => {
  it("registers built-in executors and starts the scheduler", async () => {
    await barrel.initSchedulerSystem()
    expect(registerBuiltInExecutorsMock).toHaveBeenCalled()
    expect(initTaskSchedulerMock).toHaveBeenCalled()
    expect(installProviderDiagnosticsRefreshScheduleMock).toHaveBeenCalled()
    expect(installConversationAutoArchiveScheduleMock).toHaveBeenCalled()
    expect(installFilesTrashPurgeScheduleMock).toHaveBeenCalled()
    expect(installHarnessEvolutionSweepScheduleMock).toHaveBeenCalled()
    expect(reconcileRadarScheduleMock).toHaveBeenCalled()
  })

  it("keeps the core running, records each independent installation and retries only failures", async () => {
    installProviderDiagnosticsRefreshScheduleMock.mockRejectedValueOnce(
      new Error("db write failed")
    )
    getStatusMock.mockReturnValue({ initialized: true, failedTaskIds: ["user-a"] })
    const initial = await barrel.initSchedulerSystem()
    expect(installConversationAutoArchiveScheduleMock).toHaveBeenCalledTimes(1)
    expect(installFilesTrashPurgeScheduleMock).toHaveBeenCalledTimes(1)
    expect(installHarnessEvolutionSweepScheduleMock).toHaveBeenCalledTimes(1)
    expect(initial).toEqual({
      status: "degraded",
      failedTaskIds: ["user-a"],
      maintenance: {
        "provider-diagnostics-refresh": "failed",
        "conversation-auto-archive": "installed",
        "files-trash-purge": "installed",
        "harness-evolution-sweep": "installed",
        "radar-report": "installed",
      },
    })
    expect(stopTaskSchedulerMock).not.toHaveBeenCalled()
    const retried = await barrel.refreshSchedulerSystem()
    expect(retried.status).toBe("degraded")
    expect(retried.maintenance["provider-diagnostics-refresh"]).toBe("installed")
    getStatusMock.mockReturnValue({ initialized: true, failedTaskIds: [] })
    expect((await barrel.refreshSchedulerSystem()).status).toBe("running")
    expect(installProviderDiagnosticsRefreshScheduleMock).toHaveBeenCalledTimes(2)
    expect(installConversationAutoArchiveScheduleMock).toHaveBeenCalledTimes(1)
    expect(initTaskSchedulerMock).toHaveBeenCalledTimes(1)
  })

  it("joins refresh and duplicate initialization to one core start", async () => {
    let complete!: () => void
    initTaskSchedulerMock.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          complete = () => resolve(undefined)
        })
    )
    const start = barrel.initSchedulerSystem()
    const refresh = barrel.refreshSchedulerSystem()
    const second = barrel.initSchedulerSystem()
    await Promise.resolve()
    expect(installProviderDiagnosticsRefreshScheduleMock).not.toHaveBeenCalled()
    complete()
    const reports = await Promise.all([start, refresh, second])
    expect(reports.map((r) => r.status)).toEqual(["running", "running", "running"])
    expect(initTaskSchedulerMock).toHaveBeenCalledTimes(1)
    expect(installProviderDiagnosticsRefreshScheduleMock).toHaveBeenCalledTimes(1)
  })

  it("rolls back a failed core and skips all installers", async () => {
    initTaskSchedulerMock.mockRejectedValueOnce(new Error("driver unavailable"))
    await expect(barrel.initSchedulerSystem()).rejects.toThrow("driver unavailable")
    expect(stopTaskSchedulerMock).toHaveBeenCalledTimes(1)
    expect(installProviderDiagnosticsRefreshScheduleMock).not.toHaveBeenCalled()
  })

  it("does not install maintenance after a superseded boot completes", async () => {
    let complete!: () => void
    initTaskSchedulerMock.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          complete = () => resolve(undefined)
        })
    )
    const starting = barrel.initSchedulerSystem()
    await barrel.stopSchedulerSystem()
    complete()
    await expect(starting).resolves.toMatchObject({ status: "stopped" })
    expect(installProviderDiagnosticsRefreshScheduleMock).not.toHaveBeenCalled()
  })

  it("forwards an injected timing driver to the scheduler singleton", async () => {
    const driver = { supportsLeaderElection: false }

    await barrel.initSchedulerSystem(driver as never)

    expect(initTaskSchedulerMock).toHaveBeenCalledWith(driver)
  })

  it("unbinds a live driver and installs fresh maintenance after a runtime target change", async () => {
    const core = jest.requireActual<typeof import("./task-scheduler")>("./task-scheduler")
    const driver = () => ({
      supportsLeaderElection: true as const,
      isLeader: () => false,
      onLeaderChange: jest.fn(() => jest.fn()),
      start: jest.fn(async () => undefined),
      stop: jest.fn(),
      arm: jest.fn(),
      disarm: jest.fn(),
      onDue: jest.fn(),
    })
    const first = driver()
    const second = driver()
    initTaskSchedulerMock.mockImplementation(async (timing) => {
      await core.initTaskScheduler(timing as SchedulerTimingDriver)
      return undefined
    })
    stopTaskSchedulerMock.mockImplementation(core.stopTaskScheduler)
    getStatusMock.mockImplementation(() => core.getTaskScheduler().getStatus())
    try {
      activateAccountDatabase("account", "companion")
      await expect(barrel.initSchedulerSystem(first)).resolves.toMatchObject({ status: "running" })
      const previous = core.getTaskScheduler()
      const [current] = installProviderDiagnosticsRefreshScheduleMock.mock.calls[0]
      expect(current()).toBe(true)
      activateAccountDatabase("account", "standalone")
      expect(current()).toBe(false)
      expect(first.stop).toHaveBeenCalledTimes(1)
      expect(first.onLeaderChange.mock.results[0].value).toHaveBeenCalledTimes(1)
      expect(core.getTaskScheduler()).not.toBe(previous)
      expect(core.getTaskScheduler().getStatus().initialized).toBe(false)
      await expect(barrel.initSchedulerSystem(second)).resolves.toMatchObject({ status: "running" })
      expect(second.start).toHaveBeenCalledTimes(1)
      expect(installProviderDiagnosticsRefreshScheduleMock).toHaveBeenCalledTimes(2)
      barrel.stopSchedulerSystem()
      expect(second.stop).toHaveBeenCalledTimes(1)
      activateAccountDatabase("account", "companion")
      await expect(barrel.refreshSchedulerSystem()).resolves.toMatchObject({ status: "stopped" })
      expect(stopTaskSchedulerMock).toHaveBeenCalledTimes(2)
      expect(initTaskSchedulerMock).toHaveBeenCalledTimes(2)
    } finally {
      barrel.stopSchedulerSystem()
      initTaskSchedulerMock.mockImplementation(async () => undefined)
      stopTaskSchedulerMock.mockReset()
      getStatusMock.mockReturnValue({ initialized: true, failedTaskIds: [] })
    }
  })

  it("refreshes the new account without awaiting an obsolete boot or starting on lock", async () => {
    activateAccountDatabase("first-account")
    const pending = Promise.withResolvers<undefined>()
    initTaskSchedulerMock.mockReturnValueOnce(pending.promise)
    const old = barrel.initSchedulerSystem()
    clearAccountDatabaseSelection()
    expect(stopTaskSchedulerMock).toHaveBeenCalledTimes(1)
    await expect(barrel.refreshSchedulerSystem()).resolves.toMatchObject({ status: "stopped" })
    await expect(barrel.initSchedulerSystem()).resolves.toMatchObject({ status: "stopped" })
    expect(initTaskSchedulerMock).toHaveBeenCalledTimes(1)
    activateAccountDatabase("second-account")
    const refresh = barrel.refreshSchedulerSystem()
    const init = barrel.initSchedulerSystem()
    expect(initTaskSchedulerMock).toHaveBeenCalledTimes(2)
    await expect(refresh).resolves.toMatchObject({ status: "running" })
    await expect(init).resolves.toMatchObject({ status: "running" })
    pending.resolve(undefined)
    await expect(old).resolves.toMatchObject({ status: "stopped" })
    expect(installProviderDiagnosticsRefreshScheduleMock).toHaveBeenCalledTimes(1)
    expect(stopTaskSchedulerMock).toHaveBeenCalledTimes(1)
  })

  it("does not revive a detached session after an explicit stop between accounts", async () => {
    activateAccountDatabase("first-account")
    await barrel.initSchedulerSystem()
    clearAccountDatabaseSelection()
    barrel.stopSchedulerSystem()
    activateAccountDatabase("second-account")
    await expect(barrel.refreshSchedulerSystem()).resolves.toMatchObject({ status: "stopped" })
    expect(initTaskSchedulerMock).toHaveBeenCalledTimes(1)
  })
})

describe("stopSchedulerSystem", () => {
  it("stops the scheduler", async () => {
    await barrel.stopSchedulerSystem()
    expect(stopTaskSchedulerMock).toHaveBeenCalled()
  })
})
