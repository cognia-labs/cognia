/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getLoop, listLoopEvents, listLoopsBySession } from "@/lib/db/loops"
import { prewarmAlarmId } from "@/lib/scheduler/prewarm"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import {
  getTaskScheduler,
  initTaskScheduler,
  stopTaskScheduler,
  registerTaskExecutor,
  unregisterTaskExecutor,
} from "@/lib/scheduler/task-scheduler"
import { __resetLoopRuntimeForTesting, getLoopRuntime } from "./runtime"
import { LOOP_EXPIRY_MS } from "./interval"
import type { UpdateScheduledTaskInput } from "@/types/scheduler"

const restoreDb = setupDbTestFixture()
jest.mock("@/lib/scheduler/notification-integration", () => ({
  ...jest.requireActual("@/lib/scheduler/notification-integration"),
  notifyTaskEvent: jest.fn(),
  deliverTaskNotification: jest.fn(async () => undefined),
}))
const globals = globalThis as typeof globalThis & { __COGNIA_HEADLESS__?: boolean }
const armed = new Set<string>()
const arm = jest.fn((id: string) => {
  armed.add(id)
})
const input = {
  sessionId: "session",
  rawPrompt: "digest",
  mode: "interval" as const,
  intervalMs: 60000,
}

async function startScheduler() {
  await initTaskScheduler({
    supportsLeaderElection: false,
    async start() {},
    stop() {},
    onDue() {},
    arm,
    disarm(id) {
      armed.delete(id)
    },
  })
}

beforeEach(async () => {
  await restoreDb()
  __resetLoopRuntimeForTesting()
  armed.clear()
  globals.__COGNIA_HEADLESS__ = true
  await startScheduler()
})
afterEach(() => {
  unregisterTaskExecutor("chat")
  stopTaskScheduler()
  delete globals.__COGNIA_HEADLESS__
})

it("T115 returning a loop task keeps its session workspace even when an edit clears it", async () => {
  const { getDb } = await import("@/lib/db/schema")
  const { createSession } = await import("@/lib/db/sessions")
  const { buildDefaultProject } = await import("@/lib/db/project-defaults")
  const projectId = "interval-workspace"
  await getDb().projects.put({ ...buildDefaultProject(), id: projectId, name: "Loop workspace" })
  const session = await createSession({ title: "Bound session", projectId })
  const loop = await getLoopRuntime().createLoop({ ...input, sessionId: session.id })
  expect(loop.projectId).toBe(projectId)
  const scheduler = getTaskScheduler()
  const id = loop.scheduledTaskId!
  const initial = await scheduler.getTask(id)
  const saved = await scheduler.updateTask(id, { projectId: null })
  const read = await scheduler.getTask(id)
  expect(read?.projectId).toBe(projectId)
  expect(saved?.projectId).toBe(projectId)
  expect(saved?.definitionRevision).toBe(initial?.definitionRevision)
  expect(saved?.monitorRevision).toBe(initial?.monitorRevision)
})

it("serializes same-session replacements, leaving a single active loop, task and clock", async () => {
  const runtime = getLoopRuntime()
  await Promise.all([runtime.createLoop(input), runtime.createLoop({ ...input, rawPrompt: "new" })])
  const active = (await listLoopsBySession(input.sessionId)).filter(
    (loop) => loop.status === "active"
  )
  expect(active).toHaveLength(1)
  const tasks = await schedulerDb.getAllTasks()
  expect(tasks).toHaveLength(1)
  expect(tasks[0]).toMatchObject({
    id: active[0].scheduledTaskId,
    status: "active",
    projectId: active[0].projectId,
  })
  expect(armed).toEqual(new Set([tasks[0].id, prewarmAlarmId(tasks[0].id)]))
})

