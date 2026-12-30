/** @jest-environment jsdom */
/**
 * The store and the data source are mocked, so what is under test is this
 * module's own behaviour: which store method each function reaches for, the
 * unfiltered reads in `listUserScheduledTasks`, the `run-now` default, the
 * attribution rules (a plugin may write as itself or for an agent, never as
 * the user), and the write gate on every write.
 */

import { activateAccountDatabase, clearAccountDatabaseSelection } from "@/lib/db/schema"

function switchAwayAndBack() {
  activateAccountDatabase("plugin-scheduler-test")
  clearAccountDatabaseSelection()
}

const state = {
  permissionPolicy: { agentAutoCreate: true } as unknown,
  tasks: [] as unknown[],
  loadTasks: jest.fn(async () => undefined),
  createTask: jest.fn(async (_input: unknown) => ({ id: "t1" })),
  updateTask: jest.fn(async (_taskId: string, _input: unknown) => ({ id: "t1" })),
  deleteTask: jest.fn(async (_taskId: string) => true),
  pauseTask: jest.fn(async (_taskId: string) => true),
  resumeTask: jest.fn(async (_taskId: string) => true),
  runTaskNow: jest.fn(async (_taskId: string, _opts?: unknown) => ({ id: "e1" })),
  cancelExecution: jest.fn(async (_executionId: string) => ({ cancelled: true })),
}

jest.mock("@/stores/scheduler/scheduler-store", () => ({
  useSchedulerStore: { getState: () => state },
}))

const getExecution = jest.fn(async (_id: string) => null as unknown)
let pairedIdentity = "a"
jest.mock("@/lib/scheduler/scheduler-host-target", () => ({
  pairedSchedulerHostIdentity: () => pairedIdentity,
  schedulerManagementIdentity: () => pairedIdentity,
  describeSchedulerTargetHost: jest.fn(async () => ({
    platform: "headless",
    capabilities: ["sidecar"],
  })),
}))
const task = {
  type: "chat",
  createdAt: new Date("2026-06-30T01:02:03.000Z"),
  updatedAt: new Date("2026-06-30T02:02:03.000Z"),
  definitionRevision: "original",
  nextRunAt: new Date("2026-07-02T02:02:03.000Z"),
}
const action = {
  expectedCreatedAt: task.createdAt.toISOString(),
  expectedUpdatedAt: task.updatedAt.toISOString(),
  expectedDefinitionRevision: task.definitionRevision,
}
const occurrence = { ...action, expectedNextRunAt: task.nextRunAt.toISOString() }
const source = {
  getExecution,
  updateTask: jest.fn(),
  deleteTask: jest.fn(),
  pauseTask: jest.fn(),
  resumeTask: jest.fn(),
  runTaskNow: jest.fn(),
  cancelExecution: jest.fn(),
  host: "local" as "local" | "remote",
  getTask: jest.fn(async (taskId: string) =>
    taskId === "missing" ? null : ({ id: taskId, ...task } as unknown)
  ),
  listTasks: jest.fn(async (_filter?: unknown) => [] as unknown[]),
  getTaskExecutions: jest.fn(async (..._args: unknown[]) => [] as unknown[]),
  getRecentExecutions: jest.fn(async (_limit: number) => [] as unknown[]),
}
jest.mock("@/lib/scheduler/scheduler-data-source", () => ({
  getSchedulerDataSource: () => source,
}))

const getQueuedStartTarget = jest.fn(
  (_id: string) => undefined as { taskId: string; runRevision: string } | undefined
)
jest.mock("@/lib/scheduler/task-scheduler", () => ({
  getTaskScheduler: () => ({ getQueuedStartTarget }),
}))

// The gate has its own suite in `lib/scheduler/write-authority.test.ts`; here
// it is a spy, so these tests can say what each write asked it, and stubbed
// to refuse where the refusal itself is the subject.
const assertTaskWriteAllowed = jest.fn(async (_request: unknown): Promise<void> => undefined)
// The policy loader reads AppSettings; stubbed so the suite can tell a fresh
// read apart from the store's snapshot.
const loadSchedulerPolicy = jest.fn(async () => ({ agentToolsEnabled: false }) as unknown)
jest.mock("@/lib/scheduler/write-authority", () => ({
  assertTaskWriteAllowed: (request: unknown) => assertTaskWriteAllowed(request),
  loadSchedulerPolicy: () => loadSchedulerPolicy(),
}))

