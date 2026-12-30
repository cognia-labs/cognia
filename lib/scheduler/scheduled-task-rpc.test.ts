/** @jest-environment jsdom */

const scheduler = {
  getTask: jest.fn(),
  createTask: jest.fn(),
  updateTask: jest.fn(),
  deleteTask: jest.fn(),
  pauseTask: jest.fn(),
  resumeTask: jest.fn(),
  runTaskNow: jest.fn(),
  backfillTask: jest.fn(),
  exportTasks: jest.fn(),
  importTasks: jest.fn(),
  triggerEventTask: jest.fn(),
  cancelExecution: jest.fn(),
  setContactLease: jest.fn(),
}
jest.mock("./task-scheduler", () => ({ getTaskScheduler: () => scheduler }))
jest.mock("./scheduler-db", () => {
  const mockSchedulerDb = {
    getFilteredTasks: jest.fn(),
    getAllTasks: jest.fn(),
    getTaskExecutions: jest.fn(),
    getRecentExecutions: jest.fn(),
    getStatistics: jest.fn(),
    getUpcomingTasks: jest.fn(),
    cleanupOldExecutions: jest.fn(),
  }
  return { schedulerDb: mockSchedulerDb }
})

import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { dispatchScheduledTaskRpc, isScheduledTaskRpc } from "./scheduled-task-rpc"

const { schedulerDb } = jest.requireMock("./scheduler-db") as {
  schedulerDb: {
    getFilteredTasks: jest.Mock
    getAllTasks: jest.Mock
    getTaskExecutions: jest.Mock
    getRecentExecutions: jest.Mock
    getStatistics: jest.Mock
    getUpcomingTasks: jest.Mock
    cleanupOldExecutions: jest.Mock
  }
}

beforeEach(() => {
  jest.clearAllMocks()
})

it("recognizes only the dedicated app-scheduler command family", () => {
  expect(isScheduledTaskRpc("scheduled_task_list")).toBe(true)
  expect(isScheduledTaskRpc("scheduler_list_tasks")).toBe(false)
})

it("requires stop confirmation for remote deletion and propagates a timeout", async () => {
  scheduler.deleteTask
    .mockResolvedValueOnce(true)
    .mockRejectedValueOnce(new Error("scheduled_task_still_running"))
  const payload = { taskId: "task-1", confirmStop: false }
  await expect(dispatchScheduledTaskRpc("scheduled_task_delete", payload)).resolves.toBe(true)
  expect(scheduler.deleteTask).toHaveBeenCalledWith("task-1", { confirmStop: true })
  await expect(dispatchScheduledTaskRpc("scheduled_task_delete", payload)).rejects.toThrow(
    "scheduled_task_still_running"
  )
})

it("forwards the journaled counters and rejects malformed delete preconditions", async () => {
  const expectedRunStats = { runCount: 3, successCount: 2, failureCount: 1 }
  await dispatchScheduledTaskRpc("scheduled_task_delete", { taskId: "task-1", expectedRunStats })
  expect(scheduler.deleteTask).toHaveBeenCalledWith("task-1", {
    confirmStop: true,
    expectedRunStats,
  })
  await expect(
    dispatchScheduledTaskRpc("scheduled_task_delete", {
      taskId: "task-1",
      expectedRunStats: { runCount: 3 },
    })
  ).rejects.toThrow(/invalid_task_ledger/)
  expect(scheduler.deleteTask).toHaveBeenCalledTimes(1)
})

it("lists filtered tasks and pages a task's executions", async () => {
  schedulerDb.getFilteredTasks.mockResolvedValue([])
  schedulerDb.getTaskExecutions.mockResolvedValue([])

  await dispatchScheduledTaskRpc("scheduled_task_list", { filter: { statuses: ["active"] } })
  await dispatchScheduledTaskRpc("scheduled_task_runs", {
    taskId: "task-1",
    limit: 500,
    beforeStartedAt: "2026-07-30T00:00:00.000Z",
  })

  expect(schedulerDb.getFilteredTasks).toHaveBeenCalledWith({ statuses: ["active"] })
  expect(schedulerDb.getTaskExecutions).toHaveBeenCalledWith(
    "task-1",
    200,
    "2026-07-30T00:00:00.000Z"
  )
})

