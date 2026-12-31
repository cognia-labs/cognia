/** @jest-environment jsdom */

const call = jest.fn()
const issue = jest.fn()
const pairedCall = jest.fn((name: string, args: unknown) =>
  name === "host_admin_lease_issue" ? issue(args) : call(name, args)
)
let remoteActive = false
let remoteTransport = { call: pairedCall }
let profile = "desktop"

jest.mock("@/lib/platform/capabilities", () => ({
  ...jest.requireActual("@/lib/platform/capabilities"),
  detectHostProfile: () => profile,
}))
jest.mock("@/lib/tauri", () => ({
  transport: { call: (...args: unknown[]) => call(...args) },
}))
jest.mock("@/lib/tauri/transport-routing", () => ({
  isRemoteHostActive: () => remoteActive,
  getActiveRemoteTransport: () => (remoteActive ? remoteTransport : null),
  subscribeActiveRemoteTransport: () => () => {},
}))
jest.mock("./scheduler-db", () => ({
  schedulerDb: {
    pinned: () => ({ isActive: () => true }),
    getAllTasks: jest.fn(),
    getFilteredTasks: jest.fn(),
    getTaskExecutions: jest.fn(),
    getStatistics: jest.fn(),
    getRecentExecutions: jest.fn(),
    getUpcomingTasks: jest.fn(),
    cleanupOldExecutions: jest.fn(),
  },
}))
jest.mock("./task-scheduler", () => ({
  getTaskScheduler: jest.fn(() => ({
    createTask: jest.fn(),
    updateTask: jest.fn(),
    deleteTask: jest.fn(),
    getTask: jest.fn(),
    pauseTask: jest.fn(),
    resumeTask: jest.fn(),
    runTaskNow: jest.fn(),
    backfillTask: jest.fn(),
    exportTasks: jest.fn(),
    importTasks: jest.fn(),
    cancelExecution: jest.fn(async () => ({ cancelled: true })),
    resendExecutionNotification: jest.fn(),
  })),
}))

import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { schedulerDb } from "./scheduler-db"
import { getTaskScheduler } from "./task-scheduler"
import { SchedulerApprovalCancelledError } from "./errors"
import { getSchedulerDataSource, pairedSchedulerDataSource } from "./scheduler-data-source"
import { dispatchScheduledTaskRpc } from "./scheduled-task-rpc"
import { makeTaskExecution } from "@/lib/storybook/fixtures/scheduler"
import { transport } from "@/lib/tauri/transport-instance"
import {
  answerHostApproval,
  subscribeHostApproval,
  __resetHostApprovalForTests,
} from "@/lib/plugin/lifecycle/host-approval-prompt"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import {
  __resetSchedulerHostTargetForTesting,
  setPreferredSchedulerHostTarget,
} from "./scheduler-host-target"

beforeEach(() => {
  call.mockReset()
  issue.mockReset().mockResolvedValue({ token: "approved", expiresAt: Date.now() + 600_000 })
  remoteActive = false
  remoteTransport = { call: pairedCall }
  profile = "desktop"
  __resetSchedulerHostTargetForTesting()
  jest.clearAllMocks()
})

afterEach(() => {
  __resetHostApprovalForTests()
  clearActiveRuntimeTargetContext()
})

it("keeps reading this device's schedule while a remote host is active if the user chose local", async () => {
  remoteActive = true
  setPreferredSchedulerHostTarget("local")
  ;(schedulerDb.getAllTasks as jest.Mock).mockResolvedValue([])

  const source = getSchedulerDataSource()
  await source.listTasks()

  expect(source.host).toBe("local")
  expect(call).not.toHaveBeenCalled()

  // A remembered `paired` preference only takes effect while a paired host exists.
  setPreferredSchedulerHostTarget("paired")
  expect(getSchedulerDataSource().host).toBe("remote")
  remoteActive = false
  expect(getSchedulerDataSource().host).toBe("local")
})

it("uses the local scheduler database while no remote host is active", async () => {
  ;(schedulerDb.getAllTasks as jest.Mock).mockResolvedValue([])

  const source = getSchedulerDataSource()
  await source.listTasks()

  expect(source.host).toBe("local")
  expect(schedulerDb.getAllTasks).toHaveBeenCalled()
  expect(call).not.toHaveBeenCalled()
})

it("resolves an entire local page in its original account and withholds it after a switch", async () => {
  const real = jest.requireActual<typeof import("./scheduler-db")>("./scheduler-db")
  const home = real.schedulerDb.pinned()
  const pin = jest.spyOn(schedulerDb, "pinned").mockReturnValue(home)
  const rows = [makeTaskExecution({ id: "first" }), makeTaskExecution({ id: "second" })]
  jest.mocked(schedulerDb.getTaskExecutions).mockResolvedValueOnce(rows)
  const page = jest.spyOn(home, "getTaskExecutions").mockResolvedValue(rows)
  const active = jest.spyOn(home, "isActive").mockReturnValue(true)
  const resolve = jest.spyOn(home, "resolveExecutionDeliveries").mockImplementation(async () => {
    active.mockReturnValue(false)
    return rows
  })
  try {
    const source = getSchedulerDataSource()
    await expect(source.getTaskExecutions("task-1", 2, "before", "chat", "id")).rejects.toThrow(
      /account/i
    )
    expect(page).toHaveBeenCalledWith("task-1", 2, "before", "id")
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(resolve).toHaveBeenCalledWith(rows)
    expect(pin).toHaveBeenCalledTimes(1)
  } finally {
    pin.mockRestore()
  }
})

