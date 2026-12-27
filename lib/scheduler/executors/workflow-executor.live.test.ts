/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import type { ScheduledTask, SchedulerTimingDriver } from "@/types/scheduler"
import type { WorkflowNodeKind } from "@cognia/plugin-contract/types/workflow/visual"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createWorkflow } from "@/lib/db/workflows"
import { registerNodeExecutor } from "@/lib/workflow/nodes/registry"
import { publishWorkflow } from "@/lib/workflow/publish/publish-workflow"
import { executeDeployedWorkflow } from "@/lib/workflow/runtime/execution-authority"
import { notifyTaskEvent } from "../notification-integration"
import { schedulerDb } from "../scheduler-db"
import {
  createTaskScheduler,
  registerTaskExecutor,
  unregisterTaskExecutor,
} from "../task-scheduler"
import { executeWorkflowTask } from "./workflow-executor"

jest.mock("../notification-integration", () => ({ notifyTaskEvent: jest.fn(async () => {}) }))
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
  await new Promise((resolve) => setTimeout(resolve, 50))
  const [waiting] = await schedulerDb.getTaskExecutions(task.id)
  expect(waiting.status).toBe("running")

  scheduler.stop()
  scheduler = createTaskScheduler(timing())
  await scheduler.initialize()
  await new Promise((resolve) => setTimeout(resolve, 50))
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
