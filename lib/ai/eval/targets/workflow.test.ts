jest.mock("@/lib/execution/personal-visibility", () => ({
  preparePersonalHistory: async (_sessionId: unknown, messages: readonly { id: string }[]) => {
    const { withholdForReaders } =
      await import("@cognia/plugin-contract/types/execution/personal-visibility")
    return withholdForReaders(messages, [])
  },
  preparePersonalDerivedHistory: async (
    _sessionId: unknown,
    messages: readonly { id: string }[],
    source: { sessionId?: string } = {}
  ) => {
    const { withholdForReaders } =
      await import("@cognia/plugin-contract/types/execution/personal-visibility")
    return withholdForReaders(
      source.sessionId === "private-source"
        ? messages.map((m) => ({
            ...m,
            metadata: {
              personalMarks: [{ person: { kind: "local-person" }, source: "read", markedAt: 1 }],
            },
          }))
        : messages,
      []
    )
  },
}))
import { createWorkflowTarget } from "./workflow"
import type { AgentTraceSpan } from "@cognia/plugin-contract/types/agent-trace/span"
import type { EvalCase } from "@cognia/plugin-contract/types/eval/eval"

function span(over: Partial<AgentTraceSpan>): AgentTraceSpan {
  return {
    id: "s",
    traceId: "t",
    sessionId: "x",
    operationName: "chat",
    startTime: 1,
    surface: "workflow",
    providerName: "cognia.workflow",
    ...over,
  } as AgentTraceSpan
}

function caseRow(over: Partial<EvalCase>): EvalCase {
  return {
    id: "c1",
    datasetId: "d",
    input: "go",
    capability: "workflow",
    source: "handwritten",
    createdAt: 0,
    updatedAt: 0,
    ...over,
  }
}

describe("createWorkflowTarget", () => {
  it("requires trace evidence when the task explicitly forbids tool calls", async () => {
    const target = createWorkflowTarget(
      { label: "w", workflowId: "wf" },
      {
        runWorkflow: async ({ traceId }) => ({
          runId: "r",
          traceId,
          status: "succeeded",
          output: "ok",
        }),
        fetchSpansByTrace: async () => [],
      }
    )
    await expect(target.run(caseRow({ reference: { expectedTools: [] } }))).resolves.toMatchObject({
      executionStatus: "failed",
      evidenceWithheld: true,
      error: expect.stringMatching(/trace/i),
    })
  })
  it("withholds private workflow output and trace tool labels before model judging", async () => {
    const target = createWorkflowTarget(
      { label: "w", workflowId: "wf" },
      {
        runWorkflow: async ({ traceId }) => ({
          runId: "r",
          status: "succeeded",
          output: "PRIVATE RESULT",
          traceId,
        }),
        fetchSpansByTrace: async () => [
          span({
            sessionId: "private-source",
            operationName: "execute_tool",
            toolName: "PrivateTool",
            metadata: { args: { value: "PRIVATE ARG" } },
          }),
        ],
      }
    )
    const sample = await target.run(caseRow({}))
    expect(sample.output).toContain("[Withheld: personal content of")
    expect(JSON.stringify(sample)).not.toMatch(/PRIVATE|PrivateTool/)
  })
  it("passes inputVars as the trigger payload and stringifies object output", async () => {
    const runWorkflow = jest.fn(
      async (input: { workflowId: string; payload: Record<string, unknown>; traceId: string }) => ({
        runId: "r",
        status: "succeeded",
        output: { result: 42 } as unknown,
        traceId: input.traceId,
      })
    )
    const target = createWorkflowTarget(
      { label: "wf-x", workflowId: "wf1" },
      { runWorkflow, fetchSpansByTrace: async () => [span({})] }
    )
    const sample = await target.run(caseRow({ inputVars: { a: 1 } }))
    expect(runWorkflow.mock.calls[0][0].payload).toEqual({ a: 1 })
    expect(sample.output).toBe('{"result":42}')
    expect(sample.degraded).toBe(false)
  })

  it("falls back to { input } when no inputVars and keeps string output", async () => {
    const runWorkflow = jest.fn(
      async (input: { workflowId: string; payload: Record<string, unknown>; traceId: string }) => ({
        runId: "r",
        status: "succeeded",
        output: "plain text" as unknown,
        traceId: input.traceId,
      })
    )
    const target = createWorkflowTarget(
      { label: "wf", workflowId: "wf1" },
      { runWorkflow, fetchSpansByTrace: async () => [span({})] }
    )
    const sample = await target.run(caseRow({ input: "hello" }))
    expect(runWorkflow.mock.calls[0][0].payload).toEqual({ input: "hello" })
    expect(sample.output).toBe("plain text")
  })

  it("threads timeoutMs + abort signal and treats undefined output as empty", async () => {
    const runWorkflow = jest.fn(
      async (input: {
        workflowId: string
        payload: Record<string, unknown>
        traceId: string
        timeoutMs?: number
        signal?: AbortSignal
      }) => ({
        runId: "r",
        status: "succeeded",
        output: undefined as unknown,
        traceId: input.traceId,
      })
    )
    const target = createWorkflowTarget(
      { label: "wf", workflowId: "wf1", timeoutMs: 4000 },
      { runWorkflow, fetchSpansByTrace: async () => [span({})] }
    )
    const ac = new AbortController()
    const sample = await target.run(caseRow({ input: "hello" }), ac.signal)
    expect(runWorkflow.mock.calls[0][0].timeoutMs).toBe(4000)
    expect(runWorkflow.mock.calls[0][0].signal).toBeInstanceOf(AbortSignal)
    expect(runWorkflow.mock.calls[0][0].signal?.aborted).toBe(false)
    expect(sample.executionStatus).toBe("completed")
    expect(sample.output).toBe("")
  })
})