it("routes task reads to the active remote host and hydrates dates", async () => {
  remoteActive = true
  call.mockResolvedValue([
    {
      id: "task-1",
      name: "Remote",
      type: "chat",
      status: "active",
      trigger: { type: "once", runAt: "2026-07-31T00:00:00.000Z" },
      payload: {},
      config: {},
      notification: {},
      tags: [],
      createdAt: "2026-07-30T00:00:00.000Z",
      updatedAt: "2026-07-30T01:00:00.000Z",
      nextRunAt: "2026-07-31T00:00:00.000Z",
      runCount: 0,
      successCount: 0,
      failureCount: 0,
      createdBy: { kind: "user" },
    },
  ])

  const source = getSchedulerDataSource()
  const tasks = await source.listTasks({ statuses: ["active"] })

  expect(source.host).toBe("remote")
  expect(call).toHaveBeenCalledWith("scheduled_task_list", {
    filter: { statuses: ["active"] },
  })
  expect(tasks[0]?.createdAt).toBeInstanceOf(Date)
  expect(tasks[0]?.nextRunAt).toBeInstanceOf(Date)

  const [waiting] = await pairedSchedulerDataSource.listFailedTasks()
  expect(call).toHaveBeenLastCalledWith("scheduled_task_list", { filter: { waiting: true } })
  expect(waiting.createdAt).toBeInstanceOf(Date)
})

it("sends task provenance hints with remote mutations", async () => {
  remoteActive = true
  call.mockResolvedValueOnce(true).mockResolvedValueOnce(null)

  const source = getSchedulerDataSource()
  await source.deleteTask("task-1", "agent")
  await source.runTaskNow("task-1", { taskType: "agent", triggerSource: "run-now" })

  expect(issue).not.toHaveBeenCalled()
  expect(call).toHaveBeenNthCalledWith(1, "scheduled_task_delete", {
    taskId: "task-1",
    taskType: "agent",
  })
  expect(call).toHaveBeenNthCalledWith(2, "scheduled_task_run_now", {
    taskId: "task-1",
    taskType: "agent",
    triggerSource: "run-now",
  })
})

it("marks a person's remote edit and nothing else", async () => {
  remoteActive = true
  call.mockResolvedValue(null)

  const source = getSchedulerDataSource()
  await source.updateTask("task-1", { name: "a" }, "agent", { source: "user" })
  await source.updateTask("task-1", { name: "b" }, "agent", { source: "plugin" })
  await source.updateTask("task-1", { name: "c" })

  expect(call).toHaveBeenNthCalledWith(1, "scheduled_task_update", {
    taskId: "task-1",
    input: { name: "a" },
    taskType: "agent",
    source: "user",
  })
  expect(call).toHaveBeenNthCalledWith(2, "scheduled_task_update", {
    taskId: "task-1",
    input: { name: "b" },
    taskType: "agent",
  })
  expect(call).toHaveBeenNthCalledWith(3, "scheduled_task_update", {
    taskId: "task-1",
    input: { name: "c" },
    taskType: undefined,
  })
})

it("forwards the selected run revision to the local scheduler", async () => {
  const engine = getTaskScheduler()
  jest.mocked(getTaskScheduler).mockReturnValueOnce(engine).mockReturnValueOnce(engine)
  const source = getSchedulerDataSource()
  const options = { expectedTaskId: "t", expectedRunRevision: "original", failedOnly: false }
  await source.cancelExecution("manual", "t", "original")
  await source.resendExecutionNotification("manual", options)
  expect(engine.cancelExecution).toHaveBeenCalledWith("manual", "t", "original")
  expect(engine.resendExecutionNotification).toHaveBeenCalledWith("manual", options)
})