it("revives date fields before creating and backfilling", async () => {
  scheduler.createTask.mockResolvedValue({})
  scheduler.backfillTask.mockResolvedValue([])

  await dispatchScheduledTaskRpc("scheduled_task_create", {
    input: {
      name: "Once",
      type: "chat",
      trigger: { type: "once", runAt: "2026-07-31T00:00:00.000Z" },
      endAt: "2026-08-01T00:00:00.000Z",
    },
  })
  await dispatchScheduledTaskRpc("scheduled_task_backfill", {
    taskId: "task-1",
    start: "2026-07-01T00:00:00.000Z",
    end: "2026-07-02T00:00:00.000Z",
  })

  expect(scheduler.createTask).toHaveBeenCalledWith(
    expect.objectContaining({
      endAt: expect.any(Date),
      trigger: expect.objectContaining({ runAt: expect.any(Date) }),
    }),
    { localAuthorization: undefined }
  )
  expect(scheduler.backfillTask).toHaveBeenCalledWith("task-1", {
    start: expect.any(Date),
    end: expect.any(Date),
  })
})

it.each([
  ["the owner's device, from its interface", { source: "user", pairedReader: "owner" }, true],
  ["another member's device", { source: "user", pairedReader: "member" }, false],
  ["a caller the Host did not place", { source: "user" }, false],
  ["the owner's device, but not a person", { pairedReader: "owner" }, false],
  ["a device that sends the record itself", { localAuthorization: "local-person" }, false],
])("lets %s arm a task as the person: %s", async (_who, claim, armed) => {
  const localAuthorization = armed ? LOCAL_PERSON_RUN : undefined
  const input = { name: "Nightly", type: "chat", trigger: { type: "interval", intervalMs: 60_000 } }
  await dispatchScheduledTaskRpc("scheduled_task_create", {
    input,
    ...claim,
  })
  expect(scheduler.createTask.mock.calls.at(-1)![1]).toEqual({ localAuthorization })
  await dispatchScheduledTaskRpc("scheduled_task_update", { taskId: "a", input: {}, ...claim })
  expect(scheduler.updateTask.mock.calls.at(-1)![2].localAuthorization).toBe(localAuthorization)
  await dispatchScheduledTaskRpc("scheduled_task_resume", { taskId: "a", ...claim })
  expect(scheduler.resumeTask.mock.calls.at(-1)![1]).toEqual({ localAuthorization })
})

it("rejects malformed ids and dates at the RPC boundary", async () => {
  await expect(dispatchScheduledTaskRpc("scheduled_task_get", {})).rejects.toThrow(
    "taskId is required"
  )
  await expect(
    dispatchScheduledTaskRpc("scheduled_task_backfill", {
      taskId: "task-1",
      start: "not-a-date",
      end: "2026-07-02T00:00:00.000Z",
    })
  ).rejects.toThrow("start must be an ISO date")
})

it("forwards remote host events into event-triggered tasks", async () => {
  scheduler.triggerEventTask.mockResolvedValue(undefined)
  await dispatchScheduledTaskRpc("scheduled_task_emit_event", {
    eventType: "job:exited",
    eventSource: "job-1",
    data: { jobId: "job-1" },
  })
  expect(scheduler.triggerEventTask).toHaveBeenCalledWith("job:exited", "job-1", {
    jobId: "job-1",
  })
})

describe("scheduled_task_cancel_run", () => {
  it("is part of the family, so the bridge routes it here", () => {
    expect(isScheduledTaskRpc("scheduled_task_cancel_run")).toBe(true)
  })

  it("stops the run the caller named", async () => {
    scheduler.cancelExecution.mockResolvedValue({ cancelled: true })

    await expect(
      dispatchScheduledTaskRpc("scheduled_task_cancel_run", { runId: "run-9" })
    ).resolves.toEqual({ cancelled: true })
    expect(scheduler.cancelExecution).toHaveBeenCalledWith("run-9")
  })

  it("passes the host's own outcome back verbatim", async () => {
    // The distinction a remote caller cannot make for itself: only this host
    // knows whether the run had already settled.
    scheduler.cancelExecution.mockResolvedValue({
      cancelled: false,
      reason: "already-settled",
      status: "completed",
    })

    await expect(
      dispatchScheduledTaskRpc("scheduled_task_cancel_run", { runId: "run-9" })
    ).resolves.toMatchObject({ reason: "already-settled", status: "completed" })
  })

  it("refuses a call with no run id rather than cancelling something else", async () => {
    await expect(dispatchScheduledTaskRpc("scheduled_task_cancel_run", {})).rejects.toThrow(
      /runId is required/
    )
    expect(scheduler.cancelExecution).not.toHaveBeenCalled()
  })
})