it.each([
  ["failed", "failed"],
  ["waiting", "blocked"],
  ["running", "interrupted"],
  ["cancelled", "cancelled"],
  ["succeeded", "completed"],
])("records workflow state %s", async (status, expected) => {
  const target = createWorkflowTarget(
    { label: "w", workflowId: "w" },
    {
      runWorkflow: async ({ traceId }) => ({ runId: "w", traceId, status }),
      fetchSpansByTrace: async () => [span({})],
    }
  )
  expect(await target.run(caseRow({}))).toMatchObject({ executionStatus: expected })
})

it("bounds hung workflow calls and signals the runtime", async () => {
  let signal: AbortSignal | undefined
  const target = createWorkflowTarget(
    { label: "w", workflowId: "w", timeoutMs: 20 },
    {
      runWorkflow: async (input) => {
        signal = input.signal
        return new Promise(() => {})
      },
      fetchSpansByTrace: async () => [],
    }
  )
  const result = await target.run(caseRow({}))
  expect(result.executionStatus).toBe("timed_out")
  expect(signal?.aborted).toBe(true)
  expect(result.latencyMs).toBeGreaterThan(0)
}, 1000)

it("propagates parent cancellation through a configured deadline", async () => {
  const parent = new AbortController()
  let signal: AbortSignal | undefined
  const target = createWorkflowTarget(
    { label: "w", workflowId: "w", timeoutMs: 4000 },
    {
      runWorkflow: async (input) => {
        signal = input.signal
        parent.abort()
        return new Promise(() => {})
      },
      fetchSpansByTrace: async () => [],
    }
  )
  expect((await target.run(caseRow({}), parent.signal)).executionStatus).toBe("cancelled")
  expect(signal?.aborted).toBe(true)
})

it("blocks unsupported attachments before executing a workflow", async () => {
  const runWorkflow = jest.fn()
  const target = createWorkflowTarget(
    { label: "w", workflowId: "w" },
    { runWorkflow, fetchSpansByTrace: async () => [] }
  )
  const result = await target.run(
    caseRow({
      contentParts: [
        { type: "asset", assetId: "local", mediaType: "image/png", privacy: "local-only" },
      ],
    })
  )
  expect(runWorkflow).not.toHaveBeenCalled()
  expect(result).toMatchObject({
    executionStatus: "blocked",
    error: expect.stringMatching(/asset/),
  })
})
it("limits trace collection to the workflow deadline and reports its own elapsed time", async () => {
  const target = createWorkflowTarget(
    { label: "w", workflowId: "w", timeoutMs: 20 },
    {
      runWorkflow: async ({ traceId }) => ({
        runId: "w",
        traceId,
        status: "succeeded",
        output: "ok",
      }),
      fetchSpansByTrace: () => new Promise((resolve) => setTimeout(() => resolve([]), 90)),
    }
  )
  const result = await target.run(caseRow({}))
  expect(result.executionStatus).toBe("timed_out")
  expect(result.traceCollectionMs).toBeGreaterThan(0)
}, 1000)

it("retains settled trace usage when workflow execution rejects before the deadline", async () => {
  const target = createWorkflowTarget(
    { label: "w", workflowId: "w", timeoutMs: 4000 },
    {
      runWorkflow: async () => {
        throw new Error("runtime stopped")
      },
      fetchSpansByTrace: async () => [
        span({
          usage: { inputTokens: 12, outputTokens: 4, cacheReadTokens: 0, cacheCreationTokens: 0 },
          costUsdEstimate: 0.4,
        }),
      ],
    }
  )
  expect(await target.run(caseRow({}))).toMatchObject({
    executionStatus: "failed",
    error: "runtime stopped",
    usage: expect.objectContaining({ inputTokens: 12, outputTokens: 4 }),
    costUsd: 0.4,
    metricAvailability: { cost: "partial" },
  })
})