it("binds paired run actions without sending a second ID-only reference", async () => {
  remoteActive = true
  setPreferredSchedulerHostTarget("paired")
  const engine = getTaskScheduler()
  jest.mocked(getTaskScheduler).mockReturnValueOnce(engine).mockReturnValueOnce(engine)
  const row = makeTaskExecution({ taskId: "t", id: "manual", runRevision: "original" })
  call
    .mockResolvedValueOnce(JSON.parse(JSON.stringify(row)))
    .mockImplementation(dispatchScheduledTaskRpc)
  const source = getSchedulerDataSource()
  const reviewed = (await source.getExecution("manual"))!
  await source.cancelExecution(reviewed.id, reviewed.taskId, reviewed.runRevision)
  await source.resendExecutionNotification(reviewed.id, {
    expectedTaskId: reviewed.taskId,
    expectedRunRevision: reviewed.runRevision,
    failedOnly: false,
  })
  const target = { taskId: "t", runId: "manual", expectedRunRevision: "original" }
  expect(call.mock.calls).toStrictEqual([
    ["scheduled_task_get_run", { runId: "manual" }],
    ["scheduled_task_cancel_bound_run", { target }],
    ["scheduled_task_resend_notification", { target, adminLease: "approved", failedOnly: false }],
  ])
  expect(issue).toHaveBeenCalledTimes(1)
  expect(engine.cancelExecution).toHaveBeenCalledWith("manual", "t", "original")
  expect(engine.resendExecutionNotification).toHaveBeenCalledWith("manual", {
    expectedTaskId: "t",
    expectedRunRevision: "original",
    failedOnly: false,
  })
})

it("requires a task before requesting approval or sending a paired run revision", async () => {
  remoteActive = true
  const source = getSchedulerDataSource()
  await expect(source.cancelExecution("manual", undefined, "original")).rejects.toThrow("taskId")
  await expect(
    source.resendExecutionNotification("manual", {
      expectedRunRevision: "original",
    })
  ).rejects.toThrow("taskId")
  expect(issue).not.toHaveBeenCalled()
  expect(call).not.toHaveBeenCalled()
})

it("does not retry a bound action by ID when the paired host lacks the command", async () => {
  remoteActive = true
  const source = getSchedulerDataSource()
  call.mockRejectedValue({ code: "unknown_command" })
  await expect(source.cancelExecution("manual", "t", "original")).resolves.toEqual({
    cancelled: false,
    reason: "unsupported-on-remote",
  })
  await expect(
    source.resendExecutionNotification("manual", {
      expectedTaskId: "t",
      expectedRunRevision: "original",
    })
  ).resolves.toEqual({ ok: false, reason: "unsupported-on-remote" })
  const target = { taskId: "t", runId: "manual", expectedRunRevision: "original" }
  expect(call.mock.calls).toEqual([
    ["scheduled_task_cancel_bound_run", { target }],
    ["scheduled_task_resend_notification", { target, adminLease: "approved" }],
  ])
})

describe("cancelling a run on a paired host", () => {
  it("preserves legacy bound cancellation without a revision", async () => {
    remoteActive = true
    call.mockResolvedValue({ cancelled: true })
    await getSchedulerDataSource().cancelExecution("manual", "t")
    expect(call).toHaveBeenCalledWith("scheduled_task_cancel_bound_run", {
      taskId: "t",
      runId: "manual",
    })
  })

  it("carries the request over the scheduled_task_cancel_run command", async () => {
    remoteActive = true
    setPreferredSchedulerHostTarget("paired")
    call.mockResolvedValue({ cancelled: true })

    await expect(getSchedulerDataSource().cancelExecution("run-9")).resolves.toEqual({
      cancelled: true,
    })
    expect(call).toHaveBeenCalledWith("scheduled_task_cancel_run", { runId: "run-9" })
  })

  it("returns the host's own outcome rather than a local guess", async () => {
    remoteActive = true
    setPreferredSchedulerHostTarget("paired")
    // Only the owning host knows this. Flattening it into a local answer is how
    // a user ends up watching a run they believe they stopped.
    call.mockResolvedValue({ cancelled: false, reason: "already-settled", status: "failed" })

    await expect(getSchedulerDataSource().cancelExecution("run-9")).resolves.toMatchObject({
      reason: "already-settled",
      status: "failed",
    })
  })

  it("reports an older paired host as unsupported, not as a finished run", async () => {
    remoteActive = true
    setPreferredSchedulerHostTarget("paired")
    call.mockRejectedValue(new Error("unknown desktop-write command: scheduled_task_cancel_run"))

    await expect(getSchedulerDataSource().cancelExecution("run-9")).resolves.toEqual({
      cancelled: false,
      reason: "unsupported-on-remote",
    })
  })

  it("rethrows a dropped connection instead of blaming the other machine", async () => {
    remoteActive = true
    setPreferredSchedulerHostTarget("paired")
    call.mockRejectedValue(new Error("transport closed"))

    await expect(getSchedulerDataSource().cancelExecution("run-9")).rejects.toThrow(
      "transport closed"
    )
  })
})

it("walks every paired page with a stable id and timestamp including the 201st failure", async () => {
  remoteActive = true
  setPreferredSchedulerHostTarget("paired")
  const source = getSchedulerDataSource()
  const since = new Date()
  const rows = Array.from({ length: 201 }, (_, n) => ({
    id: String(201 - n).padStart(3, "0"),
    startedAt: since.toISOString(),
    logs: [],
    status: n === 200 ? "failed" : "completed",
  }))
  call.mockImplementation(async (command, { limit, beforeStartedAt, beforeId }) => {
    expect(command).toBe("scheduled_task_runs")
    if (beforeStartedAt) expect(beforeStartedAt).toBe(since.toISOString())
    expect(limit).toBeLessThanOrEqual(200)
    return rows.filter((row) => !beforeId || row.id < beforeId).slice(0, limit)
  })
  const all = await source.getExecutionsSince(since)
  expect(all).toHaveLength(201)
  expect(all.at(-1)).toMatchObject({ status: "failed", startedAt: since })
  expect(await source.getRecentExecutions(1000)).toHaveLength(201)
  expect(call).toHaveBeenCalledTimes(4)
  call.mockResolvedValue(rows.slice(0, 200))
  await expect(source.getExecutionsSince(since)).rejects.toThrow(/cursor/i)
})

