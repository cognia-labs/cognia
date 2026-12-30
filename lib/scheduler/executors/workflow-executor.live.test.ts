/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import Dexie from "dexie"
import type { ScheduledTask, SchedulerTimingDriver } from "@/types/scheduler"
import type { WorkflowNodeKind } from "@cognia/plugin-contract/types/workflow/visual"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createWorkflow } from "@/lib/db/workflows"
import { registerNodeExecutor } from "@/lib/workflow/nodes/registry"
import { publishWorkflow } from "@/lib/workflow/publish/publish-workflow"
import {
  executeDeployedWorkflow,
  resumeAdmittedRun,
} from "@/lib/workflow/runtime/execution-authority"
import { notifyTaskEvent } from "../notification-integration"
import { schedulerDb } from "../scheduler-db"
import { followedRunHost } from "../followed-run"
import {
  createTaskScheduler,
  registerTaskExecutor,
  unregisterTaskExecutor,
} from "../task-scheduler"
import { executeWorkflowTask } from "./workflow-executor"
import { loadTaskExecutorOwner } from "../executor-owners"

jest.mock("../executor-owners", () => ({
  ...jest.requireActual("../executor-owners"),
  loadTaskExecutorOwner: jest.fn(),
}))

jest.mock("../notification-integration", () => ({
  ...jest.requireActual("../notification-integration"),
  notifyTaskEvent: jest.fn(async () => {}),
}))
jest.setTimeout(30_000)

const dbFixture = createDbTestFixture()
const STEP = "flow.set" as WorkflowNodeKind
type Step = (runId: string) => Promise<unknown>
let step: Step
let scheduler: ReturnType<typeof createTaskScheduler>

const timing = (): SchedulerTimingDriver => ({
  supportsLeaderElection: false,
  async start() {},
  stop() {},
  onDue() {},
  arm() {},
  disarm() {},
})

beforeAll(async () => {
  await dbFixture.initialize()
  registerTaskExecutor("workflow", executeWorkflowTask)
  registerNodeExecutor({
    kind: STEP,
    typeVersion: 1,
    execute: async (ctx) => ({ output: await step(ctx.runId) }),
  })
})
beforeEach(async () => {
  await dbFixture.restore()
  jest.mocked(notifyTaskEvent).mockClear()
  scheduler = createTaskScheduler(timing())
  await scheduler.initialize()
})
afterEach(() => scheduler.stop())
afterAll(async () => {
  unregisterTaskExecutor("workflow")
  await dbFixture.dispose()
})

