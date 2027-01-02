import type { TriggerEvent, WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import { WorkflowAdmissionError } from "./execution-authority"
import {
  emitWorkflowCompletedFanout,
  tellWorkflowRunEnded,
  MAX_WORKFLOW_CHAIN_DEPTH,
} from "./workflow-completion-fanout"

const mockFindMatching = jest.fn()
const mockEnsureIndex = jest.fn()
jest.mock("./trigger-subscriptions", () => ({
  ensureTriggerSubscriptions: () => mockEnsureIndex(),
  findMatchingWorkflows: (...args: unknown[]) => mockFindMatching(...args),
}))

const mockDispatchTrigger = jest.fn()
jest.mock("./trigger-bridge", () => ({
  dispatchTrigger: (...args: unknown[]) => mockDispatchTrigger(...args),
}))

const mockAppendEvent = jest.fn()
jest.mock("./event-log", () => ({
  ...jest.requireActual("./event-log"),
  appendEvent: (...args: unknown[]) => mockAppendEvent(...args),
}))

const mockRun = jest.fn()
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({ workflowRuns: { get: async (id: string) => mockRun(id) } }),
}))
const mockRunCompleted = jest.fn()
jest.mock("@/lib/scheduler/event-integration", () => ({
  emitRunCompleted: (...args: unknown[]) => mockRunCompleted(...args),
}))
const mockSchedulesBehind = jest.fn()
jest.mock("@/lib/scheduler/run-cause", () => ({
  schedulesBehind: (...args: unknown[]) => mockSchedulesBehind(...args),
}))

const mockBotCompletion = jest.fn().mockResolvedValue({ enqueued: [], rejected: [] })
jest.mock("@/lib/bot/sources/workflow-completed", () => ({
  dispatchWorkflowCompletedToBots: (...args: unknown[]) => mockBotCompletion(...args),
}))

/** The row of a finished run, as the orchestrator leaves it. */
function endedRun(over: Partial<WorkflowRunRow> = {}): WorkflowRunRow {
  return {
    id: "run_1",
    workflowId: "wf_a",
    status: "succeeded",
    triggerKind: "trigger.manual",
    triggerPayload: {},
    startedAt: 0,
    completedAt: 5,
    output: { summary: "done" },
    workflowSnapshot: { id: "wf_a", name: "A" } as WorkflowRunRow["workflowSnapshot"],
    ...over,
  }
}

/** What a run started by another one's end records about that. */
function chained(chainDepth: number): Partial<WorkflowRunRow> {
  return {
    triggerKind: "trigger.workflow.completed",
    triggerPayload: { workflowId: "wf_prev", runId: "r_prev", status: "succeeded", chainDepth },
  }
}

/** Admits the run at once; the run itself never ends. */
const admit = (_event: unknown, opts: { onAdmitted: (receipt: unknown) => void }) => {
  opts.onAdmitted({ kind: "run", runId: "run_started" })
  return new Promise(() => undefined)
}

beforeEach(() => {
  mockBotCompletion.mockClear()
  mockRun.mockReset()
  mockRunCompleted.mockReset().mockResolvedValue(undefined)
  mockSchedulesBehind.mockReset().mockResolvedValue([])
  mockFindMatching.mockReset().mockReturnValue([])
  mockDispatchTrigger.mockReset().mockImplementation(admit)
  mockEnsureIndex.mockReset().mockResolvedValue(undefined)
  mockAppendEvent.mockReset().mockResolvedValue(undefined)
})