it("distinguishes unavailable paired commands from transport failures", async () => {
  remoteActive = true
  setPreferredSchedulerHostTarget("paired")
  const source = getSchedulerDataSource()
  const now = new Date()
  const operations = [
    () => source.skipNextOccurrence("task"),
    () => source.rescheduleNextOccurrence("task", now),
    () => source.previewBackfill("task", { start: now, end: now }),
    () => source.backfillTask("task", { start: now, end: now }),
    () => source.importTasks({ version: 1, tasks: [] }, "replace", []),
    () => source.getRecentExecutions(10),
  ]
  for (const operation of operations) {
    call.mockRejectedValueOnce(new Error("unknown desktop-write command: scheduled_task_future"))
    await expect(operation()).rejects.toMatchObject({ code: "unsupported-on-remote" })
    call.mockRejectedValueOnce(
      Object.assign(
        new Error("RPC command 'scheduled_task_future' is not exposed to mobile clients"),
        { code: "unknown_command" }
      )
    )
    await expect(operation()).rejects.toMatchObject({ code: "unsupported-on-remote" })
    call.mockRejectedValueOnce(new Error("transport closed"))
    await expect(operation()).rejects.toThrow("transport closed")
  }
})

it("rechecks a bound write after loading the local scheduler", async () => {
  const source = getSchedulerDataSource()
  const refused = () => {
    throw new DOMException("cancelled", "AbortError")
  }
  const args = {
    name: "test",
    type: "chat" as const,
    trigger: { type: "interval" as const, intervalMinutes: 5 },
    workspaceResolved: true,
  }
  await expect(source.createTask(args, refused)).rejects.toMatchObject({ name: "AbortError" })
  await expect(source.deleteTask("task", "chat", refused)).rejects.toMatchObject({
    name: "AbortError",
  })
  await expect(source.runTaskNow("task", {}, refused)).rejects.toMatchObject({ name: "AbortError" })
})

it("T125 merges one paired history stream, reuses an unchanged reply and applies a delta", async () => {
  remoteActive = true
  setPreferredSchedulerHostTarget("paired")
  const source = getSchedulerDataSource()
  const run = {
    id: "run",
    taskId: "t",
    taskType: "test",
    taskName: "example",
    startedAt: new Date().toISOString(),
    status: "running",
    logs: [],
    retryAttempt: 0,
  }
  const plugin = { ...run, id: "plugin", taskType: "plugin" }
  call
    .mockResolvedValueOnce({ revision: "first", rows: [run], nextOffset: 1 })
    .mockResolvedValueOnce({ revision: "first", rows: [plugin] })
    .mockResolvedValueOnce({ revision: "first", baseRevision: "first", rows: [] })
    .mockResolvedValueOnce({
      revision: "second",
      baseRevision: "first",
      rows: [{ ...run, status: "completed" }],
      removedIds: ["plugin"],
    })
  const [rows, concurrent] = await Promise.all([
    source.getRunSnapshot!(200, 50),
    source.getRunSnapshot!(200, 50),
  ])
  expect(concurrent).toBe(rows)
  expect(rows.map((row) => row.id)).toEqual(["run", "plugin"])
  expect(rows[0].startedAt).toBeInstanceOf(Date)
  expect(call).toHaveBeenCalledTimes(2)
  const same = await source.getRunSnapshot!(200, 60)
  expect(same).toBe(rows)
  expect(call).toHaveBeenLastCalledWith(
    "scheduled_task_run_snapshot",
    expect.objectContaining({ revision: "first", limit: 200 })
  )
  expect(await source.getRunSnapshot!(200, 70)).toMatchObject([{ id: "run", status: "completed" }])
})