async function until(check: () => boolean | Promise<boolean>, what: string) {
  const deadline = Date.now() + 10_000
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error(`Did not happen: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** A workflow that runs one at a time and queues the rest, and a task that runs it. */
async function queueingTask(config: Partial<ScheduledTask["config"]> = {}) {
  const workflow = await createWorkflow({
    name: "one at a time",
    nodes: [
      { id: "start", type: "trigger.manual" as const },
      { id: "work", type: STEP },
    ].map((node, index) => ({
      ...node,
      typeVersion: 1,
      position: { x: 0, y: index * 100 },
      data: { label: node.id, params: index ? { variable: "x", value: "1" } : {} },
    })),
    edges: [{ id: "e", source: "start", target: "work" }],
    settings: {
      errorPolicy: "stop",
      timeoutMs: 30_000,
      concurrency: 1,
      overflow: { mode: "queue", maxQueueDepth: 5 },
      retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
    },
  })
  await publishWorkflow(workflow.id, 1)
  const task = await scheduler.createTask({
    name: "report",
    type: "workflow",
    trigger: { type: "interval", intervalMs: 86_400_000 },
    payload: { workflowId: workflow.id },
    config: { retryDelay: 20, maxRetryDelay: 20, ...config },
    notification: { onStart: false, onComplete: true, onError: true },
  })
  return { workflow, task }
}

const announced = () =>
  jest.mocked(notifyTaskEvent).mock.calls.map(([, execution, event]) => [execution.status, event])

async function leasedWorkflow(overlapPolicy: "skip" | "cancel-previous") {
  const { task, workflow } = await queueingTask({ overlapPolicy })
  const startedAt = new Date()
  const runId = "leased-run"
  await getDb().workflowRuns.put({
    id: runId,
    workflowId: workflow.id,
    status: "running",
    triggerKind: "trigger.manual",
    triggerPayload: {},
    startedAt: startedAt.getTime(),
    workflowSnapshot: workflow,
    lease: { ownerId: "other-worker", claimedAt: Date.now(), expiresAt: Date.now() + 60_000 },
  })
  const id = "recover-observer"
  await schedulerDb.createExecution({
    id,
    taskId: task.id,
    taskName: task.name,
    taskType: task.type,
    status: "running",
    triggerSource: "run-now",
    retryAttempt: 0,
    startedAt,
    logs: [],
  })
  await schedulerDb.addPendingStart(task.id, {
    kind: "follow",
    definitionRevision: task.definitionRevision,
    executionId: id,
    runId,
    triggerSource: "run-now",
    startedAt,
    attempt: 0,
  })
  return { task, runId, id }
}

async function rebootScheduler() {
  scheduler.stop()
  scheduler = createTaskScheduler(timing())
  await scheduler.initialize()
}

it.each([true, false])(
  "T013 T108 does not admit a workflow while notification capture is outstanding (cancel %s)",
  async (cancel) => {
    const { task } = await queueingTask({ overlapPolicy: "skip" })
    const notifications = jest.requireMock<typeof import("../notification-integration")>(
      "../notification-integration"
    )
    const capture = notifications.captureFollowedNotification
    let release!: () => void
    const ready = new Promise<void>((resolve) => (release = resolve))
    const lookup = jest
      .spyOn(notifications, "captureFollowedNotification")
      .mockImplementationOnce(async (...args) => {
        await ready
        return capture(...args)
      })
    const executor = jest.fn(async () => ({ ok: true }))
    step = executor
    const first = scheduler.runTaskNow(task.id)
    try {
      await until(() => lookup.mock.calls.length === 1, "notification lookup")
      const admitted = await getDb().workflowRuns.count()
      const [run] = await schedulerDb.getTaskExecutions(task.id)
      if (cancel) {
        await expect(scheduler.cancelExecution(run.id, task.id, run.runRevision)).resolves.toEqual({
          cancelled: true,
        })
      }
      scheduler.stop()
      activateAccountDatabase("workflow-capture-away")
      try {
        release()
        await first
      } finally {
        clearAccountDatabaseSelection()
      }
      expect(admitted).toBe(0)
      expect(await getDb().workflowRuns.count()).toBe(0)
      expect(await getDb().workflowInvocations.count()).toBe(0)
      expect(executor).not.toHaveBeenCalled()
    } finally {
      release()
      await first
      lookup.mockRestore()
    }
  }
)

it("T013 T108 retains the workflow when the scheduler stops at the admission commit", async () => {
  const { task } = await queueingTask({ overlapPolicy: "skip" })
  const runs = getDb().workflowRuns
  const stop = () => {
    runs.hook("creating").unsubscribe(stop)
    Dexie.currentTransaction!.on("complete", () => scheduler.stop())
  }
  const executor = jest.fn(async () => ({ ok: true }))
  step = executor
  runs.hook("creating", stop)
  try {
    const receipt = await scheduler.runTaskNow(task.id)
    const [workflow] = await runs.toArray()
    expect(await schedulerDb.listTasksWithPendingStarts(task.id)).toMatchObject([
      { pending: [{ kind: "follow", runId: workflow.id }] },
    ])
    await expect(resumeAdmittedRun(workflow.id)).resolves.toMatchObject({
      result: { status: "succeeded" },
    })
    await rebootScheduler()
    await until(
      async () => !(await schedulerDb.listTasksWithPendingStarts(task.id)).length,
      "admission released after commit-time stop"
    )
    expect(executor).toHaveBeenCalledTimes(1)
    expect(await schedulerDb.getTaskExecutions(task.id)).toMatchObject([
      { id: receipt?.id, status: "completed" },
    ])
    expect(await runs.count()).toBe(1)
  } finally {
    runs.hook("creating").unsubscribe(stop)
  }
})

it("T009 T013 rolls back workflow admission when the scheduler cannot record its follow", async () => {
  const { task } = await queueingTask({ overlapPolicy: "skip" })
  const executor = jest.fn(async () => ({ ok: true }))
  step = executor
  const store = Object.getPrototypeOf(schedulerDb) as typeof schedulerDb
  const write = jest
    .spyOn(store, "addPendingStart")
    .mockRejectedValueOnce(new Error("write rejected"))
  try {
    const result = await scheduler.runTaskNow(task.id)
    expect(write).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ status: "failed" })
    expect(await getDb().workflowRuns.count()).toBe(0)
    expect(await getDb().workflowInvocations.count()).toBe(0)
    expect(await schedulerDb.listTasksWithPendingStarts(task.id)).toHaveLength(0)
    expect(executor).not.toHaveBeenCalled()
  } finally {
    write.mockRestore()
  }
})

it.each([true, false])(
  "T013 T108 preserves a workflow admission through a host-first replay (cancel %s)",
  async (cancel) => {
    const { task } = await queueingTask({ overlapPolicy: "skip" })
    let release!: () => void
    const ready = new Promise<void>((resolve) => (release = resolve))
    let waiting = false
    registerTaskExecutor("workflow", (task, execution, signal) => {
      const host = followedRunHost(signal)
      const follow = host.follow
      host.follow = async (id) => {
        const saved = await follow(id)
        waiting = true
        await ready
        return saved
      }
      return executeWorkflowTask(task, execution, signal)
    })
    const executor = jest.fn(async () => ({ ok: true }))
    step = executor
    const first = scheduler.runTaskNow(task.id)
    try {
      await until(() => waiting, "admitted workflow saving its follow")
      const [workflow] = await getDb().workflowRuns.toArray()
      const [run] = await schedulerDb.getTaskExecutions(task.id)
      if (cancel) {
        await expect(scheduler.cancelExecution(run.id, task.id, run.runRevision)).resolves.toEqual({
          cancelled: true,
        })
        await expect(first).resolves.toMatchObject({ status: "cancelled" })
      }
      scheduler.stop()
      activateAccountDatabase("workflow-admission-away")
      try {
        release()
        await new Promise((resolve) => setTimeout(resolve, 0))
      } finally {
        clearAccountDatabaseSelection()
      }
      expect(await schedulerDb.listTasksWithPendingStarts(task.id)).toMatchObject([
        {
          pending: [
            { kind: "follow", runId: workflow.id, ...(cancel && { drainingStatus: "cancelled" }) },
          ],
        },
      ])
      const prior = await getDb().workflowRuns.get(workflow.id)
      const replay = await resumeAdmittedRun(workflow.id)
      expect({
        requested: prior?.cancelRequestedAt !== undefined || prior?.status === "cancelled",
        outcome: replay?.result.status,
        steps: executor.mock.calls.length,
      }).toEqual({
        requested: cancel,
        outcome: cancel ? "cancelled" : "succeeded",
        steps: cancel ? 0 : 1,
      })
      await rebootScheduler()
      await until(
        async () => !(await schedulerDb.listTasksWithPendingStarts(task.id)).length,
        "admission released"
      )
      expect(executor).toHaveBeenCalledTimes(cancel ? 0 : 1)
      expect(await schedulerDb.getExecution(run.id)).toMatchObject({
        status: cancel ? "cancelled" : "completed",
      })
      expect(await getDb().workflowRuns.count()).toBe(1)
    } finally {
      release()
      await first
      registerTaskExecutor("workflow", executeWorkflowTask)
    }
  }
)

it.each(["cancelled", "succeeded", "missing", "history-free"])(
  "T009 T013 T108 retains a draining workflow after account re-entry until %s",
  async (ending) => {
    const { task, runId, id } = await leasedWorkflow("skip")
    await rebootScheduler()
    await until(() => scheduler.getStatus().runningCount === 1, "observer claimed run")
    await expect(scheduler.cancelExecution(id, task.id)).resolves.toEqual({ cancelled: true })
    await until(
      async () =>
        (await getDb().workflowRuns.get(runId))?.cancelRequestedAt !== undefined &&
        (await getDb().scheduledTaskRuns.get(id))?.status === "draining" &&
        scheduler.getStatus().runningCount === 0,
      "workflow cancellation requested while remote worker is live"
    )
    const before = await schedulerDb.getTask(task.id)
    scheduler.stop()
    activateAccountDatabase("workflow-drain-away")
    try {
      await new Promise((resolve) => setTimeout(resolve, 0))
    } finally {
      clearAccountDatabaseSelection()
    }
    if (ending === "history-free") await getDb().scheduledTaskRuns.clear()
    await rebootScheduler()
    step = async () => ({ ok: true })
    let next: Awaited<ReturnType<typeof scheduler.runTaskNow>> | undefined
    const replacement = scheduler.runTaskNow(task.id).then((result) => {
      next = result
    })
    try {
      await until(
        async () => next !== undefined || (await getDb().workflowRuns.count()) > 1,
        "exclusive start considered"
      )
      expect(await getDb().workflowRuns.count()).toBe(1)
      expect(next).toMatchObject({ status: "skipped", terminalReason: "overlap-skipped" })
      await expect(scheduler.deleteTask(task.id, { confirmStop: true })).rejects.toThrow(
        /scheduled_task_still_running/
      )
    } finally {
      if (ending === "missing") await getDb().workflowRuns.delete(runId)
      else
        await getDb().workflowRuns.update(runId, {
          status: ending === "succeeded" ? "succeeded" : "cancelled",
          completedAt: Date.now(),
        })
      if (next === undefined) scheduler.stop()
      await replacement
    }
    await until(
      async () =>
        !(await schedulerDb.listTasksWithPendingStarts(task.id)).length &&
        !(await schedulerDb.listLiveTaskExecutionIds(task.id)).length,
      "drain released"
    )
    expect(await schedulerDb.getExecution(id)).toMatchObject({
      status: "cancelled",
      terminalReason: "user-cancelled",
    })
    expect(await schedulerDb.getTask(task.id)).toMatchObject({
      runCount: before?.runCount,
      failureCount: before?.failureCount,
      successCount: before?.successCount,
    })
    expect(announced()).toEqual([])
    await expect(scheduler.runTaskNow(task.id)).resolves.toMatchObject({ status: "completed" })
  }
)

it.each(["observing", "loading", "restarting", "replaced"])(
  "T009 T013 holds exclusive admission while a recovered workflow is %s and its peer drains",
  async (state) => {
    const { task, runId, id } = await leasedWorkflow("cancel-previous")
    let release!: () => void
    const loaded = new Promise<void>((resolve) => (release = resolve))
    if (state === "loading") {
      unregisterTaskExecutor("workflow")
      jest.mocked(loadTaskExecutorOwner).mockImplementationOnce(async () => {
        await loaded
        registerTaskExecutor("workflow", executeWorkflowTask)
        return true
      })
    }
    scheduler.stop()
    scheduler = createTaskScheduler(timing())
    await scheduler.initialize()
    await until(() => scheduler.getStatus().runningCount === 1, "observer claimed run")
    step = async () => ({ ok: true })
    let replacement: ReturnType<typeof scheduler.runTaskNow> | undefined
    try {
      if (state === "replaced") replacement = scheduler.runTaskNow(task.id)
      else
        await expect(scheduler.cancelExecution(id, task.id)).resolves.toEqual({ cancelled: true })
      release()
      await until(
        async () => (await schedulerDb.getExecution(id))?.status === "cancelled",
        "observer acknowledged cancellation"
      )
      if (state === "restarting") {
        scheduler.stop()
        scheduler = createTaskScheduler(timing())
        await scheduler.initialize()
      }
      replacement ??= scheduler.runTaskNow(task.id)
      await until(
        async () =>
          (await getDb().workflowRuns.get(runId))?.cancelRequestedAt !== undefined ||
          !(await schedulerDb.listLiveTaskExecutionIds(task.id)).includes(id),
        "peer notified or observer released"
      )
      expect(await getDb().workflowRuns.get(runId)).toMatchObject({
        status: "running",
        cancelRequestedAt: expect.any(Number),
      })
      expect(await schedulerDb.listLiveTaskExecutionIds(task.id)).toEqual([id])
      expect(await getDb().workflowRuns.count()).toBe(1)
    } finally {
      release()
      registerTaskExecutor("workflow", executeWorkflowTask)
      await getDb().workflowRuns.update(runId, { status: "cancelled", completedAt: Date.now() })
      await replacement
    }
    await expect(replacement).resolves.toMatchObject({ status: "completed" })
    expect(await getDb().workflowRuns.count()).toBe(2)
  }
)

it("waits for a queued run, also after a restart, and reports its success once", async () => {
  const { workflow, task } = await queueingTask()
  let finishFirst!: () => void
  const firstHolds = new Promise<void>((resolve) => (finishFirst = resolve))
  let started = 0
  step = async () => {
    if (started++ === 0) await firstHolds
    return { rows: 3 }
  }
  const first = executeDeployedWorkflow({
    workflowId: workflow.id,
    entrypoint: "http",
    caller: "test",
    triggerKind: "trigger.manual",
    payload: {},
  })
  await until(() => started === 1, "the first run holds the only slot")

  void scheduler.runTaskNow(task.id)
  const queued = async () =>
    (await getDb().workflowRuns.toArray()).find((run) => run.queuedAt !== undefined)
  await until(async () => (await queued()) !== undefined, "the task's run is queued")
  const runId = (await queued())!.id
  await until(
    async () =>
      (await schedulerDb.listTasksWithPendingStarts(task.id)).some(({ pending }) =>
        pending.some((start) => start.kind === "follow" && start.runId === runId)
      ),
    "the scheduler saved the queued workflow for restart"
  )
  const [waiting] = await schedulerDb.getTaskExecutions(task.id)
  expect(waiting.status).toBe("running")

  scheduler.stop()
  scheduler = createTaskScheduler(timing())
  await scheduler.initialize()
  await until(
    () => scheduler.getStatus().runningCount === 1,
    "the restarted scheduler is following the original run"
  )
  expect((await getDb().workflowRuns.get(runId))?.status).toBe("pending")
  expect(announced()).toEqual([])

  finishFirst()
  await first
  await until(
    async () => (await schedulerDb.getExecution(waiting.id))?.status === "completed",
    "the execution ends with its run"
  )
  await until(() => announced().length > 0, "its end is announced")
  expect(announced()).toEqual([["completed", "complete"]])
  expect((await schedulerDb.getExecution(waiting.id))?.output).toMatchObject({
    runId,
    status: "succeeded",
  })
  expect(await getDb().workflowRuns.count()).toBe(2)
  expect(await schedulerDb.listTasksWithPendingStarts(task.id)).toEqual([])
  expect(await schedulerDb.getTask(task.id)).toMatchObject({ runCount: 1, failureCount: 0 })
})

it("makes a new run for each retry somebody asked for, and announces the last failure", async () => {
  const { task } = await queueingTask({ maxRetries: 1 })
  const ranIn = new Set<string>()
  step = async (runId) => {
    ranIn.add(runId)
    throw new Error("broken")
  }
  await scheduler.runTaskNow(task.id)
  await until(() => announced().length > 0, "the last failure is announced")
  expect(ranIn.size).toBe(2)
  expect(announced()).toEqual([["failed", "error"]])
})

it("does no work a second time when a step said so, however many retries are left", async () => {
  const { task } = await queueingTask({ maxRetries: 3 })
  const ranIn = new Set<string>()
  step = async (runId) => {
    ranIn.add(runId)
    throw Object.assign(new Error("the outcome is unknown"), { retryable: false })
  }
  await expect(scheduler.runTaskNow(task.id)).resolves.toMatchObject({
    status: "failed",
    error: "the outcome is unknown",
    terminalReason: "executor-failure",
  })
  await new Promise((resolve) => setTimeout(resolve, 60))
  expect(ranIn.size).toBe(1)
  expect(announced()).toEqual([["failed", "error"]])
})

it("does not run a workflow a second time for a task nobody gave retries to", async () => {
  const { task } = await queueingTask()
  let runs = 0
  step = async () => {
    runs += 1
    throw new Error("broken")
  }
  await scheduler.runTaskNow(task.id)
  await new Promise((resolve) => setTimeout(resolve, 60))
  expect(runs).toBe(1)
})