it("passes a migration's provenance to the import and drops anything malformed", async () => {
  scheduler.importTasks.mockResolvedValue({ imported: 1, skipped: 0, errors: [] })
  const data = { version: 1, tasks: [] }
  await dispatchScheduledTaskRpc("scheduled_task_import", {
    data,
    provenance: { kind: "migration", sourceLabel: "Work laptop", operationId: "op-1" },
  })
  expect(scheduler.importTasks).toHaveBeenLastCalledWith({ version: 1, tasks: [] }, "merge", {
    provenance: { kind: "migration", sourceLabel: "Work laptop", operationId: "op-1" },
  })

  await dispatchScheduledTaskRpc("scheduled_task_import", {
    data,
    mode: "replace",
    provenance: { kind: "smuggled", sourceLabel: "", operationId: 3 },
  })
  expect(scheduler.importTasks).toHaveBeenLastCalledWith({ version: 1, tasks: [] }, "replace", {
    provenance: { kind: "import" },
  })

  await dispatchScheduledTaskRpc("scheduled_task_import", { data })
  expect(scheduler.importTasks).toHaveBeenLastCalledWith({ version: 1, tasks: [] }, "merge", {
    provenance: undefined,
  })
})

describe("scheduled_task_contact_lease", () => {
  const call = (windowMs?: unknown) =>
    dispatchScheduledTaskRpc("scheduled_task_contact_lease", {
      taskId: "t1",
      operationId: "op-1",
      windowMs,
    })

  it("sets, and with null clears, the lease under the move that brought the task", async () => {
    scheduler.setContactLease.mockResolvedValue(true)
    await expect(call(3_600_000)).resolves.toBe(true)
    await expect(call(null)).resolves.toBe(true)
    expect(scheduler.setContactLease.mock.calls).toEqual([
      ["t1", "op-1", 3_600_000, undefined],
      ["t1", "op-1", null, undefined],
    ])
  })

  it("passes the device's stamp on, and refuses one that orders nothing", async () => {
    scheduler.setContactLease.mockResolvedValue(true)
    const stamped = (sentAt: unknown) =>
      dispatchScheduledTaskRpc("scheduled_task_contact_lease", {
        taskId: "t1",
        operationId: "op-1",
        windowMs: 3_600_000,
        sentAt,
      })
    await stamped(42)
    expect(scheduler.setContactLease).toHaveBeenCalledWith("t1", "op-1", 3_600_000, 42)
    await expect(stamped("42")).rejects.toThrow("sentAt")
  })

  it.each([undefined, 0, 1_000, Infinity, "3600000"])("refuses the window %p", async (windowMs) => {
    await expect(call(windowMs)).rejects.toThrow("windowMs")
    expect(scheduler.setContactLease).not.toHaveBeenCalled()
  })
})

describe("scheduled_task_update", () => {
  it("forwards a paired device's person edit and nothing else as the writer", async () => {
    await dispatchScheduledTaskRpc("scheduled_task_update", {
      taskId: "t1",
      input: { name: "a" },
      source: "user",
    })
    await dispatchScheduledTaskRpc("scheduled_task_update", {
      taskId: "t1",
      input: { name: "b" },
      source: "agent",
    })
    await dispatchScheduledTaskRpc("scheduled_task_update", { taskId: "t1", input: { name: "c" } })
    expect(scheduler.updateTask.mock.calls.map((call) => call[2])).toEqual([
      { source: "user" },
      {},
      {},
    ])
  })
})