describe("emitWorkflowCompletedFanout", () => {
  it("preserves Bot lineage through an ordinary workflow completion chain", async () => {
    const botProvenance = {
      selfProduced: true,
      depth: 2,
      producedByInstallationId: "boti",
      producedByRunId: "brun",
    }
    mockFindMatching.mockReturnValue([{ workflowId: "wf_b", nodeId: "start", params: {} }])
    const securityContext = {
      sourceTriggerKind: "trigger.manual" as const,
      piiEgressRequired: true,
      permissionCeiling: { permissionMode: "plan" as const },
      botProvenance,
    }
    await emitWorkflowCompletedFanout(endedRun({ securityContext }))
    const told = mockDispatchTrigger.mock.calls[0][0] as TriggerEvent
    expect(told.payload).toMatchObject({
      botProvenance,
      securityContext: { permissionCeiling: { permissionMode: "plan" } },
    })
    mockFindMatching.mockReturnValue([])
    await emitWorkflowCompletedFanout(endedRun({ id: "r2", workflowId: "wf_b", securityContext }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mockBotCompletion).toHaveBeenLastCalledWith(
      expect.objectContaining({ workflowId: "wf_b", provenance: botProvenance })
    )
  })

  it("dispatches each matching workflow with the typed payload at depth 1", async () => {
    mockFindMatching.mockReturnValue([
      { workflowId: "wf_b", nodeId: "n1", params: {} },
      { workflowId: "wf_c", nodeId: "n2", params: {} },
    ])

    await emitWorkflowCompletedFanout(endedRun())

    expect(mockFindMatching).toHaveBeenCalledWith("trigger.workflow.completed", {
      sourceWorkflowId: "wf_a",
      status: "succeeded",
    })
    expect(mockDispatchTrigger).toHaveBeenCalledTimes(2)
    const [event] = mockDispatchTrigger.mock.calls[0]
    expect(event).toMatchObject({
      workflowId: "wf_b",
      kind: "trigger.workflow.completed",
      triggerId: "n1",
      // Told again, the listener finds the run it started for this one.
      occurrenceKey: "run_1",
      payload: {
        workflowId: "wf_a",
        workflowName: "A",
        runId: "run_1",
        status: "succeeded",
        output: { summary: "done" },
        chainDepth: 1,
      },
    })
  })

  it("carries the error envelope for failed runs", async () => {
    mockFindMatching.mockReturnValue([{ workflowId: "wf_b", nodeId: "n1", params: {} }])

    await emitWorkflowCompletedFanout(
      endedRun({
        status: "failed",
        output: undefined,
        error: { message: "boom", nodeId: "n9", stack: "at secret/path" },
      })
    )

    const [event] = mockDispatchTrigger.mock.calls[0]
    expect(event.payload).toMatchObject({ status: "failed" })
    expect(event.payload.error).toEqual({ message: "boom", nodeId: "n9" })
    expect("output" in event.payload).toBe(false)
  })

  it("increments the inherited chain depth", async () => {
    mockFindMatching.mockReturnValue([{ workflowId: "wf_b", nodeId: "n1", params: {} }])

    await emitWorkflowCompletedFanout(endedRun(chained(2)))

    const [event] = mockDispatchTrigger.mock.calls[0]
    expect(event.payload.chainDepth).toBe(3)
  })

  it("stops fanning out past the chain depth cap", async () => {
    mockFindMatching.mockReturnValue([{ workflowId: "wf_b", nodeId: "n1", params: {} }])

    await emitWorkflowCompletedFanout(endedRun(chained(MAX_WORKFLOW_CHAIN_DEPTH)))
    // A workflow that was called stands where its caller does, and so does one
    // that another kind of trigger started.
    const calledAtTheCap = { rootRunId: "r", chainDepth: MAX_WORKFLOW_CHAIN_DEPTH }
    await emitWorkflowCompletedFanout(endedRun({ lineage: calledAtTheCap }))
    await emitWorkflowCompletedFanout(
      endedRun({ ...chained(MAX_WORKFLOW_CHAIN_DEPTH), triggerKind: "trigger.issue.event" })
    )

    expect(mockFindMatching).not.toHaveBeenCalled()
    expect(mockDispatchTrigger).not.toHaveBeenCalled()
  })

  it("rejects a self-trigger match even when the node's filter is unscoped", async () => {
    mockFindMatching.mockReturnValue([
      { workflowId: "wf_a", nodeId: "n_self", params: {} },
      { workflowId: "wf_b", nodeId: "n1", params: {} },
    ])

    await emitWorkflowCompletedFanout(endedRun())

    expect(mockDispatchTrigger).toHaveBeenCalledTimes(1)
    expect(mockDispatchTrigger.mock.calls[0][0].workflowId).toBe("wf_b")
  })

  it("asks every listener, and stays owed when one could not be asked", async () => {
    mockFindMatching.mockReturnValue([
      { workflowId: "wf_b", nodeId: "n1", params: {} },
      { workflowId: "wf_c", nodeId: "n2", params: {} },
    ])
    mockDispatchTrigger.mockRejectedValueOnce(new Error("disk is full"))
    await expect(emitWorkflowCompletedFanout(endedRun())).rejects.toThrow("disk is full")
    expect(mockDispatchTrigger).toHaveBeenCalledTimes(2)
    expect(mockAppendEvent).not.toHaveBeenCalled()
  })

  it("does not take an index that is not loaded for one without listeners", async () => {
    mockEnsureIndex.mockRejectedValue(new Error("no runtime"))
    await expect(emitWorkflowCompletedFanout(endedRun())).rejects.toThrow("no runtime")
  })

  it.each([
    ["is paused", () => Promise.resolve({ kind: "ignored", reason: "paused" }), "paused"],
    [
      "is busy",
      () => Promise.reject(new WorkflowAdmissionError("workflow-concurrency-limit", "1 of 1 runs")),
      "workflow-concurrency-limit",
    ],
  ])("takes the no of a listener that %s, and says so in the run's log", async (_n, say, code) => {
    mockFindMatching.mockReturnValue([{ workflowId: "wf_b", nodeId: "n1", params: {} }])
    mockDispatchTrigger.mockImplementation(say)
    await emitWorkflowCompletedFanout(endedRun())
    expect(mockAppendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run_1",
        type: "run_log",
        payload: expect.objectContaining({ data: { workflowId: "wf_b", triggerId: "n1", code } }),
      })
    )
  })

  it("is done with a listener that ran for it and was cleared since", async () => {
    mockFindMatching.mockReturnValue([{ workflowId: "wf_b", nodeId: "n1", params: {} }])
    mockDispatchTrigger.mockRejectedValue(
      new WorkflowAdmissionError("invocation-history-deleted", "gone")
    )
    await emitWorkflowCompletedFanout(endedRun())
    expect(mockAppendEvent).not.toHaveBeenCalled()
  })
})

