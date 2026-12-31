import type { TriggerEvent } from "@cognia/plugin-contract/types/workflow/visual"
import {
  chainDepthOf,
  emitWorkflowCompletedFanout,
  tellWorkflowRunEnded,
  MAX_WORKFLOW_CHAIN_DEPTH,
} from "./workflow-completion-fanout"

const mockFindMatching = jest.fn()
jest.mock("./trigger-subscriptions", () => ({
  findMatchingWorkflows: (...args: unknown[]) => mockFindMatching(...args),
}))

const mockDispatchTrigger = jest.fn()
jest.mock("./trigger-bridge", () => ({
  dispatchTrigger: (...args: unknown[]) => mockDispatchTrigger(...args),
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

function manualTrigger(): TriggerEvent {
  return {
    workflowId: "wf_a",
    kind: "trigger.manual",
    payload: {},
    originAt: 0,
  }
}

function chainedTrigger(chainDepth: number): TriggerEvent {
  return {
    workflowId: "wf_a",
    kind: "trigger.workflow.completed",
    payload: { workflowId: "wf_prev", runId: "r_prev", status: "succeeded", chainDepth },
    originAt: 0,
  }
}

beforeEach(() => {
  mockBotCompletion.mockClear()
  mockRun.mockReset()
  mockRunCompleted.mockReset().mockResolvedValue(undefined)
  mockSchedulesBehind.mockReset().mockResolvedValue([])
  mockFindMatching.mockReset().mockReturnValue([])
  mockDispatchTrigger.mockReset().mockResolvedValue(undefined)
})

describe("chainDepthOf", () => {
  it("returns 0 for organic (non-chained) triggers", () => {
    expect(chainDepthOf(manualTrigger())).toBe(0)
  })

  it("reads the depth off a chained trigger payload", () => {
    expect(chainDepthOf(chainedTrigger(3))).toBe(3)
  })

  it("collapses garbage depths to 0", () => {
    const t = chainedTrigger(0)
    ;(t.payload as { chainDepth: unknown }).chainDepth = "nope"
    expect(chainDepthOf(t)).toBe(0)
    ;(t.payload as { chainDepth: unknown }).chainDepth = -5
    expect(chainDepthOf(t)).toBe(0)
  })
})

describe("emitWorkflowCompletedFanout", () => {
  const base = {
    workflow: { id: "wf_a", name: "A" },
    runId: "run_1",
    status: "succeeded" as const,
    output: { summary: "done" },
    trigger: manualTrigger(),
  }

  it("preserves Bot lineage through an ordinary workflow completion chain", async () => {
    const botProvenance = {
      selfProduced: true,
      depth: 2,
      producedByInstallationId: "boti",
      producedByRunId: "brun",
    }
    mockFindMatching.mockReturnValue([{ workflowId: "wf_b", nodeId: "start", params: {} }])
    await emitWorkflowCompletedFanout({
      ...base,
      botProvenance,
      securityContext: {
        sourceTriggerKind: "trigger.manual",
        piiEgressRequired: true,
        permissionCeiling: { permissionMode: "plan" },
        botProvenance,
      },
    })
    const chained = mockDispatchTrigger.mock.calls[0][0] as TriggerEvent
    expect(chained.payload).toMatchObject({
      botProvenance,
      securityContext: { permissionCeiling: { permissionMode: "plan" } },
    })
    mockFindMatching.mockReturnValue([])
    await emitWorkflowCompletedFanout({
      ...base,
      workflow: { id: "wf_b", name: "B" },
      runId: "r2",
      trigger: chained,
    })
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

    await emitWorkflowCompletedFanout(base)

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

    await emitWorkflowCompletedFanout({
      ...base,
      status: "failed",
      output: undefined,
      error: { message: "boom", nodeId: "n9" },
    })

    const [event] = mockDispatchTrigger.mock.calls[0]
    expect(event.payload).toMatchObject({
      status: "failed",
      error: { message: "boom", nodeId: "n9" },
    })
    expect("output" in event.payload).toBe(false)
  })

  it("increments the inherited chain depth", async () => {
    mockFindMatching.mockReturnValue([{ workflowId: "wf_b", nodeId: "n1", params: {} }])

    await emitWorkflowCompletedFanout({ ...base, trigger: chainedTrigger(2) })

    const [event] = mockDispatchTrigger.mock.calls[0]
    expect(event.payload.chainDepth).toBe(3)
  })

  it("stops fanning out past the chain depth cap", async () => {
    mockFindMatching.mockReturnValue([{ workflowId: "wf_b", nodeId: "n1", params: {} }])

    await emitWorkflowCompletedFanout({
      ...base,
      trigger: chainedTrigger(MAX_WORKFLOW_CHAIN_DEPTH),
    })

    expect(mockFindMatching).not.toHaveBeenCalled()
    expect(mockDispatchTrigger).not.toHaveBeenCalled()
  })

  it("rejects a self-trigger match even when the node's filter is unscoped", async () => {
    mockFindMatching.mockReturnValue([
      { workflowId: "wf_a", nodeId: "n_self", params: {} },
      { workflowId: "wf_b", nodeId: "n1", params: {} },
    ])

    await emitWorkflowCompletedFanout(base)

    expect(mockDispatchTrigger).toHaveBeenCalledTimes(1)
    expect(mockDispatchTrigger.mock.calls[0][0].workflowId).toBe("wf_b")
  })

  it("isolates per-match dispatch failures", async () => {
    mockFindMatching.mockReturnValue([
      { workflowId: "wf_b", nodeId: "n1", params: {} },
      { workflowId: "wf_c", nodeId: "n2", params: {} },
    ])
    mockDispatchTrigger
      .mockRejectedValueOnce(new Error("target exploded"))
      .mockResolvedValueOnce(undefined)

    await expect(emitWorkflowCompletedFanout(base)).resolves.toBeUndefined()
    expect(mockDispatchTrigger).toHaveBeenCalledTimes(2)
  })

  it("never throws when the runtime is unavailable", async () => {
    mockFindMatching.mockImplementation(() => {
      throw new Error("no runtime")
    })
    await expect(emitWorkflowCompletedFanout(base)).resolves.toBeUndefined()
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
  const finished = {
    workflow: { id: "wf_a", name: "A" },
    runId: "run_1",
    trigger: manualTrigger(),
  }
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
    await emitWorkflowCompletedFanout({ ...finished, status, output: "private words" })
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
  ])("do not hear of %s", async (_name, over) => {
    mockRun.mockReturnValue(run(over))
    await tellWorkflowRunEnded("run_1", "success")
    expect(await told()).toEqual([])
  })

  it("do not hold up the workflows that wait for it", async () => {
    mockRun.mockRejectedValue(new Error("closed"))
    mockFindMatching.mockReturnValue([{ workflowId: "wf_b", nodeId: "n1", params: {} }])
    await emitWorkflowCompletedFanout({ ...finished, status: "succeeded" })
    expect(mockDispatchTrigger).toHaveBeenCalledTimes(1)
  })
})
