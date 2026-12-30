import "."
import { activateAccountDatabase, clearAccountDatabaseSelection } from "@/lib/db/schema"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { makeScheduledTask } from "@/lib/storybook/fixtures/scheduler"
import { assertTaskWriteAllowed } from "@/lib/scheduler/write-authority"
import { SchedulerApprovalCancelledError, SchedulerError } from "@/lib/scheduler/errors"
const mockLanguage = jest.fn(() => "en")
jest.mock("@/stores/settings", () => ({
  useSettingsStore: { getState: () => ({ settings: { language: mockLanguage() } }) },
}))
jest.mock("@/lib/scheduler/write-authority", () => ({
  ...jest.requireActual("@/lib/scheduler/write-authority"),
  assertTaskWriteAllowed: jest.fn(),
}))

import { getTaskScheduler } from "@/lib/scheduler/task-scheduler"
import { getExecutor } from "../registry"
import { taskSubject, workflowsActingOn } from "@/lib/workflow/runtime/event-cause"

const reviewed = makeScheduledTask({
  id: "t1",
  type: "custom",
  createdAt: new Date("2026-05-01T00:00:00Z"),
  updatedAt: new Date("2026-05-02T00:00:00Z"),
  definitionRevision: "reviewed",
})
const version = {
  id: reviewed.id,
  createdAt: reviewed.createdAt.toISOString(),
  updatedAt: reviewed.updatedAt.toISOString(),
  definitionRevision: reviewed.definitionRevision,
}

describe("workflow scheduler write ownership", () => {
  const scheduler = getTaskScheduler()
  const params = {
    taskId: reviewed.id,
    name: "updated",
    type: "custom",
    triggerType: "interval",
    intervalMs: 60_000,
    start: "2026-06-01T00:00:00Z",
    end: "2026-06-01T02:00:00Z",
  }
  const invoke = (
    action: string,
    options: Record<string, unknown> = params,
    signal = new AbortController().signal
  ) =>
    getExecutor(`action.scheduler.task.${action}` as never, 1)!.execute({
      runId: "r1",
      workflowId: "wf1",
      signal,
      params: options,
    } as never)

  beforeEach(() => {
    jest.spyOn(scheduler, "getTask").mockResolvedValue(reviewed)
    jest.spyOn(schedulerDb, "getAllTasks").mockResolvedValue([reviewed])
    jest.spyOn(scheduler, "createTask").mockResolvedValue(reviewed)
    jest.spyOn(scheduler, "updateTask").mockResolvedValue(reviewed)
    jest.spyOn(scheduler, "deleteTask").mockResolvedValue(true)
    jest.spyOn(scheduler, "pauseTask").mockResolvedValue(true)
    jest.spyOn(scheduler, "resumeTask").mockResolvedValue(true)
    jest.spyOn(scheduler, "runTaskNow").mockResolvedValue(null)
    jest.spyOn(scheduler, "backfillTask").mockResolvedValue([])
    jest.spyOn(scheduler, "importTasks").mockResolvedValue({ imported: 1, skipped: 0, errors: [] })
  })
  afterEach(() => {
    jest.restoreAllMocks()
    jest.mocked(assertTaskWriteAllowed).mockReset()
    clearAccountDatabaseSelection()
  })

  it.each([
    ["create", "createTask"],
    ["update", "updateTask"],
    ["delete", "deleteTask"],
    ["pause", "pauseTask"],
    ["resume", "resumeTask"],
    ["runNow", "runTaskNow"],
    ["backfill", "backfillTask"],
  ] as const)(
    "T006 T033 rejects %s after authorization leaves and returns to the same account",
    async (action, method) => {
      jest.mocked(assertTaskWriteAllowed).mockImplementationOnce(async () => {
        activateAccountDatabase("workflow-switched")
        clearAccountDatabaseSelection()
      })
      await expect(invoke(action)).rejects.toMatchObject({ retryable: false })
      expect(scheduler[method]).not.toHaveBeenCalled()
    }
  )

  it("T006 honors a stopped workflow before writing the approved task", async () => {
    const controller = new AbortController()
    jest.mocked(assertTaskWriteAllowed).mockImplementationOnce(async () => {
      controller.abort()
    })
    await expect(invoke("create", params, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    })
    expect(scheduler.createTask).not.toHaveBeenCalled()
  })

  it("T007 T033 acts only on the definition and occurrence that were authorized", async () => {
    const target = {
      expectedCreatedAt: version.createdAt,
      expectedUpdatedAt: version.updatedAt,
      expectedDefinitionRevision: version.definitionRevision,
    }
    for (const action of ["delete", "update", "pause", "resume", "runNow", "backfill"])
      await invoke(action)
    expect(scheduler.deleteTask).toHaveBeenCalledWith(reviewed.id, target)
    expect(scheduler.updateTask).toHaveBeenCalledWith(reviewed.id, expect.anything(), {
      ...target,
      source: "agent",
    })
    expect(scheduler.pauseTask).toHaveBeenCalledWith(reviewed.id, target)
    expect(scheduler.resumeTask).toHaveBeenCalledWith(reviewed.id, target)
    expect(scheduler.runTaskNow).toHaveBeenCalledWith(reviewed.id, {
      ...target,
      triggerSource: "run-now",
      expectedNextRunAt: reviewed.nextRunAt?.toISOString() ?? null,
    })
    expect(scheduler.backfillTask).toHaveBeenCalledWith(
      reviewed.id,
      expect.objectContaining({ expectedTask: version })
    )
  })

  it.each(["merge", "replace"])(
    "T001 T034 binds workflow %s to the preflight rows",
    async (mode) => {
      const data = { version: 1, tasks: [{ ...reviewed, id: "new" }] }
      await invoke("import", { data, mode })
      expect(scheduler.importTasks).toHaveBeenCalledWith(
        expect.objectContaining({
          tasks: [
            expect.objectContaining({
              id: "new",
              createdBy: { kind: "agent", sessionId: "workflow:r1" },
            }),
          ],
        }),
        mode,
        { expectedTaskVersions: [version] }
      )
    }
  )

  it.each(["merge", "replace"])(
    "T001 T034 rejects a workflow %s after an account switch",
    async (mode) => {
      const data = { version: 1, tasks: [{ ...reviewed, id: "new" }] }
      jest.mocked(assertTaskWriteAllowed).mockImplementationOnce(async () => {
        activateAccountDatabase("workflow-other")
      })
      await expect(invoke("import", { data, mode })).rejects.toMatchObject({ retryable: false })
      expect(scheduler.importTasks).not.toHaveBeenCalled()
    }
  )
})