it("rolls back the entire registration if task insertion conflicts", async () => {
  const row = await getLoopRuntime().createLoop(input)
  const task = (await schedulerDb.getTask(row.scheduledTaskId!))!
  await expect(
    schedulerDb.createTask(
      { ...task, payload: { ...task.payload, sessionId: "second" } },
      { ...row, id: "loser", sessionId: "second" }
    )
  ).rejects.toThrow(/constraint|key already exists/i)
  expect(await getLoop("loser")).toBeUndefined()
  expect(await listLoopEvents("loser")).toEqual([])
  expect(await schedulerDb.getAllTasks()).toHaveLength(1)
})

it("changes the iteration limit on the actual task and the loop together", async () => {
  const runtime = getLoopRuntime()
  const loop = await runtime.createLoop(input)
  await runtime.updateConfig(loop.id, { maxIterations: 4 })
  expect((await schedulerDb.getTask(loop.scheduledTaskId!))?.config.maxRuns).toBe(4)
  expect((await getLoop(loop.id))?.config.maxIterations).toBe(4)
})

it("keeps a later scheduler limit while applying the remaining loop config fields", async () => {
  const runtime = getLoopRuntime()
  const scheduler = getTaskScheduler()
  const loop = await runtime.createLoop(input)
  const original = scheduler.updateTask.bind(scheduler)
  const edit = jest.spyOn(scheduler, "updateTask").mockImplementationOnce(async (id, patch) => {
    const saved = await original(id, patch)
    await original(id, { config: { maxRuns: 4 } })
    return saved
  })
  try {
    const saved = await runtime.updateConfig(loop.id, { maxIterations: 8, maxTokens: 2000 })
    expect((await scheduler.getTask(loop.scheduledTaskId!))?.config.maxRuns).toBe(4)
    expect(saved?.config).toMatchObject({ maxIterations: 4, maxTokens: 2000 })
    expect(
      (await listLoopEvents(loop.id)).find((ev) => ev.kind === "config_updated")?.payload
    ).toMatchObject({ after: { maxIterations: 4, maxTokens: 2000 } })
  } finally {
    edit.mockRestore()
  }
})

it("rejects reactivation of a completed interval task after a replacement is armed", async () => {
  const scheduler = getTaskScheduler()
  const runtime = getLoopRuntime()
  const first = await runtime.createLoop({ ...input, config: { maxIterations: 1 } })
  registerTaskExecutor("chat", async () => ({ success: true }))
  const id = first.scheduledTaskId!
  const run = await scheduler.runTaskNow(id)
  unregisterTaskExecutor("chat")
  const replacement = await runtime.createLoop(input)
  await expect(
    scheduler.updateTask(id, {
      status: "active",
      config: { maxRuns: 4 },
      trigger: { type: "interval", intervalMs: 120000 },
    })
  ).rejects.toThrow(/terminal loop/i)
  expect(await scheduler.getTask(id)).toMatchObject({ status: "expired", config: { maxRuns: 1 } })
  expect(await schedulerDb.getExecution(run!.id)).toMatchObject({ status: "completed" })
  expect(await getLoop(first.id)).toMatchObject({ status: "iteration_limited", iterations: 1 })
  expect(armed).toEqual(
    new Set([replacement.scheduledTaskId, prewarmAlarmId(replacement.scheduledTaskId!)])
  )
})

it.each(["expiry", "maximum", "both", "extended", "invalid max", "impossible interval"])(
  "rolls back a backing task edit that removes loop limits (%s)",
  async (change) => {
    const scheduler = getTaskScheduler()
    const loop = await getLoopRuntime().createLoop(input)
    const id = loop.scheduledTaskId!
    const before = await scheduler.getTask(id)
    const edit: UpdateScheduledTaskInput = {
      ...((change === "expiry" || change === "both") && { endAt: null }),
      ...((change === "maximum" || change === "both") && {
        clearFields: ["config.maxRuns" as const],
      }),
      ...(change === "extended" && { endAt: new Date(loop.createdAt + LOOP_EXPIRY_MS + 1) }),
      ...(change === "invalid max" && { config: { maxRuns: 0 } }),
      ...(change === "impossible interval" && {
        trigger: { type: "interval" as const, intervalMs: LOOP_EXPIRY_MS },
      }),
    }
    await expect(scheduler.updateTask(id, edit)).rejects.toThrow(/interval loop/i)
    expect(await scheduler.getTask(id)).toEqual(before)
    expect(await getLoop(loop.id)).toEqual(loop)
    expect(armed).toEqual(new Set([id, prewarmAlarmId(id)]))
  }
)