it.each(["old-first", "new-first"])(
  "isolates paired reads across a local round trip (%s)",
  async (order) => {
    remoteActive = true
    setPreferredSchedulerHostTarget("paired")
    const first = Promise.withResolvers<unknown>()
    const second = Promise.withResolvers<unknown>()
    call.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const oldRead = getSchedulerDataSource().getRunSnapshot!(200, 0)
    const oldResult = oldRead.catch((error: unknown) => error)
    setPreferredSchedulerHostTarget("local")
    expect(getSchedulerDataSource().host).toBe("local")
    setPreferredSchedulerHostTarget("paired")
    const source = getSchedulerDataSource()
    const newRead = source.getRunSnapshot!(200, 0)
    expect(source.getRunSnapshot!(200, 0)).toBe(newRead)
    const finishOld = () => first.resolve({ revision: "old", rows: [] })
    const finishNew = () => second.resolve({ revision: "new", rows: [] })
    if (order === "old-first") {
      finishOld()
      await oldResult
      expect(source.getRunSnapshot!(200, 0)).toBe(newRead)
      finishNew()
    } else {
      finishNew()
      await second.promise
      finishOld()
    }
    expect(newRead).not.toBe(oldRead)
    expect(call).toHaveBeenCalledTimes(2)
    await expect(oldResult).resolves.toEqual(
      expect.objectContaining({ message: expect.stringMatching(/scheduler changed/) })
    )
    expect(await newRead).toEqual([])
    call.mockResolvedValueOnce({ revision: "new", baseRevision: "new", rows: [] })
    await source.getRunSnapshot!(200, 0)
    expect(call).toHaveBeenLastCalledWith(
      "scheduled_task_run_snapshot",
      expect.objectContaining({ revision: "new" })
    )
  }
)

it("T125 reads a legacy paired endpoint in a single descending pass", async () => {
  remoteActive = true
  setPreferredSchedulerHostTarget("paired")
  const source = getSchedulerDataSource()
  call.mockRejectedValueOnce(Object.assign(new Error("old"), { code: "unknown_command" }))
  call.mockResolvedValueOnce([
    { id: "run-1", taskId: "t", taskType: "test", startedAt: new Date(5).toISOString(), logs: [] },
  ])
  expect(await source.getRunSnapshot!(2, 0)).toMatchObject([{ id: "run-1" }])
  expect(call.mock.calls.map((args) => args[0])).toEqual([
    "scheduled_task_run_snapshot",
    "scheduled_task_runs",
  ])
})

it("T125 stops reading on a paired host change between two pages", async () => {
  remoteActive = true
  setPreferredSchedulerHostTarget("paired")
  const source = getSchedulerDataSource()
  call.mockImplementationOnce(async () => {
    remoteTransport = { call: pairedCall }
    return {
      revision: "prior-host",
      rows: [{ id: "prior", startedAt: new Date().toISOString(), logs: [] }],
      nextOffset: 1,
    }
  })
  await expect(source.getRunSnapshot!(100)).rejects.toThrow(/scheduler changed/)
  expect(call).toHaveBeenCalledTimes(1)
  call.mockResolvedValueOnce({ revision: "new", rows: [] })
  expect(await source.getRunSnapshot!(100)).toEqual([])
  expect(call).toHaveBeenLastCalledWith("scheduled_task_run_snapshot", { limit: 100 })
})

it("carries the frozen definition to the paired host for previews and writes", async () => {
  remoteActive = true
  setPreferredSchedulerHostTarget("paired")
  const source = getSchedulerDataSource()
  const expectedTask = {
    id: "task",
    updatedAt: "2026-10-01T00:00:00.000Z",
    definitionRevision: "version",
  }
  const start = new Date("2026-02-01T00:00:00Z"),
    end = new Date("2026-02-02T00:00:00Z")
  const range = { start, end, reprocess: "all" as const, expectedTask }
  const request = { ...range, taskId: "task", start: start.toISOString(), end: end.toISOString() }
  call.mockResolvedValueOnce([{ scheduledFor: request.start, status: "missing" }])
  await expect(source.previewBackfill("task", range)).resolves.toEqual([
    { scheduledFor: start, status: "missing" },
  ])
  expect(call).toHaveBeenLastCalledWith("scheduled_task_preview_backfill", request)
  expect(issue).not.toHaveBeenCalled()
  call.mockResolvedValueOnce([{ id: "run", startedAt: request.start, logs: [] }])
  await expect(source.backfillTask("task", range)).resolves.toMatchObject([
    { id: "run", startedAt: start },
  ])
  expect(call).toHaveBeenLastCalledWith("scheduled_task_backfill_batch", {
    ...request,
    adminLease: "approved",
  })
  const data = { version: 1 as const, tasks: [] }
  call.mockResolvedValueOnce({ imported: 1, skipped: 0, errors: [] })
  await expect(source.importTasks(data, "replace", [expectedTask])).resolves.toMatchObject({
    imported: 1,
  })
  expect(call).toHaveBeenLastCalledWith("scheduled_task_commit_import", {
    adminLease: "approved",
    data,
    mode: "replace",
    expectedTaskVersions: [expectedTask],
  })
})

const reviewed = {
  expectedCreatedAt: "2026-01-01T00:00:00.000Z",
  expectedUpdatedAt: "2026-01-02T00:00:00.000Z",
  expectedDefinitionRevision: "first",
}