import {
  createUserScheduledTask,
  createUserSchedulerAPI,
  deleteUserScheduledTask,
  getSchedulerPermissionPolicy,
  listUserScheduledTasks,
  runUserScheduledTaskNow,
} from "./scheduler-tasks"

const PLUGIN = "plugin-a"

afterEach(() => {
  Reflect.deleteProperty(globalThis, "__COGNIA_HEADLESS__")
})

beforeEach(() => {
  jest.clearAllMocks()
  state.tasks = []
  source.host = "local"
  pairedIdentity = "a"
  assertTaskWriteAllowed.mockResolvedValue(undefined)
})

describe("reads", () => {
  it("reads the permission policy fresh from settings, not the store snapshot", async () => {
    // The store's `permissionPolicy` is `DEFAULT_PERMISSION_POLICY` until it is
    // hydrated, which says agents may manage the schedule. A plugin gating its
    // agent tools on that snapshot let them through after the user said no.
    await expect(getSchedulerPermissionPolicy()).resolves.toEqual({ agentToolsEnabled: false })
    expect(loadSchedulerPolicy).toHaveBeenCalledTimes(1)
  })

  it("lists from the bound source without inheriting renderer filters", async () => {
    state.tasks = [{ id: "filtered" }]
    source.listTasks.mockResolvedValueOnce([{ id: "t1" }, { id: "t2" }])
    await expect(listUserScheduledTasks()).resolves.toEqual([{ id: "t1" }, { id: "t2" }])
    expect(source.listTasks).toHaveBeenCalledWith()
    expect(state.loadTasks).not.toHaveBeenCalled()
  })

  it.each([[], [{ id: "cached" }]].map((tasks) => ({ tasks })))(
    "propagates a read failure with $tasks in the UI",
    async ({ tasks }) => {
      state.tasks = tasks
      source.listTasks.mockRejectedValueOnce(new Error("offline"))
      await expect(listUserScheduledTasks()).rejects.toThrow("offline")
    }
  )

  it("getTask reads through the data source and answers null for an unknown id", async () => {
    const api = createUserSchedulerAPI(PLUGIN)
    await expect(api.getTask("t9")).resolves.toEqual({ id: "t9", ...task })
    await expect(api.getTask("missing")).resolves.toBeNull()
  })

  it("pages executions with the before cursor as an ISO string", async () => {
    const api = createUserSchedulerAPI(PLUGIN)
    await api.listExecutions("t1", { limit: 5, before: "2026-10-01T00:00:00.000Z" })
    expect(source.getTaskExecutions).toHaveBeenCalledWith("t1", 5, "2026-10-01T00:00:00.000Z")
    await api.listExecutions("t1", {
      limit: 5,
      before: "2026-10-01T00:00:00.000Z",
      beforeId: "r42",
    })
    expect(source.getTaskExecutions).toHaveBeenLastCalledWith(
      "t1",
      5,
      "2026-10-01T00:00:00.000Z",
      undefined,
      "r42"
    )
    await expect(api.listExecutions("t1", { beforeId: "r42" })).rejects.toThrow(/before/)
    await api.listExecutions("t1")
    expect(source.getTaskExecutions).toHaveBeenLastCalledWith("t1", 50, undefined)
    await expect(api.listExecutions("t1", { limit: 500 })).rejects.toThrow(/1 to 200/)
    await expect(api.listExecutions("t1", { before: "not a date" })).rejects.toThrow(/valid date/)
  })

  it("looks an execution up locally by id", async () => {
    getExecution.mockResolvedValueOnce({ id: "e1", taskId: "t1" })
    await expect(createUserSchedulerAPI(PLUGIN).getExecution("e1")).resolves.toEqual({
      id: "e1",
      taskId: "t1",
    })
  })

  it("looks up a paired execution independently of the recent window", async () => {
    source.host = "remote"
    source.getExecution.mockResolvedValueOnce({ id: "old", taskId: "t1" })
    const api = createUserSchedulerAPI(PLUGIN)
    await expect(api.getExecution("old")).resolves.toEqual({ id: "old", taskId: "t1" })
    await expect(api.getExecution("missing")).resolves.toBeNull()
    expect(source.getRecentExecutions).not.toHaveBeenCalled()
  })

  it("projects upcoming runs of one task, and merges every active task in time order", async () => {
    const now = Date.now()
    source.getTask.mockResolvedValueOnce({
      id: "t1",
      name: "Hourly",
      type: "chat",
      status: "active",
      trigger: { type: "interval", intervalMs: 3_600_000 },
      nextRunAt: new Date(now + 60_000),
    })
    const api = createUserSchedulerAPI(PLUGIN)
    const one = await api.getUpcoming("t1", 3)
    expect(one).toHaveLength(3)
    expect(one[0]).toMatchObject({ taskId: "t1", taskName: "Hourly", taskType: "chat" })
    expect(one[1].at.getTime() - one[0].at.getTime()).toBe(3_600_000)

    source.listTasks.mockResolvedValueOnce([
      {
        id: "a",
        name: "A",
        type: "chat",
        status: "active",
        createdAt: new Date(now),
        trigger: { type: "interval", intervalMs: 120_000 },
      },
      {
        id: "b",
        name: "B",
        type: "agent",
        status: "active",
        createdAt: new Date(now),
        trigger: { type: "interval", intervalMs: 90_000 },
      },
      { id: "e", name: "E", type: "chat", status: "active", trigger: { type: "event" } },
    ])
    const merged = await api.getUpcoming(undefined, 3)
    expect(source.listTasks).toHaveBeenCalledWith({ statuses: ["active"] })
    expect(merged.map((run) => run.taskId)).toEqual(["b", "a", "b"])
  })

  it("bounds the plugin preview by remaining runs and the exclusive deadline", async () => {
    const now = Date.now()
    const api = createUserSchedulerAPI(PLUGIN)
    const task = {
      id: "t1",
      name: "Budget",
      type: "chat",
      status: "active",
      trigger: { type: "interval", intervalMs: 60_000 },
      nextRunAt: new Date(now + 60_000),
      endAt: new Date(now + 85_000),
      runCount: 0,
      config: { maxRuns: 1 },
    }
    source.getTask.mockResolvedValueOnce(task)
    expect(await api.getUpcoming("t1", 4)).toHaveLength(1)
    source.getTask.mockResolvedValueOnce({ ...task, runCount: 1 })
    expect(await api.getUpcoming("t1", 4)).toHaveLength(0)
    source.getTask.mockResolvedValueOnce({ ...task, config: {} })
    expect(await api.getUpcoming("t1", 4)).toHaveLength(1)
  })
  it("T066 keeps the remaining run on its moved time", async () => {
    const now = Date.now()
    const nextRunAt = new Date(now + 180_000)
    source.getTask.mockResolvedValueOnce({
      id: "t1",
      name: "Moved",
      type: "chat",
      status: "active",
      trigger: {
        type: "interval",
        intervalMs: 60_000,
        nextRunOverride: { runAt: nextRunAt, replacesSlot: new Date(now + 60_000) },
      },
      nextRunAt,
      config: { maxRuns: 3 },
      runCount: 2,
    })
    const api = createUserSchedulerAPI(PLUGIN)
    await expect(api.getUpcoming("t1", 4)).resolves.toEqual([
      { taskId: "t1", taskName: "Moved", taskType: "chat", at: nextRunAt },
    ])
  })

  it("has no upcoming runs for a paused task, and validates count", async () => {
    source.getTask.mockResolvedValueOnce({
      id: "t1",
      name: "Paused",
      type: "chat",
      status: "paused",
      trigger: { type: "interval", intervalMs: 60_000 },
    })
    const api = createUserSchedulerAPI(PLUGIN)
    await expect(api.getUpcoming("t1")).resolves.toEqual([])
    await expect(api.getUpcoming("t1", 0)).rejects.toThrow(/1 to 100/)
  })
})

