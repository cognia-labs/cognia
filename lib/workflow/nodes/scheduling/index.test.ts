import "."
import { assertTaskWriteAllowed } from "@/lib/scheduler/write-authority"
jest.mock("@/lib/scheduler/write-authority", () => ({
  ...jest.requireActual("@/lib/scheduler/write-authority"),
  assertTaskWriteAllowed: jest.fn(),
}))

import { getTaskScheduler } from "@/lib/scheduler/task-scheduler"
import { getExecutor } from "../registry"
import { taskSubject, workflowsActingOn } from "@/lib/workflow/runtime/event-cause"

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
    const get = jest
      .spyOn(getTaskScheduler(), "getTask")
      .mockResolvedValue({ id: "t1", type: "custom" } as never)
    let causes: string[] = []
    const run = jest.spyOn(getTaskScheduler(), "runTaskNow").mockImplementationOnce(async () => {
      causes = [...workflowsActingOn(taskSubject("t1"), Date.now())]
      return null
    })
    await getExecutor("action.scheduler.task.runNow" as never, 1)!.execute({
      runId: "r1",
      workflowId: "wf1",
      params: { taskId: "t1" },
    } as never)
    expect(causes).toEqual(["wf1"])
    get.mockRestore()
    run.mockRestore()
  })

  it("action.scheduler.task.backfill reports per-status outcome counts alongside total count (F05)", async () => {
    const get = jest
      .spyOn(getTaskScheduler(), "getTask")
      .mockResolvedValue({ id: "t1", type: "custom" } as never)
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