// X01: a task that listens for a finished workflow ran only after a scheduled one.
describe("the scheduled tasks that listen for the end of a workflow", () => {
  const run = (over: Record<string, unknown> = {}) => ({
    id: "run_1",
    workflowId: "wf_a",
    executionBinding: { invocationId: "inv" },
    triggeredBy: { source: "ui" },
    ...over,
  })
  const told = async () => {
    await new Promise((resolve) => setTimeout(resolve, 10))
    return mockRunCompleted.mock.calls.map(([event]) => event)
  }

  it.each([
    ["succeeded", "success"],
    ["failed", "failure"],
  ] as const)("hear once that a run %s, without its words", async (status, outcome) => {
    mockRun.mockReturnValue(run())
    mockSchedulesBehind.mockResolvedValue(["task-1"])
    await emitWorkflowCompletedFanout(endedRun({ status, output: "private words" }))
    expect(await told()).toEqual([
      {
        type: "workflow:completed",
        runId: "run_1",
        outcome,
        source: "workflow",
        cause: { rootExecutionId: "run_1", ancestors: ["task-1"] },
        data: { workflowId: "wf_a" },
      },
    ])
    expect(mockSchedulesBehind).toHaveBeenCalledWith({
      executionRunId: "execution:workflow:run_1",
    })
  })

  it("hear of a cancelled run", async () => {
    mockRun.mockReturnValue(run())
    await tellWorkflowRunEnded("run_1", "cancelled")
    expect(await told()).toEqual([expect.objectContaining({ outcome: "cancelled" })])
  })

  it.each([
    ["a run of a schedule, which the scheduler announces", { triggeredBy: { source: "schedule" } }],
    ["a draft run", { executionBinding: undefined }],
    ["a run of a part", { draftScope: { startStepId: "s" } }],
    ["a staging run", { executionBinding: { invocationId: "inv", environment: "staging" } }],
    ["a run a test called", { lineage: { rootRunId: "run_0", preview: true } }],
  ])("do not hear of %s", async (_name, over) => {
    mockRun.mockReturnValue(run(over))
    await tellWorkflowRunEnded("run_1", "success")
    expect(await told()).toEqual([])
  })

  it("do not hold up the workflows that wait for it", async () => {
    mockRun.mockRejectedValue(new Error("closed"))
    mockFindMatching.mockReturnValue([{ workflowId: "wf_b", nodeId: "n1", params: {} }])
    await emitWorkflowCompletedFanout(endedRun())
    expect(mockDispatchTrigger).toHaveBeenCalledTimes(1)
  })
})