it("projects a shortened expiry even when it is the only edit", async () => {
  const loop = await getLoopRuntime().createLoop(input)
  const endAt = new Date(loop.createdAt + 3600000)
  await getTaskScheduler().updateTask(loop.scheduledTaskId!, { endAt })
  expect(await getLoop(loop.id)).toMatchObject({ expiresAt: endAt.getTime() })
})

it("refuses edits that move the first usable interval beyond the deadline", async () => {
  const loop = await getLoopRuntime().createLoop(input)
  const scheduler = getTaskScheduler()
  const id = loop.scheduledTaskId!
  const before = await scheduler.getTask(id)
  await expect(scheduler.updateTask(id, { endAt: before!.nextRunAt })).rejects.toThrow(
    /interval loop/i
  )
  const deadline = new Date(loop.createdAt + 3600000)
  await scheduler.updateTask(id, { endAt: deadline })
  const valid = await scheduler.getTask(id)
  await expect(
    scheduler.updateTask(id, { trigger: { type: "interval", intervalMs: 7200000 } })
  ).rejects.toThrow(/interval loop/i)
  expect(await scheduler.getTask(id)).toEqual(valid)
  expect(await getLoop(loop.id)).toMatchObject({
    expiresAt: deadline.getTime(),
    intervalMs: input.intervalMs,
  })
  expect(armed.has(id)).toBe(true)
})

it.each(["active", "paused"])(
  "preserves the %s loop and its execution when a replacement loses its first slot",
  async (status) => {
    const runtime = getLoopRuntime()
    const scheduler = getTaskScheduler()
    const loop = await runtime.createLoop(input)
    const id = loop.scheduledTaskId!
    registerTaskExecutor("chat", async () => ({ success: true }))
    const history = await scheduler.runTaskNow(id)
    if (status === "paused") await runtime.pauseLoop(loop.id)
    const original = scheduler.createTask.bind(scheduler)
    const create = jest
      .spyOn(scheduler, "createTask")
      .mockImplementationOnce(async (task, options) =>
        original({ ...task, endAt: new Date(Date.now() + 1000) }, options)
      )
    try {
      await expect(runtime.createLoop({ ...input, rawPrompt: "replacement" })).rejects.toThrow(
        /no runnable slot/i
      )
      expect(await getLoop(loop.id)).toMatchObject({ status, scheduledTaskId: id })
      expect(await scheduler.getTask(id)).toMatchObject({ status })
      expect(await schedulerDb.getExecution(history!.id)).toMatchObject({ status: "completed" })
      expect(armed.has(id)).toBe(status === "active")
    } finally {
      create.mockRestore()
    }
  }
)

it("rejects an invalid replacement before stopping the existing loop", async () => {
  const runtime = getLoopRuntime()
  const loop = await runtime.createLoop(input)
  await expect(runtime.createLoop({ ...input, config: { maxIterations: 0 } })).rejects.toThrow(
    /iteration/i
  )
  expect(await getLoop(loop.id)).toMatchObject({
    status: "active",
    scheduledTaskId: loop.scheduledTaskId,
  })
  expect(armed.has(loop.scheduledTaskId!)).toBe(true)
})

