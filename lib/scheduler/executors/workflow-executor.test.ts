import type { ScheduledTask, TaskExecution } from "@/types/scheduler"

const executeDeployedWorkflowMock = jest.fn()
jest.mock("@/lib/workflow/runtime/execution-authority", () => {
  class WorkflowAdmissionError extends Error {
    constructor(
      readonly code: string,
      message: string
    ) {
      super(message)
      this.name = "WorkflowAdmissionError"
    }
  }
  return {
    executeDeployedWorkflow: (...a: unknown[]) => executeDeployedWorkflowMock(...a),
    WorkflowAdmissionError,
  }
})

const readinessMock = jest.fn(async (..._args: unknown[]) => "ready")
jest.mock("@/lib/workflow/runtime/local-host-ref", () => ({
  workflowTaskReadiness: (...args: unknown[]) => readinessMock(...args),
}))

const cancelWorkflowRunMock = jest.fn(async (runId: string, _reason: string) => {
  await getDb().workflowRuns.update(runId, { status: "cancelled" })
})
jest.mock("@/lib/workflow/runtime/cancel-run", () => ({
  cancelWorkflowRun: (runId: string, reason: string) => cancelWorkflowRunMock(runId, reason),
}))

jest.mock("@cognia/logging", () => {
  const logger = { info() {}, warn() {}, error() {}, debug() {}, child: () => logger }
  return { loggers: new Proxy({}, { get: () => logger }), createLogger: () => logger }
})

import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { SCHEDULER_STOPPED_REASON, provideFollowedRunHost } from "../followed-run"
import { executeWorkflowTask } from "./workflow-executor"
import { WorkflowAdmissionError } from "@/lib/workflow/runtime/execution-authority"

function makeTask(payload: unknown): ScheduledTask {
  return {
    id: "task-wf",
    name: "Nightly report",
    type: "workflow",
    trigger: { type: "cron", cronExpression: "0 2 * * *" },
    payload: payload as ScheduledTask["payload"],
    config: { maxRetries: 0, retryDelay: 1000, timeout: 60_000, runMissedOnStartup: false },
    notification: { onStart: false, onComplete: true, onError: true },
    status: "active",
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  }
}

function makeExecution(overrides: Partial<TaskExecution> = {}): TaskExecution {
  return {
    id: "exec-wf",
    taskId: "task-wf",
    taskName: "Nightly report",
    taskType: "workflow",
    status: "running",
    retryAttempt: 0,
    startedAt: new Date("2026-08-16T02:00:05Z"),
    scheduledFor: new Date("2026-08-16T02:00:00Z"),
    logs: [],
    ...overrides,
  }
}

const okResult = {
  invocationId: "wfi_1",
  runId: "run_1",
  reused: false,
  version: { id: "wfv_1" },
  executionBinding: {},
  result: { runId: "run_1", status: "succeeded", output: { rows: 3 } },
}

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  executeDeployedWorkflowMock.mockReset().mockResolvedValue(okResult)
  cancelWorkflowRunMock.mockClear()
})
afterAll(dbFixture.dispose)

async function putRun(patch: Partial<WorkflowRunRow> = {}): Promise<void> {
  await getDb().workflowRuns.put({
    id: "run_1",
    workflowId: "wf1",
    status: "pending",
    startedAt: 1,
    trigger: { workflowId: "wf1", kind: "trigger.manual", payload: {}, originAt: 1 },
    ...patch,
  } as WorkflowRunRow)
}

/** An execution the scheduler can go on following after a restart. */
function followedExecution(runId?: string) {
  const controller = new AbortController()
  const release = jest.fn()
  const host = {
    ...(runId ? { runId } : {}),
    follow: jest.fn(async (_runId: string) => true),
    park: jest.fn(() => release),
  }
  provideFollowedRunHost(controller.signal, host)
  return { controller, signal: controller.signal, host, release }
}