it("tells the paired host when the person created or turned on the task themselves", async () => {
  remoteActive = true
  const input = {
    name: "Nightly",
    type: "chat" as const,
    trigger: { type: "interval" as const, intervalMs: 60_000 },
  }
  const at = "2026-01-01T00:00:00.000Z"
  call.mockResolvedValue({ ...input, createdAt: at, updatedAt: at })
  const source = getSchedulerDataSource()
  await source.createTask(input, undefined, LOCAL_PERSON_RUN)
  await source.resumeTask("a", "chat", reviewed, LOCAL_PERSON_RUN)
  await source.createTask(input)
  await source.resumeTask("a", "chat", reviewed)
  expect(call.mock.calls.map(([, request]) => (request as { source?: string }).source)).toEqual([
    "user",
    "user",
    undefined,
    undefined,
  ])
})

it("T033/T130 carries a confirmation target across the paired transport", async () => {
  remoteActive = true
  call.mockResolvedValue(null)
  const target = reviewed
  const source = getSchedulerDataSource()
  await source.runTaskNow("a", { requestId: "id", target })
  await source.pauseTask("a", "agent", target)
  await source.resumeTask("a", "agent", target)
  await source.deleteTask("a", "agent", undefined, target)
  for (const action of ["run_now", "pause", "resume", "delete"]) {
    const request = call.mock.calls.find(([name]) => name === "scheduled_task_" + action)?.[1]
    expect(request).toEqual(expect.objectContaining({ target: { ...target, taskId: "a" } }))
    expect(request).not.toHaveProperty("taskId")
    if (action === "delete") expect(request.adminLease).toBe("approved")
    else expect(request).not.toHaveProperty("adminLease")
  }
  expect(issue).toHaveBeenCalledTimes(1)
})

it("requests approval over the companion transport without a desktop routing override", async () => {
  profile = "cloud-companion"
  const send = jest
    .spyOn(transport, "call")
    .mockImplementation((name, args) => pairedCall(name, args))
  try {
    call.mockResolvedValue({ ok: true })
    await getSchedulerDataSource().resendExecutionNotification("run", { expectedTaskId: "a" })
    expect(send.mock.calls).toEqual([
      [
        "host_admin_lease_issue",
        { operations: ["scheduled_task_resend_notification"], ttlSeconds: 600 },
      ],
      ["scheduled_task_resend_notification", { adminLease: "approved", runId: "run", taskId: "a" }],
    ])
  } finally {
    send.mockRestore()
  }
})

it("T033 asks the paired transport for exactly the operation the user started", async () => {
  remoteActive = true
  const source = getSchedulerDataSource()
  const when = new Date()
  const data = { version: 1, tasks: [] }
  call.mockResolvedValue([])
  await source.deleteTask("a", "agent", undefined, reviewed)
  await source.backfillTask("a", { start: when, end: when })
  await source.importTasks(data)
  await source.importTasks(data, "replace", [])
  await source.resendExecutionNotification("run", { failedOnly: true, expectedTaskId: "a" })
  const commands = ["delete", "backfill_batch", "import", "commit_import", "resend_notification"]
  expect(pairedCall.mock.calls).toEqual(
    commands.flatMap((op) => [
      ["host_admin_lease_issue", { operations: [`scheduled_task_${op}`], ttlSeconds: 600 }],
      [`scheduled_task_${op}`, expect.objectContaining({ adminLease: "approved" })],
    ])
  )
})

it.each(["cancel", "retry"] as const)(
  "T033 holds a paired delete for consent and honors %s",
  async (answer) => {
    remoteActive = true
    issue.mockRejectedValueOnce(new Error("REMOTE_CONSENT_REQUIRED (code K7Q2)"))
    call.mockResolvedValue(true)
    const seen: (string | null)[] = []
    subscribeHostApproval((question) => {
      if (!question) return
      seen.push(question.code)
      expect(call).not.toHaveBeenCalled()
      answerHostApproval(answer)
    })
    const pending = getSchedulerDataSource().deleteTask("a", "agent", undefined, reviewed)
    if (answer === "cancel") {
      await expect(pending).rejects.toBeInstanceOf(SchedulerApprovalCancelledError)
      expect(issue).toHaveBeenCalledTimes(1)
      expect(call).not.toHaveBeenCalled()
    } else {
      await expect(pending).resolves.toBe(true)
      expect(issue).toHaveBeenCalledTimes(2)
      expect(call).toHaveBeenCalledTimes(1)
    }
    expect(seen).toEqual(["K7Q2"])
  }
)

it.each(["transport", "preference", "account", "runtime", "beforeDispatch"])(
  "T033 invalidates a waiting approval when the %s changes",
  async (change) => {
    remoteActive = true
    let active = true
    const pin = jest.spyOn(schedulerDb, "pinned").mockReturnValue({
      isActive: () => active,
    } as ReturnType<typeof schedulerDb.pinned>)
    setActiveRuntimeTargetContext("account_one", "host-one", 0)
    try {
      issue.mockImplementationOnce(async () => {
        if (change === "transport") remoteTransport = { call: pairedCall }
        if (change === "preference") {
          setPreferredSchedulerHostTarget("local")
          setPreferredSchedulerHostTarget("paired")
        }
        if (change === "account") active = false
        if (change === "runtime") {
          setActiveRuntimeTargetContext("account_two", "host-two", 0)
          setActiveRuntimeTargetContext("account_one", "host-one", 0)
        }
        return { token: "old-host", expiresAt: Date.now() + 600_000 }
      })
      const check = () => {
        if (change === "beforeDispatch" && issue.mock.calls.length) active = false
      }
      await expect(
        getSchedulerDataSource().deleteTask("a", "agent", check, reviewed)
      ).rejects.toMatchObject({
        code: "approval_target_changed",
      })
      expect(call).not.toHaveBeenCalled()
    } finally {
      pin.mockRestore()
    }
  }
)