it("restores the old task and history across restart when the replacement alarm fails", async () => {
  const runtime = getLoopRuntime()
  const scheduler = getTaskScheduler()
  const original = await runtime.createLoop(input)
  const id = original.scheduledTaskId!
  registerTaskExecutor("chat", async () => ({ success: true }))
  const history = await scheduler.runTaskNow(id)
  arm.mockImplementationOnce(() => {
    throw new Error("clock unavailable")
  })
  await expect(runtime.createLoop({ ...input, rawPrompt: "new" })).rejects.toThrow(
    /clock unavailable/i
  )
  expect(armed.has(id)).toBe(true)
  await stopTaskScheduler()
  armed.clear()
  await startScheduler()
  expect((await getTaskScheduler().getAllTasks()).map((task) => [task.id, task.status])).toEqual([
    [id, "active"],
  ])
  expect(await schedulerDb.getExecution(history!.id)).toMatchObject({
    taskId: id,
    status: "completed",
  })
  expect((await runtime.getActiveLoopForSession(input.sessionId))?.id).toBe(original.id)
  expect(armed.has(id)).toBe(true)
})

it.each(["success", "failure"])(
  "preserves a newer user edit during replacement %s",
  async (outcome) => {
    const runtime = getLoopRuntime()
    const scheduler = getTaskScheduler()
    const original = await runtime.createLoop(input)
    const id = original.scheduledTaskId!
    registerTaskExecutor("chat", async () => ({ success: true }))
    const history = await scheduler.runTaskNow(id)
    const create = scheduler.createTask.bind(scheduler)
    const edit = jest
      .spyOn(scheduler, "createTask")
      .mockImplementationOnce(async (task, options) => {
        await scheduler.updateTask(id, { config: { maxRuns: 12 }, status: "paused" })
        if (outcome === "failure") throw new Error("interrupted")
        return create(task, options)
      })
    try {
      const next = runtime.createLoop({ ...input, rawPrompt: "replacement" })
      if (outcome === "failure") await expect(next).rejects.toThrow(/interrupted/)
      else await expect(next).resolves.toMatchObject({ status: "active" })
      expect(await scheduler.getTask(id)).toMatchObject({
        status: "paused",
        config: { maxRuns: 12 },
      })
      expect(await schedulerDb.getExecution(history!.id)).toMatchObject({ taskId: id })
      expect(armed.has(id)).toBe(false)
    } finally {
      edit.mockRestore()
    }
  }
)

it("settles the last iteration into the owning loop and stops exposing it as active", async () => {
  const loop = await getLoopRuntime().createLoop({ ...input, config: { maxIterations: 1 } })
  registerTaskExecutor("chat", async () => ({ success: true }))
  const result = await getTaskScheduler().runTaskNow(loop.scheduledTaskId!)
  expect(result?.status).toBe("completed")
  expect((await schedulerDb.getTask(loop.scheduledTaskId!))?.status).toBe("expired")
  expect(await getLoop(loop.id)).toMatchObject({
    status: "iteration_limited",
    iterations: 1,
    endedAt: expect.any(Number),
  })
  expect(await getLoopRuntime().getActiveLoopForSession(input.sessionId)).toBeUndefined()
})

it("mirrors direct scheduler pause and deletion and refuses a phantom resume", async () => {
  const runtime = getLoopRuntime()
  const loop = await runtime.createLoop(input)
  await getTaskScheduler().pauseTask(loop.scheduledTaskId!)
  expect((await getLoop(loop.id))?.status).toBe("paused")
  await getTaskScheduler().deleteTask(loop.scheduledTaskId!)
  expect((await runtime.resumeLoop(loop.id))?.status).toBe("stopped")
  expect(await runtime.getOpenLoopForSession(input.sessionId)).toBeUndefined()
})

it("retires interval links during a replace import", async () => {
  const loop = await getLoopRuntime().createLoop(input)
  await schedulerDb.commitTaskImport({ tasks: [], needsAlarm: new Set() }, "replace")
  expect((await getLoop(loop.id))?.status).toBe("stopped")
})