describe("createTask attribution", () => {
  const input = { name: "n", type: "chat", trigger: { type: "interval", intervalMs: 60_000 } }

  it("T006 captures the account before loading the scheduler", async () => {
    const write = createUserScheduledTask(PLUGIN, input as never)
    switchAwayAndBack()
    await expect(write).rejects.toThrow(/host changed/i)
    expect(assertTaskWriteAllowed).not.toHaveBeenCalled()
    expect(state.createTask).not.toHaveBeenCalled()
  })

  it("T006 captures the managed host before the initial import resolves", async () => {
    source.host = "remote"
    const write = createUserScheduledTask(PLUGIN, input as never)
    pairedIdentity = "b"
    await expect(write).rejects.toThrow(/host changed/i)
    expect(state.createTask).not.toHaveBeenCalled()
  })

  it("skips creation if cancelled during authorization", async () => {
    const controller = new AbortController()
    assertTaskWriteAllowed.mockImplementationOnce(async () => controller.abort())
    await expect(
      createUserSchedulerAPI(PLUGIN).createTask(input as never, { signal: controller.signal })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(state.createTask).not.toHaveBeenCalled()
  })

  it("refuses a create the user's policy does not permit", async () => {
    // This module used to tell authors in a comment that they "MUST consult"
    // the policy first, and do nothing to make that true.
    assertTaskWriteAllowed.mockRejectedValue(new Error("Agents are not allowed"))
    await expect(createUserScheduledTask(PLUGIN, input as never)).rejects.toThrow(
      "Agents are not allowed"
    )
    expect(state.createTask).not.toHaveBeenCalled()
  })

  it("attributes an unattributed write to the calling plugin", async () => {
    await createUserScheduledTask(PLUGIN, input as never)
    expect(assertTaskWriteAllowed).toHaveBeenCalledWith(
      expect.objectContaining({ taskType: "chat", source: "plugin", pluginId: PLUGIN })
    )
    expect(state.createTask).toHaveBeenCalledWith(
      expect.objectContaining({ createdBy: { kind: "plugin", pluginId: PLUGIN } }),
      expect.any(Function)
    )
  })

  it("keeps an agent attribution, and stamps it with the caller's plugin id", async () => {
    await createUserScheduledTask(PLUGIN, {
      ...input,
      createdBy: { kind: "agent", sessionId: "s1", pluginId: "someone-else" },
    } as never)
    expect(assertTaskWriteAllowed).toHaveBeenCalledWith(
      expect.objectContaining({ source: "agent", sessionId: "s1", pluginId: PLUGIN })
    )
    expect(state.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        createdBy: { kind: "agent", pluginId: PLUGIN, sessionId: "s1" },
      }),
      expect.any(Function)
    )
  })

  it.each(["user", "system", "admin"])("refuses to write as %s", async (kind) => {
    // The gate exempts the user entirely, so this attribution would walk a
    // plugin past every setting the user has.
    await expect(
      createUserScheduledTask(PLUGIN, { ...input, createdBy: { kind } } as never)
    ).rejects.toThrow(/not as/)
    expect(assertTaskWriteAllowed).not.toHaveBeenCalled()
    expect(state.createTask).not.toHaveBeenCalled()
  })

  it("revives wire dates, so a Python plugin's ISO strings are stored as dates", async () => {
    await createUserScheduledTask(PLUGIN, {
      name: "n",
      type: "chat",
      trigger: { type: "once", runAt: "2030-01-01T00:00:00.000Z" },
      endAt: "2030-02-01T00:00:00.000Z",
    } as never)
    const passed = state.createTask.mock.calls[0][0] as {
      trigger: { runAt: Date }
      endAt: Date
    }
    expect(passed.trigger.runAt).toBeInstanceOf(Date)
    expect(passed.endAt).toBeInstanceOf(Date)
  })
})