it("T033 cancels the open approval on a host change and never sends it to the next host", async () => {
  remoteActive = true
  call.mockResolvedValue({ imported: 0, skipped: 0, errors: [] })
  issue.mockRejectedValueOnce(new Error("REMOTE_CONSENT_REQUIRED (code K7Q2)"))
  const closed = jest.fn()
  subscribeHostApproval((question) => {
    if (question) setPreferredSchedulerHostTarget("local")
    else closed()
  })
  await expect(
    getSchedulerDataSource().importTasks({ version: 1, tasks: [] })
  ).rejects.toMatchObject({
    name: "AbortError",
  })
  expect(closed).toHaveBeenCalledTimes(2)
  expect(call).not.toHaveBeenCalled()
})

it("T033 captures the transport before the first dispatch check", async () => {
  remoteActive = true
  const switchHost = () => {
    remoteTransport = { call: pairedCall }
  }
  await expect(
    getSchedulerDataSource().deleteTask("a", "agent", switchHost, reviewed)
  ).rejects.toMatchObject({ code: "approval_target_changed" })
  expect(issue).not.toHaveBeenCalled()
  expect(call).not.toHaveBeenCalled()
})

it("T033 shares a live delete approval across reviewed rows only", async () => {
  remoteActive = true
  const source = getSchedulerDataSource()
  call.mockResolvedValue(true)
  await source.deleteTask("a", "agent", undefined, reviewed)
  const second = { ...reviewed, expectedDefinitionRevision: "second" }
  await source.deleteTask("b", "agent", undefined, second)
  await source.deleteTask("plugin", undefined, jest.fn())
  expect(call.mock.calls.map(([, payload]) => payload)).toEqual([
    { taskType: "agent", target: { ...reviewed, taskId: "a" }, adminLease: "approved" },
    { taskType: "agent", target: { ...second, taskId: "b" }, adminLease: "approved" },
    { taskId: "plugin" },
  ])
  expect(issue).toHaveBeenCalledTimes(1)
})

it("T033 drops a cancelled replacement approval without retrying either delete", async () => {
  remoteActive = true
  const source = getSchedulerDataSource()
  call.mockResolvedValue(true)
  await source.deleteTask("first", undefined, undefined, reviewed)
  remoteTransport = { call: pairedCall }
  issue.mockRejectedValueOnce(new Error("REMOTE_CONSENT_REQUIRED (code K7Q2)"))
  subscribeHostApproval((question) => {
    if (question) answerHostApproval("cancel")
  })
  await expect(
    source.deleteTask("cancelled", undefined, undefined, reviewed)
  ).rejects.toBeInstanceOf(SchedulerApprovalCancelledError)
  issue.mockResolvedValueOnce({ token: "fresh", expiresAt: Date.now() + 600_000 })
  await source.deleteTask("later", undefined, undefined, reviewed)
  expect(call.mock.calls.map(([, args]) => [args.target.taskId, args.adminLease])).toEqual([
    ["first", "approved"],
    ["later", "fresh"],
  ])
})

it("T033 never repeats a dispatched delete after a transport abort", async () => {
  remoteActive = true
  const source = getSchedulerDataSource()
  const error = new DOMException("Response lost", "AbortError")
  call.mockResolvedValueOnce(true).mockRejectedValueOnce(error)
  await source.deleteTask("first", undefined, undefined, reviewed)
  await expect(source.deleteTask("second", undefined, undefined, reviewed)).rejects.toBe(error)
  expect(call).toHaveBeenCalledTimes(2)
  expect(issue).toHaveBeenCalledTimes(1)
})

it.each(["expiry", "account", "runtime", "host", "preference"])(
  "T033 does not carry a delete lease over %s",
  async (change) => {
    remoteActive = true
    const source = getSchedulerDataSource()
    let time = Date.now()
    const clock = jest.spyOn(Date, "now").mockImplementation(() => time)
    let active = true
    const pin = jest.spyOn(schedulerDb, "pinned").mockReturnValueOnce({
      isActive: () => active,
    } as ReturnType<typeof schedulerDb.pinned>)
    try {
      call.mockResolvedValue(true)
      setActiveRuntimeTargetContext("account_one", "host-one", 0)
      await source.deleteTask("a", "agent", undefined, reviewed)
      if (change === "expiry") time += 600_001
      if (change === "account") active = false
      if (change === "runtime") {
        setActiveRuntimeTargetContext("account_two", "host-two", 0)
        setActiveRuntimeTargetContext("account_one", "host-one", 0)
      }
      if (change === "host") remoteTransport = { call: pairedCall }
      if (change === "preference") {
        setPreferredSchedulerHostTarget("local")
        setPreferredSchedulerHostTarget("paired")
      }
      issue.mockResolvedValueOnce({ token: "new", expiresAt: time + 600_000 })
      await source.deleteTask("b", "agent", undefined, reviewed)
      expect(issue).toHaveBeenCalledTimes(2)
      expect(call).toHaveBeenLastCalledWith(
        "scheduled_task_delete",
        expect.objectContaining({ adminLease: "new" })
      )
    } finally {
      pin.mockRestore()
      clock.mockRestore()
    }
  }
)