const until = async (check: () => void) => {
  for (let i = 0; ; i++) {
    try {
      return check()
    } catch (error) {
      if (i === 100) throw error
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
}

describe("executeWorkflowTask", () => {
  it("rejects payloads without a workflowId", async () => {
    for (const payload of [undefined, null, [], {}, { workflowId: "  " }]) {
      const r = await executeWorkflowTask(
        makeTask(payload),
        makeExecution(),
        new AbortController().signal
      )
      expect(r.success).toBe(false)
      expect(r.error).toMatch(/workflowId/)
    }
    expect(executeDeployedWorkflowMock).not.toHaveBeenCalled()
  })

  it("returns early when already aborted", async () => {
    const controller = new AbortController()
    controller.abort()
    const r = await executeWorkflowTask(
      makeTask({ workflowId: "wf1" }),
      makeExecution(),
      controller.signal
    )
    expect(r).toEqual({ success: false, error: "Workflow task aborted before start" })
  })

  it("T005 never resumes or cancels in a replacement account after loading", async () => {
    const { controller, signal } = followedExecution("run_1")
    controller.abort("user-cancelled")
    const run = executeWorkflowTask(makeTask({ workflowId: "wf1" }), makeExecution(), signal)
    try {
      activateAccountDatabase("workflow-away")
      await expect(run).rejects.toMatchObject({ name: "DatabaseScopeChangedError" })
      expect(cancelWorkflowRunMock).not.toHaveBeenCalled()
      expect(executeDeployedWorkflowMock).not.toHaveBeenCalled()
    } finally {
      clearAccountDatabaseSelection()
    }
  })

  it("refuses a workflow that is pinned to another Host, and does not try again", async () => {
    readinessMock.mockResolvedValueOnce("pinned-elsewhere")
    const result = await executeWorkflowTask(
      makeTask({ workflowId: "wf1", environment: "staging" }),
      makeExecution(),
      new AbortController().signal
    )
    expect(readinessMock).toHaveBeenCalledWith("wf1", "staging")
    expect(result).toMatchObject({
      success: false,
      retryable: false,
      output: { admissionCode: "workflow-pinned-elsewhere" },
    })
    expect(executeDeployedWorkflowMock).not.toHaveBeenCalled()
  })

  it("tells the workflow run which schedules are behind it", async () => {
    const cause = { rootExecutionId: "exec-0", ancestors: ["task-0", "task-wf"] }
    await executeWorkflowTask(
      makeTask({ workflowId: "wf1" }),
      { ...makeExecution(), cause },
      new AbortController().signal
    )
    expect(executeDeployedWorkflowMock.mock.calls[0][0].triggeredBy).toEqual({
      source: "schedule",
      cause,
    })
  })

  it("admits the run through executeDeployedWorkflow with schedule provenance", async () => {
    const r = await executeWorkflowTask(
      makeTask({ workflowId: " wf1 ", inputs: { a: 1 }, environment: " staging " }),
      makeExecution(),
      new AbortController().signal
    )
    expect(executeDeployedWorkflowMock).toHaveBeenCalledTimes(1)
    const input = executeDeployedWorkflowMock.mock.calls[0][0]
    expect(input).toMatchObject({
      workflowId: "wf1",
      environment: "staging",
      entrypoint: "schedule",
      caller: "scheduler:task:task-wf",
      // Keyed on the scheduled occurrence, never on the execution row: that row
      // is minted per host, which is exactly how one cron tick used to run on
      // two machines at once.
      idempotencyKey: "sched:task-wf:1786845600000",
      triggerKind: "trigger.manual",
      triggerOriginAt: new Date("2026-08-16T02:00:00Z").getTime(),
      payload: { a: 1 },
      triggeredBy: { source: "schedule" },
    })
    expect(input.triggerId).toBeUndefined()
    expect(r.success).toBe(true)
    expect(r.output).toMatchObject({
      runId: "run_1",
      invocationId: "wfi_1",
      status: "succeeded",
      versionId: "wfv_1",
      environment: "staging",
      result: { rows: 3 },
    })
  })

  it("runs in the workspace the task was made for, not the one open when it fires", async () => {
    await executeWorkflowTask(
      { ...makeTask({ workflowId: "wf1" }), projectId: "task-project" },
      makeExecution(),
      new AbortController().signal
    )
    expect(executeDeployedWorkflowMock.mock.calls[0][0]).toMatchObject({
      projectId: "task-project",
    })
  })

  it("enters through a cron trigger node when triggerId is set", async () => {
    await executeWorkflowTask(
      makeTask({ workflowId: "wf1", triggerId: "trig-9" }),
      makeExecution({ scheduledFor: undefined }),
      new AbortController().signal
    )
    const input = executeDeployedWorkflowMock.mock.calls[0][0]
    expect(input).toMatchObject({
      triggerKind: "trigger.cron",
      triggerId: "trig-9",
      idempotencyKey: "task-wf:exec-wf",
      payload: {},
      triggerOriginAt: new Date("2026-08-16T02:00:05Z").getTime(),
    })
  })

  it("keeps a task's own key apart per slot and per attempt, and whole for a one-shot", async () => {
    const keyOf = async (
      task: Partial<ScheduledTask>,
      execution: Partial<TaskExecution>
    ): Promise<string> => {
      executeDeployedWorkflowMock.mockClear()
      await executeWorkflowTask(
        { ...makeTask({ workflowId: "wf1", idempotencyKey: "report" }), ...task },
        makeExecution(execution),
        new AbortController().signal
      )
      return executeDeployedWorkflowMock.mock.calls[0][0].idempotencyKey
    }
    const monday = await keyOf({}, {})
    const again = await keyOf({}, { id: "exec-on-another-host" })
    const tuesday = await keyOf({}, { scheduledFor: new Date("2026-08-17T02:00:00Z") })
    const retried = await keyOf({}, { id: "exec-retry", retryAttempt: 1 })
    expect(again).toBe(monday)
    expect(new Set([monday, tuesday, retried]).size).toBe(3)

    const once = { trigger: { type: "once", runAt: new Date("2026-08-16T02:00:00Z") } }
    await expect(keyOf(once as Partial<ScheduledTask>, {})).resolves.toBe("report")
  })

  it.each([
    ["a step's failure", { message: "step blew up", nodeId: "n1" }, true],
    [
      "a step whose work must not be repeated",
      { message: "refused", nodeId: "n1", retryable: false },
      false,
    ],
    ["the engine's own failure", { message: "bad definition", code: "workflow_invalid" }, false],
    [
      "a queued run nothing could start",
      { message: "no runner", code: "workflow_dispatch_failed" },
      true,
    ],
    ["a failure the run says nothing about", undefined, false],
  ])("fails after %s and says whether it may be retried", async (_name, error, retryable) => {
    executeDeployedWorkflowMock.mockResolvedValue({
      ...okResult,
      result: { runId: "run_2", status: "failed", ...(error ? { error } : {}) },
    })
    const r = await executeWorkflowTask(
      makeTask({ workflowId: "wf1" }),
      makeExecution(),
      new AbortController().signal
    )
    expect(r).toMatchObject({ success: false, retryable, output: { status: "failed" } })
    expect(r.error).toBe(error?.message ?? 'Workflow run ended with status "failed"')
  })

  it("ends cancelled when a person cancels the run", async () => {
    executeDeployedWorkflowMock.mockResolvedValue({
      ...okResult,
      result: { runId: "run_3", status: "cancelled" },
    })
    await expect(
      executeWorkflowTask(
        makeTask({ workflowId: "wf1" }),
        makeExecution(),
        new AbortController().signal
      )
    ).resolves.toMatchObject({ success: false, terminalReason: "user-cancelled" })
  })

  it.each([
    ["deployment-not-found", false],
    ["workflow-concurrency-limit", true],
    ["workflow-queue-full", true],
  ])("reports the refusal %s and whether it may pass later", async (code, retryable) => {
    executeDeployedWorkflowMock.mockRejectedValue(new WorkflowAdmissionError(code, "refused"))
    const r = await executeWorkflowTask(
      makeTask({ workflowId: "wf1" }),
      makeExecution(),
      new AbortController().signal
    )
    expect(r).toEqual({
      success: false,
      error: `${code}: refused`,
      retryable,
      output: { workflowId: "wf1", admissionCode: code },
    })
  })

  describe("following an admitted run", () => {
    beforeEach(() => {
      executeDeployedWorkflowMock.mockImplementation(
        async (input: { onAdmitted: (id: string, reused: boolean) => Promise<void> }) => {
          await putRun()
          await input.onAdmitted("run_1", false)
          return { ...okResult, result: { runId: "run_1", status: "pending" } }
        }
      )
    })

    it.each([
      ["succeeded", { success: true }],
      ["failed", { success: false, error: "no", retryable: true }],
    ])("waits while the run is queued, then ends as it %s", async (status, outcome) => {
      const { signal, host, release } = followedExecution()
      let ended = false
      const running = executeWorkflowTask(
        makeTask({ workflowId: "wf1" }),
        makeExecution(),
        signal
      ).finally(() => {
        ended = true
      })

      await until(() => expect(host.park).toHaveBeenCalledTimes(1))
      expect(host.follow).toHaveBeenCalledWith("run_1")
      expect(ended).toBe(false)

      await getDb().workflowRuns.update("run_1", { status: "running" })
      await until(() => expect(release).toHaveBeenCalledTimes(1))
      expect(ended).toBe(false)

      await getDb().workflowRuns.update("run_1", {
        status: status as WorkflowRunRow["status"],
        ...(status === "failed" ? { error: { message: "no", nodeId: "n1" } } : {}),
      })
      await expect(running).resolves.toMatchObject({ ...outcome, output: { runId: "run_1" } })
      expect(executeDeployedWorkflowMock).toHaveBeenCalledTimes(1)
    })

    it("lets go of the run when the scheduler stops, and picks it up by its id", async () => {
      const first = followedExecution()
      const stopped = executeWorkflowTask(
        makeTask({ workflowId: "wf1" }),
        makeExecution(),
        first.signal
      )
      await until(() => expect(first.host.park).toHaveBeenCalled())
      first.controller.abort(SCHEDULER_STOPPED_REASON)
      await expect(stopped).resolves.toMatchObject({ success: false, retryable: false })
      expect(first.release).toHaveBeenCalled()
      expect(cancelWorkflowRunMock).not.toHaveBeenCalled()

      executeDeployedWorkflowMock.mockClear()
      const next = followedExecution("run_1")
      const resumed = executeWorkflowTask(
        makeTask({ workflowId: "wf1" }),
        makeExecution(),
        next.signal
      )
      await until(() => expect(next.host.park).toHaveBeenCalled())
      await getDb().workflowRuns.update("run_1", { status: "succeeded", output: { rows: 3 } })
      await expect(resumed).resolves.toMatchObject({
        success: true,
        output: { runId: "run_1", result: { rows: 3 } },
      })
      expect(executeDeployedWorkflowMock).not.toHaveBeenCalled()
    })

    it("leaves a run it drives itself alone when the scheduler stops", async () => {
      let driverSignal: AbortSignal | undefined
      executeDeployedWorkflowMock.mockImplementation(
        async (input: { onAdmitted: (id: string) => Promise<void>; signal: AbortSignal }) => {
          driverSignal = input.signal
          await input.onAdmitted("run_1")
          return new Promise(() => undefined)
        }
      )
      const { controller, signal, host } = followedExecution()
      const running = executeWorkflowTask(makeTask({ workflowId: "wf1" }), makeExecution(), signal)
      await until(() => expect(host.follow).toHaveBeenCalled())
      await new Promise((resolve) => setTimeout(resolve, 0))
      controller.abort(SCHEDULER_STOPPED_REASON)
      await expect(running).resolves.toMatchObject({ success: false })
      expect(driverSignal?.aborted).toBe(false)
    })

    it.each([
      ["cancelled by a person", "user-cancelled", true],
      ["stopped with nobody to take the run over", SCHEDULER_STOPPED_REASON, false],
    ])("takes the run with it when %s", async (_name, reason, recorded) => {
      const { controller, signal, host } = followedExecution()
      host.follow.mockResolvedValue(recorded)
      const running = executeWorkflowTask(makeTask({ workflowId: "wf1" }), makeExecution(), signal)
      await until(() => expect(host.park).toHaveBeenCalled())
      controller.abort(reason)
      await expect(running).resolves.toMatchObject({ success: false, retryable: false })
      expect(cancelWorkflowRunMock).toHaveBeenCalledWith("run_1", "Caller cancelled")
    })

    it("does not repeat work whose run is gone", async () => {
      const { signal, host } = followedExecution()
      const running = executeWorkflowTask(makeTask({ workflowId: "wf1" }), makeExecution(), signal)
      await until(() => expect(host.park).toHaveBeenCalled())
      await getDb().workflowRuns.delete("run_1")
      await expect(running).resolves.toMatchObject({
        success: false,
        retryable: false,
        error: expect.stringContaining("no longer exists"),
      })
    })

    it("T013 cancels an admitted pending run when its driver rejects during abort", async () => {
      const { controller, signal } = followedExecution()
      executeDeployedWorkflowMock.mockImplementationOnce(
        async (input: { onAdmitted: (id: string) => Promise<void> }) => {
          await putRun()
          await input.onAdmitted("run_1")
          controller.abort("user-cancelled")
          throw new Error("Workflow admission aborted")
        }
      )
      await expect(
        executeWorkflowTask(makeTask({ workflowId: "wf1" }), makeExecution(), signal)
      ).resolves.toMatchObject({ success: false, retryable: false })
      expect(cancelWorkflowRunMock).toHaveBeenCalledWith("run_1", "Caller cancelled")
      expect((await getDb().workflowRuns.get("run_1"))?.status).toBe("cancelled")
    })

    it("asks the run itself when the call that drove it broke", async () => {
      executeDeployedWorkflowMock.mockImplementation(
        async (input: { onAdmitted: (id: string) => Promise<void> }) => {
          await putRun({ status: "succeeded", output: { rows: 1 } })
          await input.onAdmitted("run_1")
          throw new Error("connection to the driver lost")
        }
      )
      const { signal } = followedExecution()
      await expect(
        executeWorkflowTask(makeTask({ workflowId: "wf1" }), makeExecution(), signal)
      ).resolves.toMatchObject({ success: true, output: { result: { rows: 1 } } })
    })
  })

  it("surfaces unexpected errors", async () => {
    executeDeployedWorkflowMock.mockRejectedValue(new Error("db down"))
    const r = await executeWorkflowTask(
      makeTask({ workflowId: "wf1" }),
      makeExecution(),
      new AbortController().signal
    )
    expect(r).toMatchObject({ success: false, error: "db down", output: { workflowId: "wf1" } })
    executeDeployedWorkflowMock.mockRejectedValue("weird")
    const r2 = await executeWorkflowTask(
      makeTask({ workflowId: "wf1" }),
      makeExecution(),
      new AbortController().signal
    )
    expect(r2.error).toBe("weird")
  })
})