describe("writes to existing tasks", () => {
  const api = () => createUserSchedulerAPI(PLUGIN)

  const writes: Array<
    [string, (a: ReturnType<typeof api>, options?: unknown) => Promise<unknown>]
  > = [
    ["updateTask", (a, options) => a.updateTask("t1", { name: "x" }, options as never)],
    ["deleteTask", (a, options) => a.deleteTask("t1", options as never)],
    ["pauseTask", (a, options) => a.pauseTask("t1", options as never)],
    ["resumeTask", (a, options) => a.resumeTask("t1", options as never)],
    ["runTaskNow", (a, options) => a.runTaskNow("t1", options as never)],
  ]

  it.each(writes)(
    "%s checks the current paired host and rejects a change during policy evaluation",
    async (name, call) => {
      source.host = "remote"
      assertTaskWriteAllowed.mockImplementationOnce(async () => {
        pairedIdentity = "b"
      })
      await expect(call(api())).rejects.toThrow(/host changed/i)
      expect(assertTaskWriteAllowed).toHaveBeenCalledWith(
        expect.objectContaining({ host: { platform: "headless", capabilities: ["sidecar"] } })
      )
      expect(state[name as keyof typeof state]).not.toHaveBeenCalled()
    }
  )

  it.each(writes)("T033 %s stops on a local account round trip", async (name, call) => {
    assertTaskWriteAllowed.mockImplementationOnce(async () => {
      switchAwayAndBack()
    })
    await expect(call(api())).rejects.toThrow(/host changed/i)
    expect(state[name as keyof typeof state]).not.toHaveBeenCalled()
  })

  it("T033 refuses a stale token even after returning to the same account", async () => {
    const schedule = api()
    const target = await schedule.bindTarget!()
    switchAwayAndBack()
    await expect(schedule.deleteTask("t1", { target })).rejects.toThrow(/host changed/i)
    expect(source.getTask).not.toHaveBeenCalled()
    expect(state.deleteTask).not.toHaveBeenCalled()
  })

  it("T005 discards an unbound history request that crosses accounts", async () => {
    source.getTaskExecutions.mockImplementationOnce(async () => {
      switchAwayAndBack()
      return [{ id: "foreign" }]
    })
    await expect(api().listExecutions("t1")).rejects.toThrow(/host changed/i)
  })

  it.each(writes)("%s honors cancellation while awaiting policy", async (name, call) => {
    const controller = new AbortController()
    assertTaskWriteAllowed.mockImplementationOnce(async () => controller.abort())
    await expect(call(api(), { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    })
    expect(state[name as keyof typeof state]).not.toHaveBeenCalled()
  })

  it.each(writes)("%s passes the mutate gate with the task's real type", async (_name, call) => {
    await call(api())
    expect(assertTaskWriteAllowed).toHaveBeenCalledWith({
      taskType: "chat",
      source: "plugin",
      operation: "mutate",
      pluginId: PLUGIN,
    })
  })

  it.each(writes)("%s is gated as the agent when an agent is the actor", async (_name, call) => {
    await call(api(), { actor: { kind: "agent", sessionId: "s1" } })
    expect(assertTaskWriteAllowed).toHaveBeenCalledWith({
      taskType: "chat",
      source: "agent",
      operation: "mutate",
      pluginId: PLUGIN,
      sessionId: "s1",
    })
  })

  it.each(writes)("%s throws when the policy refuses, and writes nothing", async (_n, call) => {
    assertTaskWriteAllowed.mockRejectedValue(new Error("Agents are not allowed"))
    await expect(call(api())).rejects.toThrow("Agents are not allowed")
    for (const method of [
      state.updateTask,
      state.deleteTask,
      state.pauseTask,
      state.resumeTask,
      state.runTaskNow,
    ]) {
      expect(method).not.toHaveBeenCalled()
    }
  })

  it.each(writes)("%s refuses a user actor before touching anything", async (_name, call) => {
    await expect(call(api(), { actor: { kind: "user" } })).rejects.toThrow(/not as "user"/)
    expect(source.getTask).not.toHaveBeenCalled()
    expect(assertTaskWriteAllowed).not.toHaveBeenCalled()
  })

  it("answers not-found without asking the gate", async () => {
    const a = api()
    await expect(a.updateTask("missing", { name: "x" })).resolves.toBeNull()
    await expect(a.deleteTask("missing")).resolves.toBe(false)
    await expect(a.pauseTask("missing")).resolves.toBe(false)
    await expect(a.resumeTask("missing")).resolves.toBe(false)
    await expect(a.runTaskNow("missing")).resolves.toBeNull()
    expect(assertTaskWriteAllowed).not.toHaveBeenCalled()
  })

  it("passes writes through to the store", async () => {
    const a = api()
    await a.updateTask("t1", { name: "renamed", endAt: "2030-01-01T00:00:00.000Z" } as never)
    expect(state.updateTask).toHaveBeenCalledWith(
      "t1",
      { name: "renamed", endAt: new Date("2030-01-01T00:00:00.000Z") },
      { ...action, source: "plugin" }
    )
    await a.updateTask("t1", { endAt: null })
    expect(state.updateTask).toHaveBeenLastCalledWith(
      "t1",
      { endAt: null },
      { ...action, source: "plugin" }
    )
    await expect(deleteUserScheduledTask(PLUGIN, "t1")).resolves.toBe(true)
    expect(state.deleteTask).toHaveBeenCalledWith("t1", expect.any(Function), action, "unattended")
    await a.pauseTask("t1")
    expect(state.pauseTask).toHaveBeenCalledWith("t1", action)
    await a.resumeTask("t1")
    expect(state.resumeTask).toHaveBeenCalledWith("t1", action)
  })

  it("defaults the trigger source to run-now, and lets a caller override it", async () => {
    await runUserScheduledTaskNow(PLUGIN, "t1")
    expect(state.runTaskNow).toHaveBeenCalledWith(
      "t1",
      { triggerSource: "run-now", target: occurrence },
      expect.any(Function)
    )
    await runUserScheduledTaskNow(PLUGIN, "t1", { triggerSource: "remote" })
    expect(state.runTaskNow).toHaveBeenLastCalledWith(
      "t1",
      { triggerSource: "remote", target: occurrence },
      expect.any(Function)
    )
  })
})

it("T033 T108 passes the authorized target and actor on a headless host", async () => {
  Reflect.set(globalThis, "__COGNIA_HEADLESS__", true)
  const api = createUserSchedulerAPI(PLUGIN)
  await api.updateTask("t1", { name: "updated" }, { actor: { kind: "agent" } })
  await api.deleteTask("t1")
  await api.pauseTask("t1")
  await api.resumeTask("t1")
  await api.runTaskNow("t1")
  getExecution.mockResolvedValueOnce({ taskId: "t1", status: "running", runRevision: "owned" })
  await api.cancelExecution("e1")
  expect(source.updateTask).toHaveBeenCalledWith("t1", { name: "updated" }, undefined, {
    ...action,
    source: "agent",
  })
  expect(source.deleteTask).toHaveBeenCalledWith(
    "t1",
    undefined,
    expect.any(Function),
    action,
    "unattended"
  )
  expect(source.pauseTask).toHaveBeenCalledWith("t1", undefined, action)
  expect(source.resumeTask).toHaveBeenCalledWith("t1", undefined, action)
  expect(source.runTaskNow).toHaveBeenCalledWith(
    "t1",
    { triggerSource: "run-now", target: occurrence },
    expect.any(Function)
  )
  expect(source.cancelExecution).toHaveBeenCalledWith("e1", "t1", "owned")
  expect(state.deleteTask).not.toHaveBeenCalled()
})

describe("cancelExecution", () => {
  it("T108 binds cancellation to the execution read before the policy check", async () => {
    getExecution.mockResolvedValueOnce({ taskId: "t1", status: "running", runRevision: "held" })
    await createUserSchedulerAPI(PLUGIN).cancelExecution("e1")
    expect(state.cancelExecution).toHaveBeenCalledWith("e1", "t1", undefined, "held")
  })

  it("T108 rejects a switch during the execution read before checking another account", async () => {
    getExecution.mockImplementationOnce(async () => {
      switchAwayAndBack()
      return { taskId: "t1", status: "running" }
    })
    await expect(createUserSchedulerAPI(PLUGIN).cancelExecution("e1")).rejects.toThrow(
      /host changed/i
    )
    expect(source.getTask).not.toHaveBeenCalled()
    expect(state.cancelExecution).not.toHaveBeenCalled()
  })

  it("gates the cancel on the run's task and returns the store's outcome", async () => {
    getExecution.mockResolvedValueOnce({ id: "e1", taskId: "t1", status: "running" })
    await expect(
      createUserSchedulerAPI(PLUGIN).cancelExecution("e1", {
        actor: { kind: "agent", sessionId: "s1" },
      })
    ).resolves.toEqual({ cancelled: true })
    expect(assertTaskWriteAllowed).toHaveBeenCalledWith(
      expect.objectContaining({ taskType: "chat", source: "agent", operation: "mutate" })
    )
    expect(state.cancelExecution).toHaveBeenCalledWith("e1", "t1", undefined, null)
  })

  it("reaches a buffered start through the scheduler's queue", async () => {
    getQueuedStartTarget.mockReturnValueOnce({ taskId: "t1", runRevision: "claim" })
    await expect(createUserSchedulerAPI(PLUGIN).cancelExecution("queued")).resolves.toEqual({
      cancelled: true,
    })
    expect(state.cancelExecution).toHaveBeenCalledWith("queued", "t1", undefined, "claim")
  })

  it("says not-found and already-settled without asking the gate", async () => {
    const api = createUserSchedulerAPI(PLUGIN)
    await expect(api.cancelExecution("nope")).resolves.toEqual({
      cancelled: false,
      reason: "not-found",
    })
    getExecution.mockResolvedValueOnce({ id: "e1", taskId: "t1", status: "completed" })
    await expect(api.cancelExecution("e1")).resolves.toEqual({
      cancelled: false,
      reason: "already-settled",
      status: "completed",
    })
    expect(assertTaskWriteAllowed).not.toHaveBeenCalled()
    expect(state.cancelExecution).not.toHaveBeenCalled()
  })

  it("throws a policy refusal instead of cancelling", async () => {
    getExecution.mockResolvedValueOnce({ id: "e1", taskId: "t1", status: "running" })
    assertTaskWriteAllowed.mockRejectedValue(new Error("Agents are not allowed"))
    await expect(
      createUserSchedulerAPI(PLUGIN).cancelExecution("e1", { actor: { kind: "agent" } })
    ).rejects.toThrow("Agents are not allowed")
    expect(state.cancelExecution).not.toHaveBeenCalled()
  })
})

describe("a tool call bound to one scheduler", () => {
  it("refuses to use a task from one Host for a second Host's write", async () => {
    source.host = "remote"
    const scheduler = createUserSchedulerAPI(PLUGIN)
    const target = await scheduler.bindTarget!()
    expect(typeof target).toBe("string")
    expect(JSON.parse(JSON.stringify(target))).toEqual(target)
    const task = await scheduler.getTask("t1", target)
    pairedIdentity = "b"
    await expect(scheduler.deleteTask(task!.id, { target })).rejects.toThrow(/host changed/i)
    await expect(scheduler.runTaskNow(task!.id, { target })).rejects.toThrow(/host changed/i)
    expect(state.deleteTask).not.toHaveBeenCalled()
    expect(state.runTaskNow).not.toHaveBeenCalled()
  })

  it("does not read a different Host for a failed creation receipt", async () => {
    source.host = "remote"
    const scheduler = createUserSchedulerAPI(PLUGIN)
    const target = await scheduler.bindTarget!()
    expect(typeof target).toBe("string")
    expect(JSON.parse(JSON.stringify(target))).toEqual(target)
    pairedIdentity = "b"
    await expect(scheduler.getPolicy(target)).rejects.toThrow(/host changed/i)
    await expect(scheduler.listTasks(target)).rejects.toThrow(/host changed/i)
    await expect(scheduler.getTask("t1", target)).rejects.toThrow(/host changed/i)
    expect(source.getTask).not.toHaveBeenCalled()
  })
})

describe("facade", () => {
  it("mounts every operation", () => {
    expect(Object.keys(createUserSchedulerAPI(PLUGIN)).sort()).toEqual(
      [
        "bindTarget",
        "cancelExecution",
        "createTask",
        "deleteTask",
        "getExecution",
        "getPolicy",
        "getTask",
        "getUpcoming",
        "listExecutions",
        "listTasks",
        "pauseTask",
        "resumeTask",
        "runTaskNow",
        "updateTask",
      ].sort()
    )
  })
})

it("S2 refuses task-start callbacks for a marked plugin producer", async () => {
  const { withPluginExecutionContext } = await import("@/lib/plugin/core/invocation-identity")
  await withPluginExecutionContext(PLUGIN, { personalEgressBlocked: true }, async () => {
    await expect(createUserSchedulerAPI(PLUGIN).runTaskNow("t1")).rejects.toMatchObject({
      code: "personal-egress-denied",
    })
    expect(state.runTaskNow).not.toHaveBeenCalled()
  })
})