it("keeps a host consent code when no approval dialog is mounted", async () => {
  remoteActive = true
  issue.mockRejectedValueOnce(new Error("REMOTE_CONSENT_REQUIRED (code K7Q2)"))
  await expect(getSchedulerDataSource().resendExecutionNotification("run")).rejects.toMatchObject({
    consentCode: "K7Q2",
  })
  expect(call).not.toHaveBeenCalled()
})

it("T033 refuses dispatch if the final callback switches accounts after loading the scheduler", async () => {
  let active = true
  const home = { isActive: () => active } as ReturnType<typeof schedulerDb.pinned>
  const pinned = jest.spyOn(schedulerDb, "pinned").mockReturnValueOnce(home)
  try {
    await expect(
      getSchedulerDataSource().deleteTask("a", "chat", () => {
        active = false
      })
    ).rejects.toThrow("account changed")
  } finally {
    pinned.mockRestore()
  }
})

it("T055/T060 binds paired edits and next-slot actions without a legacy ID fallback", async () => {
  remoteActive = true
  call.mockResolvedValue(null)
  const source = getSchedulerDataSource()
  const slot = { ...reviewed, expectedNextRunAt: "2030-01-02T00:00:00.000Z" }
  const runAt = new Date("2030-03-01T00:00:00.000Z")
  await source.updateTask("a", { name: "b" }, "agent", { source: "user", ...reviewed })
  await source.skipNextOccurrence("a", slot)
  await source.rescheduleNextOccurrence("a", runAt, slot)
  expect(call.mock.calls).toEqual([
    [
      "scheduled_task_update",
      {
        target: { taskId: "a", ...reviewed },
        taskType: "agent",
        source: "user",
        input: { name: "b" },
      },
    ],
    ["scheduled_task_skip_next", { target: { taskId: "a", ...slot } }],
    [
      "scheduled_task_reschedule_next",
      { target: { taskId: "a", ...slot }, runAt: runAt.toISOString() },
    ],
  ])
  call.mockRejectedValueOnce(Object.assign(new Error("legacy"), { code: "unknown_command" }))
  await expect(
    source.updateTask("a", { name: "b" }, "agent", { source: "user", ...reviewed })
  ).rejects.toMatchObject({ code: "unsupported-on-remote" })
  expect(call).toHaveBeenCalledTimes(4)
})

it("T033 never requests interactive approval for a version-bound plugin deletion", async () => {
  remoteActive = true
  const source = getSchedulerDataSource()
  call.mockResolvedValue(true)
  await source.deleteTask("ui", "agent", undefined, reviewed)
  const current = jest.fn()
  await source.deleteTask("plugin", "agent", current, reviewed, "unattended")
  expect(issue).toHaveBeenCalledTimes(1)
  expect(current).toHaveBeenCalledTimes(1)
  expect(call).toHaveBeenLastCalledWith("scheduled_task_delete", {
    taskType: "agent",
    target: { ...reviewed, taskId: "plugin" },
  })
})

it("T007 T108 binds a paired manual slot and an explicitly unversioned cancellation", async () => {
  remoteActive = true
  const source = getSchedulerDataSource()
  const engine = getTaskScheduler()
  const target = { ...reviewed, expectedNextRunAt: "2030-01-01T00:00:00.000Z" }
  jest.mocked(getTaskScheduler).mockReturnValueOnce(engine).mockReturnValueOnce(engine)
  call.mockImplementation(dispatchScheduledTaskRpc)
  await source.runTaskNow("t", { target })
  expect(engine.runTaskNow).toHaveBeenCalledWith("t", { triggerSource: "run-now", ...target })
  await source.cancelExecution("r", "t", null)
  expect(engine.cancelExecution).toHaveBeenCalledWith("r", "t", null)
})

it("T062 requests only committed receipts when reconciling a paired start", async () => {
  remoteActive = true
  setPreferredSchedulerHostTarget("paired")
  call.mockResolvedValueOnce(null)
  await expect(
    getSchedulerDataSource().getExecution("manual-run", { receiptOnly: true })
  ).resolves.toBeNull()
  expect(call).toHaveBeenCalledWith("scheduled_task_get_run", {
    runId: "manual-run",
    receiptOnly: true,
  })
})
