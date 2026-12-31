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
  previewBackfill: jest.fn(),
  exportTasks: jest.fn(),
  importTasks: jest.fn(),
  triggerEventTask: jest.fn(),
  cancelExecution: jest.fn(),
  resendExecutionNotification: jest.fn(),
  skipNextOccurrence: jest.fn(),
  rescheduleNextOccurrence: jest.fn(),
  setContactLease: jest.fn(),
}
jest.mock("./task-scheduler", () => ({ getTaskScheduler: () => scheduler }))
jest.mock("./scheduler-db", () => {
  const mockSchedulerDb = {
    pinned: jest.fn(function (this: unknown) {
      return this
    }),
    isActive: jest.fn(() => true),
    getExecution: jest.fn(),
    runSnapshotPage: jest.fn(),
    resolveExecutionDeliveries: jest.fn(async (rows) => rows),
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

const mockFailedTasks = jest.fn()
jest.mock("@/lib/db/obligations", () => ({ listFailedTasks: () => mockFailedTasks() }))

import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { dispatchScheduledTaskRpc, isScheduledTaskRpc } from "./scheduled-task-rpc"

const { schedulerDb } = jest.requireMock("./scheduler-db") as {
  schedulerDb: {
    getExecution: jest.Mock
    runSnapshotPage: jest.Mock
    resolveExecutionDeliveries: jest.Mock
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

// E02: a paired device asked for each task's runs to find out which one waits on the person.
it("lists only the tasks that wait on the person when asked for those", async () => {
  const tasks = [{ id: "a" }, { id: "b" }]
  schedulerDb.getAllTasks.mockResolvedValue(tasks)
  mockFailedTasks.mockResolvedValue([{ id: "b" }, { id: "of-another-list" }])
  expect(
    await dispatchScheduledTaskRpc("scheduled_task_list", { filter: { waiting: true } })
  ).toEqual([tasks[1]])
  expect(schedulerDb.getFilteredTasks).not.toHaveBeenCalled()

  schedulerDb.getFilteredTasks.mockResolvedValue([tasks[0]])
  expect(
    await dispatchScheduledTaskRpc("scheduled_task_list", {
      filter: { waiting: true, statuses: ["active"] },
    })
  ).toEqual([])
  expect(schedulerDb.getFilteredTasks).toHaveBeenCalledWith({ statuses: ["active"] })

  mockFailedTasks.mockClear()
  await dispatchScheduledTaskRpc("scheduled_task_list", {})
  expect(mockFailedTasks).not.toHaveBeenCalled()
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
    "2026-07-30T00:00:00.000Z",
    undefined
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
  const target = {
    taskId: "a",
    expectedCreatedAt: "2026-01-01T00:00:00.000Z",
    expectedUpdatedAt: "2026-01-02T00:00:00.000Z",
    expectedDefinitionRevision: "first",
  }
  const input = { name: "Nightly", type: "chat", trigger: { type: "interval", intervalMs: 60_000 } }
  await dispatchScheduledTaskRpc("scheduled_task_create", {
    input: { ...input, authorizedBy: { kind: "local-person" } },
    ...claim,
  })
  expect(scheduler.createTask).toHaveBeenLastCalledWith(
    expect.not.objectContaining({ authorizedBy: expect.anything() }),
    { localAuthorization }
  )
  await dispatchScheduledTaskRpc("scheduled_task_update", { target, input: {}, ...claim })
  expect(scheduler.updateTask.mock.calls.at(-1)![2].localAuthorization).toBe(localAuthorization)
  await dispatchScheduledTaskRpc("scheduled_task_resume", { target, ...claim })
  expect(scheduler.resumeTask.mock.calls.at(-1)![2]).toEqual({ localAuthorization })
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

it("dispatches the paired occurrence edits and a task-bound resend", async () => {
  const runAt = new Date()
  const payload = { taskId: "t", runId: "e", failedOnly: true, runAt: runAt.toISOString() }
  for (const command of [
    "scheduled_task_skip_next",
    "scheduled_task_reschedule_next",
    "scheduled_task_resend_notification",
  ]) {
    expect(isScheduledTaskRpc(command)).toBe(true)
    await dispatchScheduledTaskRpc(command, payload)
  }
  expect(scheduler.skipNextOccurrence).toHaveBeenCalledWith("t", undefined)
  expect(scheduler.rescheduleNextOccurrence).toHaveBeenCalledWith("t", runAt, undefined)
  expect(scheduler.resendExecutionNotification).toHaveBeenCalledWith("e", {
    expectedTaskId: "t",
    failedOnly: true,
  })
})

it("uses the scheduler wire rules for remote inputs and preserves partial edits", async () => {
  await expect(
    dispatchScheduledTaskRpc("scheduled_task_create", {
      input: {
        name: "Once",
        type: "test",
        trigger: { type: "once", runAt: "2028-02-30T08:00:00Z" },
      },
    })
  ).rejects.toThrow()
  await expect(
    dispatchScheduledTaskRpc("scheduled_task_update", {
      taskId: "t",
      input: { config: { maxRetries: -1 } },
    })
  ).rejects.toThrow()
  await dispatchScheduledTaskRpc("scheduled_task_update", {
    taskId: "t",
    input: {
      trigger: {
        nextRunOverride: { runAt: "2031-01-01T08:22:00Z", replacesSlot: "2031-01-01T08:20:00Z" },
      },
    },
  })
  expect(scheduler.updateTask).toHaveBeenLastCalledWith(
    "t",
    expect.objectContaining({
      trigger: {
        nextRunOverride: {
          runAt: new Date("2031-01-01T08:22:00Z"),
          replacesSlot: new Date("2031-01-01T08:20:00Z"),
        },
      },
    }),
    {}
  )
})

it("T062 returns the accepted run while a paired job is still running", async () => {
  const row = {
    id: "manual-req",
    taskId: "task-1",
    status: "running",
    startedAt: new Date(),
    logs: [],
  }
  let finish!: () => void
  const done = new Promise<void>((resolve) => {
    finish = resolve
  })
  let accepted!: () => void
  const started = new Promise<void>((resolve) => {
    accepted = resolve
  })
  scheduler.runTaskNow.mockImplementationOnce(async (_id, options) => {
    options.onAccepted?.(row)
    accepted()
    await done
    row.status = "completed"
    return row
  })
  const reply = dispatchScheduledTaskRpc("scheduled_task_run_now", {
    taskId: "task-1",
    requestId: "req",
  })
  try {
    await started
    expect(
      await Promise.race([
        reply,
        new Promise((resolve) => setTimeout(() => resolve("waiting"), 40)),
      ])
    ).toMatchObject({ id: "manual-req", status: "running" })
    expect(scheduler.runTaskNow).toHaveBeenCalledTimes(1)
  } finally {
    finish()
  }
  expect(await reply).toMatchObject({ id: "manual-req", status: "running" })
})

it("T062 keeps an immediate terminal answer for skipped work and older peers", async () => {
  const skipped = { id: "manual-other", status: "skipped" }
  scheduler.runTaskNow.mockResolvedValueOnce(skipped).mockResolvedValueOnce(skipped)
  expect(
    await dispatchScheduledTaskRpc("scheduled_task_run_now", { taskId: "a", requestId: "other" })
  ).toEqual(skipped)
  expect(await dispatchScheduledTaskRpc("scheduled_task_run_now", { taskId: "a" })).toEqual(skipped)
  expect(scheduler.runTaskNow).toHaveBeenLastCalledWith("a", { triggerSource: "run-now" })
})

it("T094/T095/T097 resolves delivery on the owner for detail and both history paths", async () => {
  const queued = { id: "run", taskId: "t", delivery: { status: "queued" } }
  const delivered = { ...queued, delivery: { status: "delivered" } }
  schedulerDb.getExecution.mockResolvedValueOnce(queued)
  schedulerDb.getRecentExecutions.mockResolvedValueOnce([queued])
  schedulerDb.getTaskExecutions.mockResolvedValueOnce([queued])
  schedulerDb.resolveExecutionDeliveries
    .mockResolvedValueOnce([delivered])
    .mockResolvedValueOnce([delivered])
    .mockResolvedValueOnce([delivered])
  expect(await dispatchScheduledTaskRpc("scheduled_task_get_run", { runId: "run" })).toEqual(
    delivered
  )
  expect(await dispatchScheduledTaskRpc("scheduled_task_runs", {})).toEqual([delivered])
  expect(await dispatchScheduledTaskRpc("scheduled_task_runs", { taskId: "t" })).toEqual([
    delivered,
  ])
})

it("requires the intended task for bound cancellation", async () => {
  await expect(
    dispatchScheduledTaskRpc("scheduled_task_cancel_bound_run", { runId: "r" })
  ).rejects.toThrow("taskId")
  expect(scheduler.cancelExecution).not.toHaveBeenCalled()
  scheduler.cancelExecution.mockResolvedValueOnce({ cancelled: false, reason: "task-mismatch" })
  await expect(
    dispatchScheduledTaskRpc("scheduled_task_cancel_bound_run", { runId: "r", taskId: "t" })
  ).resolves.toMatchObject({ cancelled: false, reason: "task-mismatch" })
  expect(scheduler.cancelExecution).toHaveBeenCalledWith("r", "t")
})

it("dispatches cancellation and resend for the reviewed run revision", async () => {
  const target = { taskId: "t", runId: "manual", expectedRunRevision: "original" }
  await dispatchScheduledTaskRpc("scheduled_task_cancel_bound_run", { target })
  await dispatchScheduledTaskRpc("scheduled_task_resend_notification", {
    target,
    adminLease: "approved",
    failedOnly: false,
  })
  expect(scheduler.cancelExecution).toHaveBeenCalledWith("manual", "t", "original")
  expect(scheduler.resendExecutionNotification).toHaveBeenCalledWith("manual", {
    expectedTaskId: "t",
    expectedRunRevision: "original",
    failedOnly: false,
  })
})

it.each(["scheduled_task_cancel_bound_run", "scheduled_task_resend_notification"])(
  "rejects mixed, unbound and partial run references on %s",
  async (command) => {
    const ids = { taskId: "t", runId: "manual" }
    const target = { ...ids, expectedRunRevision: "original" }
    for (const payload of [
      { target, ...ids },
      { target, taskId: "t" },
      { target, runId: "manual" },
      { target: ids },
      { target: { ...target, expectedRunRevision: "" } },
      { target: { ...target, taskId: undefined } },
      target,
    ]) {
      await expect(dispatchScheduledTaskRpc(command, payload)).rejects.toThrow()
    }
    expect(scheduler.cancelExecution).not.toHaveBeenCalled()
    expect(scheduler.resendExecutionNotification).not.toHaveBeenCalled()
  }
)

it("does not treat a versioned target as an unbound cancellation", async () => {
  const target = { taskId: "t", runId: "manual", expectedRunRevision: "original" }
  await expect(
    dispatchScheduledTaskRpc("scheduled_task_cancel_run", { runId: "manual", target })
  ).rejects.toThrow()
  expect(scheduler.cancelExecution).not.toHaveBeenCalled()
})

it("routes one host snapshot request and rejects malformed page boundaries", async () => {
  const command = "scheduled_task_run_snapshot"
  expect(isScheduledTaskRpc(command)).toBe(true)
  const result = { revision: "recent", rows: [] }
  schedulerDb.runSnapshotPage.mockResolvedValueOnce(result)
  expect(
    await dispatchScheduledTaskRpc(command, {
      limit: 200,
      since: new Date(1000).toISOString(),
      revision: "recent",
      offset: 200,
    })
  ).toEqual(result)
  expect(schedulerDb.runSnapshotPage).toHaveBeenCalledWith(200, 1000, "recent", 200)
  for (const bad of [
    { limit: 200, offset: 1 },
    { limit: 30001 },
    { limit: 0 },
    { limit: 100, revision: "" },
    { limit: 200, since: "later" },
  ]) {
    await expect(dispatchScheduledTaskRpc(command, bad)).rejects.toThrow()
  }
  expect(schedulerDb.runSnapshotPage).toHaveBeenCalledTimes(1)
})

it("carries the approved version through backfill preview and batch dispatch", async () => {
  const expectedTask = {
    id: "bf",
    updatedAt: "2026-10-01T00:00:00.000Z",
    definitionRevision: "version",
  }
  const start = "2026-02-01T01:00:00.000Z",
    end = "2026-02-01T04:00:00.000Z"
  const request = { taskId: "bf", start, end, reprocess: "all", concurrency: 2, expectedTask }
  const range = {
    start: new Date(start),
    end: new Date(end),
    reprocess: "all",
    concurrency: 2,
    expectedTask,
  }
  const slot = { scheduledFor: range.start, status: "missing" }
  scheduler.previewBackfill.mockResolvedValueOnce([slot])
  scheduler.backfillTask.mockResolvedValueOnce([{ id: "bf-run" }])
  await expect(
    dispatchScheduledTaskRpc("scheduled_task_preview_backfill", request)
  ).resolves.toEqual([slot])
  expect(scheduler.previewBackfill).toHaveBeenCalledWith("bf", range)
  await expect(dispatchScheduledTaskRpc("scheduled_task_backfill_batch", request)).resolves.toEqual(
    [{ id: "bf-run" }]
  )
  expect(scheduler.backfillTask).toHaveBeenCalledWith("bf", range)
  await expect(
    dispatchScheduledTaskRpc("scheduled_task_backfill_batch", { ...request, expectedTask: {} })
  ).rejects.toThrow()
})

it("accepts only a versioned replacement through commit_import", async () => {
  const data = { version: 1, tasks: [] }
  const expectedTaskVersions = [
    { id: "task", updatedAt: "2026-02-01T01:00:00.000Z", definitionRevision: "frozen" },
  ]
  const outcome = { imported: 1, skipped: 0, errors: [] }
  scheduler.importTasks.mockResolvedValueOnce(outcome)
  await expect(
    dispatchScheduledTaskRpc("scheduled_task_commit_import", {
      data,
      mode: "replace",
      expectedTaskVersions,
    })
  ).resolves.toEqual(outcome)
  expect(scheduler.importTasks).toHaveBeenLastCalledWith(data, "replace", {
    expectedTaskVersions,
    provenance: undefined,
  })
  await expect(
    dispatchScheduledTaskRpc("scheduled_task_commit_import", { data, mode: "replace" })
  ).rejects.toThrow(/versions/)
  await expect(
    dispatchScheduledTaskRpc("scheduled_task_commit_import", {
      data,
      mode: "replace",
      expectedTaskVersions: [{ id: "task" }],
    })
  ).rejects.toThrow()
})

it.each([null, { deadline: 1234, limit: true, once: false }])(
  "T130 preserves the approved manual exception through paired admission (%j)",
  async (expectedManualException) => {
    const target = {
      expectedCreatedAt: "2026-01-01T00:00:00.000Z",
      expectedUpdatedAt: "2026-01-02T00:00:00.000Z",
      expectedDefinitionRevision: "first",
      expectedNextRunAt: null,
      expectedManualException,
    }
    scheduler.runTaskNow.mockResolvedValueOnce(null)
    await dispatchScheduledTaskRpc("scheduled_task_run_now", { target: { taskId: "a", ...target } })
    expect(scheduler.runTaskNow).toHaveBeenCalledWith("a", { triggerSource: "run-now", ...target })
  }
)

it.each(["run_now", "pause", "resume", "delete"])(
  "T033/T130 binds paired %s to the original row and rejects incomplete targets",
  async (action) => {
    const name = "scheduled_task_" + action
    const target = {
      expectedCreatedAt: "2026-01-01T00:00:00.000Z",
      expectedUpdatedAt: "2026-01-02T00:00:00.000Z",
      expectedDefinitionRevision: "first",
    }
    const method =
      action === "run_now"
        ? scheduler.runTaskNow
        : action === "pause"
          ? scheduler.pauseTask
          : action === "resume"
            ? scheduler.resumeTask
            : scheduler.deleteTask
    method.mockResolvedValue(null)
    await expect(
      dispatchScheduledTaskRpc(name, {
        target: { taskId: "a", ...target, expectedCreatedAt: undefined },
      })
    ).rejects.toThrow()
    const reference = { target: { taskId: "a", ...target } }
    await expect(dispatchScheduledTaskRpc(name, { taskId: "b", ...reference })).rejects.toThrow()
    await expect(dispatchScheduledTaskRpc(name, { target })).rejects.toThrow()
    expect(method).not.toHaveBeenCalled()
    await dispatchScheduledTaskRpc(name, reference)
    expect(method.mock.calls.at(-1)!.slice(0, 2)).toEqual(["a", expect.objectContaining(target)])
  }
)

it("T055/T060 admits only complete paired edit or occurrence references", async () => {
  const reviewed = {
    expectedCreatedAt: "2026-01-01T00:00:00.000Z",
    expectedUpdatedAt: "2026-01-02T00:00:00.000Z",
    expectedDefinitionRevision: null,
  }
  const runAt = "2030-01-02T00:00:00.000Z"
  const slot = { ...reviewed, expectedNextRunAt: "2030-01-01T00:00:00.000Z" }
  const target = { taskId: "t", ...reviewed }
  for (const command of ["scheduled_task_skip_next", "scheduled_task_reschedule_next"]) {
    await expect(dispatchScheduledTaskRpc(command, { target, runAt })).rejects.toThrow()
    await expect(
      dispatchScheduledTaskRpc(command, {
        taskId: "other",
        target: { taskId: "t", ...slot },
        runAt,
      })
    ).rejects.toThrow()
    await dispatchScheduledTaskRpc(command, { target: { taskId: "t", ...slot }, runAt })
  }
  await expect(
    dispatchScheduledTaskRpc("scheduled_task_update", {
      taskId: "other",
      target,
      input: { name: "new" },
    })
  ).rejects.toThrow()
  await dispatchScheduledTaskRpc("scheduled_task_update", {
    target,
    input: { name: "new" },
    source: "user",
  })
  expect(scheduler.updateTask).toHaveBeenCalledTimes(1)
  expect(scheduler.updateTask).toHaveBeenCalledWith("t", expect.objectContaining({ name: "new" }), {
    source: "user",
    ...reviewed,
  })
  expect(scheduler.skipNextOccurrence).toHaveBeenCalledTimes(1)
  expect(scheduler.skipNextOccurrence).toHaveBeenCalledWith("t", slot)
  expect(scheduler.rescheduleNextOccurrence).toHaveBeenCalledTimes(1)
  expect(scheduler.rescheduleNextOccurrence).toHaveBeenCalledWith("t", new Date(runAt), slot)
})

it("T108 distinguishes an unversioned cancellation from a missing revision or a resend", async () => {
  const target = { taskId: "a", runId: "old", expectedRunRevision: null }
  await dispatchScheduledTaskRpc("scheduled_task_cancel_bound_run", { target })
  expect(scheduler.cancelExecution).toHaveBeenCalledWith("old", "a", null)
  await expect(
    dispatchScheduledTaskRpc("scheduled_task_resend_notification", { target })
  ).rejects.toThrow()
  expect(scheduler.resendExecutionNotification).not.toHaveBeenCalled()
})

it("T066 binds take-back deletion to the remote occurrence and the counters in the same snapshot", async () => {
  const target = {
    expectedCreatedAt: "2026-01-01T00:00:00.000Z",
    expectedUpdatedAt: "2026-01-02T00:00:00.000Z",
    expectedDefinitionRevision: "first",
    expectedNextRunAt: "2030-01-01T00:00:00.000Z",
  }
  const expectedRunStats = { runCount: 1, successCount: 1, failureCount: 0 }
  scheduler.deleteTask.mockResolvedValueOnce(false)
  await expect(
    dispatchScheduledTaskRpc("scheduled_task_delete", {
      target: { taskId: "clock", ...target },
      confirmStop: true,
      expectedRunStats,
    })
  ).resolves.toBe(false)
  expect(scheduler.deleteTask).toHaveBeenCalledWith("clock", {
    ...target,
    confirmStop: true,
    expectedRunStats,
  })
})

it("T062 forwards the receipt-only read without hiding normal detail rows", async () => {
  schedulerDb.getExecution.mockResolvedValueOnce(null)
  await expect(
    dispatchScheduledTaskRpc("scheduled_task_get_run", { runId: "manual-run", receiptOnly: true })
  ).resolves.toBeNull()
  expect(schedulerDb.getExecution).toHaveBeenCalledWith("manual-run", {
    includePendingStarts: true,
    receiptOnly: true,
  })
})