describe("scheduler-nodes registration", () => {
  it.each([
    ["action.scheduler.event.trigger", 1],
    ["action.scheduler.execution.get", 1],
    ["action.scheduler.executions.recent", 1],
    ["action.scheduler.statistics", 1],
    ["action.scheduler.status", 1],
    ["action.scheduler.task.backfill", 1],
    ["action.scheduler.task.create", 1],
    ["action.scheduler.task.delete", 1],
    ["action.scheduler.task.executions", 1],
    ["action.scheduler.task.export", 1],
    ["action.scheduler.task.get", 1],
    ["action.scheduler.task.import", 1],
    ["action.scheduler.task.list", 1],
    ["action.scheduler.task.pause", 1],
    ["action.scheduler.task.resume", 1],
    ["action.scheduler.task.runNow", 1],
    ["action.scheduler.task.update", 1],
    ["action.scheduler.upcoming", 1],
  ])("registers %s@%s", (kind, version) => {
    expect(getExecutor(kind as never, version)).toBeDefined()
  })

  it("action.scheduler.task.runNow names its workflow as the cause while the task runs", async () => {
    const get = jest.spyOn(getTaskScheduler(), "getTask").mockResolvedValue(reviewed)
    let causes: string[] = []
    const run = jest.spyOn(getTaskScheduler(), "runTaskNow").mockImplementationOnce(async () => {
      causes = [...workflowsActingOn(taskSubject("t1"), Date.now())]
      return null
    })
    await getExecutor("action.scheduler.task.runNow" as never, 1)!.execute({
      signal: new AbortController().signal,
      runId: "r1",
      workflowId: "wf1",
      params: { taskId: "t1" },
    } as never)
    expect(causes).toEqual(["wf1"])
    get.mockRestore()
    run.mockRestore()
  })

  describe("backfill failures", () => {
    const run = () =>
      getExecutor("action.scheduler.task.backfill", 1)!.execute({
        signal: new AbortController().signal,
        runId: "r1",
        workflowId: "wf1",
        params: { taskId: "t1", start: "2026-06-01T00:00:00Z", end: "2026-06-01T02:00:00Z" },
      } as never)

    beforeEach(() => {
      jest.spyOn(getTaskScheduler(), "getTask").mockResolvedValue(reviewed)
    })

    afterEach(() => {
      jest.restoreAllMocks()
      mockLanguage.mockReturnValue("en")
    })

    it.each([
      ["zh-CN", SchedulerError.invalidTrigger("backfill_future_slots"), "回填失败：范围必须在过去"],
      [
        "en",
        SchedulerError.invalidTrigger("backfill_unsupported_trigger"),
        "Backfill failed: Backfill is only available for cron and interval tasks",
      ],
      [
        "en",
        SchedulerError.invalidTrigger("backfill_task_changed"),
        "Backfill failed: The task changed. Refresh the schedule and review the slots again.",
      ],
      [
        "en",
        new Error("Backfill cannot run future slots"),
        "Backfill failed: The range must be in the past",
      ],
      [
        "zh-CN",
        "Backfill supports cron and interval triggers only",
        "回填失败：回填仅支持 cron 和间隔类任务",
      ],
    ] as const)("reports a non-retryable %s refusal (case %#)", async (locale, cause, message) => {
      mockLanguage.mockReturnValue(locale)
      const dispatch = jest.spyOn(getTaskScheduler(), "backfillTask").mockRejectedValueOnce(cause)
      await expect(run()).rejects.toMatchObject({ message, retryable: false })
      expect(dispatch).toHaveBeenCalledTimes(1)
    })

    it.each([
      ["cancelled approval", new SchedulerApprovalCancelledError()],
      [
        "aborted request",
        Object.assign(new Error("backfill_unsupported_trigger"), { name: "AbortError" }),
      ],
      ["retryable failure", { code: "timeout", message: "backfill_future_slots", retryable: true }],
      ["unrelated failure", new Error("Could not load backfill_task_changed diagnostics")],
    ] as const)("preserves the original %s", async (_label, cause) => {
      jest.spyOn(getTaskScheduler(), "backfillTask").mockRejectedValueOnce(cause)
      await expect(run()).rejects.toBe(cause)
    })

    it("propagates authority refusal without dispatching the batch", async () => {
      const refused = new Error("unattended write denied")
      jest.mocked(assertTaskWriteAllowed).mockRejectedValueOnce(refused)
      const dispatch = jest.spyOn(getTaskScheduler(), "backfillTask").mockResolvedValueOnce([])
      await expect(run()).rejects.toBe(refused)
      expect(dispatch).not.toHaveBeenCalled()
    })
  })

  it("action.scheduler.task.backfill reports per-status outcome counts alongside total count (F05)", async () => {
    const get = jest.spyOn(getTaskScheduler(), "getTask").mockResolvedValue(reviewed)
    const spy = jest.spyOn(getTaskScheduler(), "backfillTask").mockResolvedValueOnce([
      {
        id: "e1",
        taskId: "t1",
        taskName: "Task",
        taskType: "custom",
        status: "failed",
        retryAttempt: 0,
        startedAt: new Date("2026-06-01T00:00:00Z"),
        logs: [],
      },
      {
        id: "e2",
        taskId: "t1",
        taskName: "Task",
        taskType: "custom",
        status: "skipped",
        retryAttempt: 0,
        startedAt: new Date("2026-06-01T01:00:00Z"),
        logs: [],
      },
      {
        id: "e3",
        taskId: "t1",
        taskName: "Task",
        taskType: "custom",
        status: "pending",
        retryAttempt: 0,
        startedAt: new Date("2026-06-01T02:00:00Z"),
        logs: [],
      },
    ])
    try {
      const executor = getExecutor("action.scheduler.task.backfill" as never, 1)!
      const result = await executor.execute({
        signal: new AbortController().signal,
        params: {
          taskId: "t1",
          start: "2026-06-01T00:00:00Z",
          end: "2026-06-01T02:00:00Z",
        },
      } as never)
      expect(assertTaskWriteAllowed).toHaveBeenCalledWith({
        source: "agent",
        taskType: "custom",
        operation: "mutate",
      })
      expect(spy).toHaveBeenCalledWith("t1", {
        start: new Date("2026-06-01T00:00:00Z"),
        end: new Date("2026-06-01T02:00:00Z"),
        expectedTask: version,
      })
      expect(result.output).toMatchObject({
        taskId: "t1",
        count: 3,
        completed: 0,
        failed: 1,
        skipped: 1,
        pending: 1,
        running: 0,
        cancelled: 0,
      })
    } finally {
      get.mockRestore()
      spy.mockRestore()
    }
  })
})
