import { executeAiPrompt } from "./ai-prompt"
import { createStreamSink } from "../../runtime/stream-sink"
import { estimateCallCostUsd } from "@cognia/provider-core/providers/model-pricing"
import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"

const mockStartSpan = jest.fn(() => ({ spanId: "span1", traceId: "trace1" }))
const mockEndSpan = jest.fn()
jest.mock("@cognia/agent-trace/emitter", () => ({
  startSpan: (...args: unknown[]) => mockStartSpan(...(args as [])),
  endSpan: (...args: unknown[]) => mockEndSpan(...(args as [])),
}))

const mockRunRoutedPrompt = jest.fn()
const mockDefaultRoutedPromptDeps = jest.fn(async (_options: unknown) => ({ marker: "deps" }))
jest.mock("./ai-prompt-routed", () => ({
  runRoutedPrompt: (...args: unknown[]) => mockRunRoutedPrompt(...(args as [])),
  defaultRoutedPromptDeps: (options: unknown) => mockDefaultRoutedPromptDeps(options),
  workflowNodeLedger: jest.requireActual("./ai-prompt-routed").workflowNodeLedger,
}))

// Router + Fusion (ADR-0188 D27): off unless a case turns `agentsWorkflows` on.
const mockGateSettings: { current: unknown } = { current: null }
jest.mock("@/lib/router-fusion/gate/current-settings", () => ({
  currentRouterFusionGateSettings: async () => mockGateSettings.current,
}))
const mockBeginLedgeredUtilityCall = jest.fn()
jest.mock("@/lib/router-fusion/gate/load-engine", () => ({
  loadRouterFusionHost: async () => ({
    beginLedgeredUtilityCall: (...args: unknown[]) => mockBeginLedgeredUtilityCall(...args),
  }),
}))

const mockComplete = jest.fn()
const mockStream = jest.fn()
const mockCreateLlmClient = jest.fn(() => ({
  complete: mockComplete,
  stream: mockStream,
  getUsageSnapshot: () => ({ inputTokens: 7, outputTokens: 3, totalTokens: 10 }),
}))
jest.mock("@/lib/twin/distill/llm", () => ({
  // Keep the real extractJson — ./structured's parseStructured depends on it.
  ...jest.requireActual("@/lib/twin/distill/llm"),
  createLlmClient: (...args: unknown[]) => mockCreateLlmClient(...(args as [])),
}))

// The ledger behind it is exercised in run-budget-rail.test.ts.
const mockBudgetedLlmClient = jest.fn((client: unknown, ..._rest: unknown[]) => client)
jest.mock("@/lib/execution/run-budget-rail", () => ({
  budgetedLlmClient: (...args: [unknown, ...unknown[]]) => mockBudgetedLlmClient(...args),
}))

jest.mock("@cognia/provider-core/providers/model-pricing", () => ({
  estimateCallCostUsd: jest.fn(() => 0.0042),
}))

const injectTwinContextMock = jest.fn()
jest.mock("../shared/twin-injector", () => ({
  injectTwinContext: (...args: unknown[]) => injectTwinContextMock(...(args as [])),
}))

function makeCtx(
  params: Record<string, unknown>,
  extra: Partial<StepExecutionContext> = {}
): StepExecutionContext {
  return {
    runId: "run1",
    workflowId: "wf1",
    stepId: "n1",
    params,
    upstream: {},
    trigger: { kind: "trigger.manual", payload: {} } as StepExecutionContext["trigger"],
    signal: new AbortController().signal,
    log: jest.fn(),
    resolveSecret: jest.fn().mockResolvedValue(undefined),
    ...extra,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockGateSettings.current = null
  mockComplete.mockResolvedValue("real completion")
  injectTwinContextMock.mockResolvedValue({ systemPrompt: "", applied: false })
})

describe("executeAiPrompt — explicit mode", () => {
  it("falls back to the stub echo when credentials are missing", async () => {
    const ctx = makeCtx({ userPrompt: "hi" })
    const result = await executeAiPrompt(ctx)
    const output = result.output as { completion: string; stub: boolean }
    expect(output.stub).toBe(true)
    expect(output.completion).toBe("[ai.prompt stub] hi")
    expect(ctx.log).toHaveBeenCalledWith("warn", expect.stringContaining("stub"))
  })

  it("calls the LLM and reports usage + cost", async () => {
    const reportUsage = jest.fn()
    const ctx = makeCtx(
      { provider: "openai", model: "gpt-x", apiKey: "k", userPrompt: "hi" },
      { reportUsage }
    )
    const result = await executeAiPrompt(ctx)
    const output = result.output as { completion: string; stub: boolean; costUsd?: number }
    expect(output.completion).toBe("real completion")
    expect(output.stub).toBe(false)
    expect(output.costUsd).toBe(0.0042)
    expect(reportUsage).toHaveBeenCalledWith({
      inputTokens: 7,
      outputTokens: 3,
      totalTokens: 10,
      providerId: "openai",
      modelId: "gpt-x",
      costUsd: 0.0042,
    })
    expect(mockEndSpan).toHaveBeenCalledWith(
      "span1",
      expect.objectContaining({ responseModel: "gpt-x" })
    )
    // Every call reserves on the workflow run's tree ledger (ADR-0243 3B).
    expect(mockBudgetedLlmClient).toHaveBeenCalledWith(
      expect.anything(),
      `execution:workflow:${ctx.runId}`,
      { providerId: "openai", modelId: "gpt-x" }
    )
  })

  it("uses the same trimmed explicit model identity for execution, pricing and billing", async () => {
    const reportUsage = jest.fn()
    const ctx = makeCtx(
      { provider: " ollama ", model: " llama3.2 ", userPrompt: "hi" },
      { reportUsage }
    )
    const result = await executeAiPrompt(ctx)
    const ids = { providerId: "ollama", modelId: "llama3.2" }
    expect(mockCreateLlmClient).toHaveBeenCalledWith(
      expect.objectContaining({ provider: ids.providerId, model: ids.modelId })
    )
    expect(mockBudgetedLlmClient).toHaveBeenCalledWith(
      expect.anything(),
      `execution:workflow:${ctx.runId}`,
      ids
    )
    expect(estimateCallCostUsd).toHaveBeenCalledWith(expect.objectContaining(ids))
    expect(reportUsage).toHaveBeenCalledWith(expect.objectContaining(ids))
    expect(result.output).toMatchObject({
      provider: ids.providerId,
      model: ids.modelId,
      stub: false,
    })
    expect(mockStartSpan).toHaveBeenCalledWith(
      expect.objectContaining({ requestModel: ids.modelId })
    )
    expect(mockEndSpan).toHaveBeenCalledWith(
      "span1",
      expect.objectContaining({ responseModel: ids.modelId })
    )
  })

  it("reserves every call — the auto-fix retry included — on agentsWorkflows when the switch is on", async () => {
    mockGateSettings.current = {
      routerFusion: { enabled: true, surfaces: { agentsWorkflows: true } },
    }
    const booked: unknown[] = []
    mockBeginLedgeredUtilityCall.mockImplementation(async () => ({
      kind: "granted",
      handle: {
        runId: "r",
        maxOutputTokens: 512,
        succeeded: async (usage: unknown) => void booked.push(usage),
        failed: async () => {},
        unknown: async () => {},
      },
    }))
    mockComplete.mockResolvedValueOnce('{"a":1}').mockResolvedValueOnce('{"a":"x"}')
    const ctx = makeCtx(
      {
        provider: "openai",
        model: "gpt-x",
        apiKey: "k",
        userPrompt: "hi",
        responseFormat: "json",
        outputSchema: {
          type: "object",
          properties: { a: { type: "string" } },
          required: ["a"],
        },
      },
      { projectId: "ws-1" }
    )
    await executeAiPrompt(ctx)
    expect(mockBeginLedgeredUtilityCall).toHaveBeenCalledTimes(2)
    expect(mockBeginLedgeredUtilityCall).toHaveBeenCalledWith(
      expect.objectContaining({
        surface: "agentsWorkflows",
        origin: "workflow",
        featureId: "workflow:n1",
        providerId: "openai",
        modelId: "gpt-x",
        workspaceId: "ws-1",
      })
    )
    // No hidden SDK retries; the reserved output bound applies.
    expect(mockComplete).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ maxRetries: 0, maxTokens: 512 })
    )
    expect(booked).toHaveLength(2)
  })

  it("tells the step's billing row which calls Router + Fusion booked itself (F28)", async () => {
    mockGateSettings.current = {
      routerFusion: { enabled: true, surfaces: { agentsWorkflows: true } },
    }
    mockBeginLedgeredUtilityCall.mockImplementation(async () => ({
      kind: "granted",
      handle: {
        runId: "r",
        maxOutputTokens: 512,
        succeeded: async () => {},
        failed: async () => {},
        unknown: async () => {},
      },
    }))
    const snapshot = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
    mockCreateLlmClient.mockImplementationOnce(() => ({
      complete: jest.fn(async () => {
        snapshot.inputTokens += 100
        snapshot.outputTokens += 50
        snapshot.totalTokens += 150
        return "answer"
      }),
      stream: mockStream,
      getUsageSnapshot: () => ({ ...snapshot }),
    }))
    const reportUsage = jest.fn()
    const ctx = makeCtx(
      { provider: "openai", model: "gpt-x", apiKey: "k", userPrompt: "hi" },
      { reportUsage }
    )
    await executeAiPrompt(ctx)
    expect(reportUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        inputTokens: 100,
        outputTokens: 50,
        bookedElsewhere: expect.objectContaining({ inputTokens: 100, outputTokens: 50 }),
      })
    )
  })

  it("sends the explicit call untouched while the switch is off", async () => {
    const ctx = makeCtx({ provider: "openai", model: "gpt-x", apiKey: "k", userPrompt: "hi" })
    await executeAiPrompt(ctx)
    expect(mockBeginLedgeredUtilityCall).not.toHaveBeenCalled()
    expect(mockComplete.mock.calls[0][1]).not.toHaveProperty("maxRetries")
  })

  it("forwards explicit provider protocol metadata to the LLM client", async () => {
    const headers = { "HTTP-Referer": "https://cognia.local", "X-Title": "Cognia" }
    const ctx = makeCtx({
      provider: "openrouter",
      model: "openai/gpt-4.1-mini",
      apiKey: "k",
      baseURL: "https://openrouter.ai/api/v1",
      apiFlavor: "chat",
      headers,
      userPrompt: "hi",
    })

    await executeAiPrompt(ctx)

    expect(mockCreateLlmClient).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openrouter",
        model: "openai/gpt-4.1-mini",
        apiKey: "k",
        baseURL: "https://openrouter.ai/api/v1",
        apiFlavor: "chat",
        headers,
      })
    )
  })

  it("injects twin context into the system prompt for a twin-bound character", async () => {
    injectTwinContextMock.mockResolvedValue({ systemPrompt: "TWIN-WRAPPED", applied: true })
    const ctx = makeCtx({
      provider: "openai",
      model: "gpt-x",
      apiKey: "k",
      systemPrompt: "base",
      userPrompt: "hi",
      characterId: "char_1",
    })

    await executeAiPrompt(ctx)

    expect(injectTwinContextMock).toHaveBeenCalledWith(
      expect.objectContaining({
        characterId: "char_1",
        userPrompt: "hi",
        baseSystemPrompt: "base",
        source: "workflow:ai.prompt",
      })
    )
    // The twin context is MERGED with the node base (not replacing it), twin
    // context first and the node prompt last.
    expect(mockComplete).toHaveBeenCalledWith(
      "hi",
      expect.objectContaining({ system: "TWIN-WRAPPED\n\nbase" })
    )
  })

  it("gates twin context after local enrichment", async () => {
    injectTwinContextMock.mockResolvedValue({
      systemPrompt: "Private contact alice@example.com",
      applied: true,
    })
    const ctx = makeCtx(
      {
        provider: "openai",
        model: "gpt-x",
        apiKey: "k",
        userPrompt: "hi",
        characterId: "char_1",
        piiGate: "redact",
      },
      {
        securityContext: {
          piiEgressRequired: true,
          sourceTriggerKind: "trigger.connector.inbound",
        },
      }
    )

    const result = await executeAiPrompt(ctx)

    const sentSystem = mockComplete.mock.calls[0][1].system as string
    expect(sentSystem).not.toContain("alice@example.com")
    expect(result.output).toMatchObject({ piiRedacted: true })
  })

  it("preserves the node systemPrompt + JSON instruction when twin context applies in json mode", async () => {
    injectTwinContextMock.mockResolvedValue({ systemPrompt: "TWIN-WRAPPED", applied: true })
    mockComplete.mockResolvedValue('{"x": 1}')
    const ctx = makeCtx({
      provider: "openai",
      model: "gpt-x",
      apiKey: "k",
      systemPrompt: "node-base",
      userPrompt: "hi",
      characterId: "char_1",
      responseFormat: "json",
    })

    await executeAiPrompt(ctx)

    const sentSystem = mockComplete.mock.calls[0][1].system as string
    expect(sentSystem).toContain("TWIN-WRAPPED")
    expect(sentSystem).toContain("node-base")
    // The JSON-mode instruction survives the twin merge.
    expect(sentSystem).toContain("Respond with ONLY a single valid JSON value")
  })

  it("keeps the original system prompt when the injector does not apply", async () => {
    injectTwinContextMock.mockResolvedValue({ systemPrompt: "IGNORED", applied: false })
    const ctx = makeCtx({
      provider: "openai",
      model: "gpt-x",
      apiKey: "k",
      systemPrompt: "base",
      userPrompt: "hi",
      characterId: "char_1",
    })

    await executeAiPrompt(ctx)

    expect(mockComplete).toHaveBeenCalledWith("hi", expect.objectContaining({ system: "base" }))
  })

  it("does not consult the twin injector when no characterId is set", async () => {
    const ctx = makeCtx({ provider: "openai", model: "gpt-x", apiKey: "k", userPrompt: "hi" })
    await executeAiPrompt(ctx)
    expect(injectTwinContextMock).not.toHaveBeenCalled()
  })

  it("streams through ctx.emitStream when available", async () => {
    mockStream.mockImplementation(async function* () {
      yield "ab"
      yield "cd"
    })
    const emitStream = jest.fn()
    const ctx = makeCtx(
      { provider: "openai", model: "gpt-x", apiKey: "k", userPrompt: "hi" },
      { emitStream }
    )
    const result = await executeAiPrompt(ctx)
    expect((result.output as { completion: string }).completion).toBe("abcd")
    expect(emitStream.mock.calls.map((c) => c[0])).toEqual(["ab", "cd"])
    expect(mockComplete).not.toHaveBeenCalled()
  })

  it("parses structured output in json mode", async () => {
    mockComplete.mockResolvedValue('{"x": 1}')
    const ctx = makeCtx({
      provider: "openai",
      model: "gpt-x",
      apiKey: "k",
      userPrompt: "hi",
      responseFormat: "json",
    })
    const result = await executeAiPrompt(ctx)
    expect((result.output as { structured: unknown }).structured).toEqual({ x: 1 })
  })

  it("ends the span with error info when the call fails", async () => {
    mockComplete.mockRejectedValue(new Error("provider down"))
    const ctx = makeCtx({ provider: "openai", model: "gpt-x", apiKey: "k", userPrompt: "hi" })
    await expect(executeAiPrompt(ctx)).rejects.toThrow("provider down")
    expect(mockEndSpan).toHaveBeenCalledWith(
      "span1",
      expect.objectContaining({ errorMessage: "provider down" })
    )
  })
})

describe("executeAiPrompt — structured output contract (D3)", () => {
  const outputSchema = {
    type: "object",
    properties: { title: { type: "string" } },
    required: ["title"],
  }
  const schemaParams = {
    provider: "openai",
    model: "gpt-x",
    apiKey: "k",
    userPrompt: "hi",
    responseFormat: "json",
    outputSchema,
  }

  it("redacts private schema paths reconstructed by the repair prompt", async () => {
    const field = "alice@example.com"
    mockComplete
      .mockResolvedValueOnce("{}")
      .mockResolvedValueOnce(JSON.stringify({ [field]: "ok" }))
    const result = await executeAiPrompt(
      makeCtx({
        ...schemaParams,
        piiGate: "redact",
        outputSchema: {
          type: "object",
          properties: { [field]: { type: "string" } },
          required: [field],
        },
      })
    )
    expect(result.output).toMatchObject({ piiRedacted: true })
    expect(mockComplete).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(mockComplete.mock.calls)).not.toContain(field)
  })

  it("bakes the declared schema into the JSON instruction", async () => {
    mockComplete.mockResolvedValue('{"title":"ok"}')
    await executeAiPrompt(makeCtx(schemaParams))
    const sentSystem = mockComplete.mock.calls[0][1].system as string
    expect(sentSystem).toContain('"title"')
    expect(sentSystem).toContain("Respond with ONLY a single valid JSON value")
  })

  it("validates and stamps schemaValid on a conforming completion", async () => {
    mockComplete.mockResolvedValue('{"title":"ok"}')
    const result = await executeAiPrompt(makeCtx(schemaParams))
    const output = result.output as { structured: unknown; schemaValid?: boolean }
    expect(output.structured).toEqual({ title: "ok" })
    expect(output.schemaValid).toBe(true)
    expect(mockComplete).toHaveBeenCalledTimes(1)
  })

  it("auto-fix retries ONCE with the corrective re-prompt appended to the user prompt", async () => {
    mockComplete.mockResolvedValueOnce('{"nope": 1}').mockResolvedValueOnce('{"title":"fixed"}')
    const result = await executeAiPrompt(makeCtx(schemaParams))
    const output = result.output as { structured: unknown; schemaValid?: boolean }
    expect(output.structured).toEqual({ title: "fixed" })
    expect(output.schemaValid).toBe(true)
    expect(mockComplete).toHaveBeenCalledTimes(2)
    const retryPrompt = mockComplete.mock.calls[1][0] as string
    expect(retryPrompt).toContain("hi")
    expect(retryPrompt.length).toBeGreaterThan("hi".length)
  })

  it("throws after the failed auto-fix in fail mode (default), ending the span with the error", async () => {
    mockComplete.mockResolvedValue('{"nope": 1}')
    await expect(executeAiPrompt(makeCtx(schemaParams))).rejects.toThrow(
      /did not satisfy the required schema/
    )
    expect(mockComplete).toHaveBeenCalledTimes(2)
    expect(mockEndSpan).toHaveBeenCalledWith(
      "span1",
      expect.objectContaining({ errorType: "SchemaViolationError" })
    )
  })

  it("soft mode keeps the unvalidated value and stamps schemaValid:false + errors", async () => {
    mockComplete.mockResolvedValue('{"nope": 1}')
    const result = await executeAiPrompt(makeCtx({ ...schemaParams, onSchemaViolation: "soft" }))
    const output = result.output as {
      structured: unknown
      schemaValid?: boolean
      schemaErrors?: string[]
    }
    expect(output.structured).toEqual({ nope: 1 })
    expect(output.schemaValid).toBe(false)
    expect(output.schemaErrors?.length).toBeGreaterThan(0)
  })

  it("routed mode enforces the same contract and sums usage across the retry", async () => {
    mockRunRoutedPrompt
      .mockResolvedValueOnce({
        provider: "p1",
        model: "m1",
        completion: '{"nope": 1}',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        costUsd: 0.01,
        attempts: 1,
        routingReason: "r",
      })
      .mockResolvedValueOnce({
        provider: "p1",
        model: "m1",
        completion: '{"title":"fixed"}',
        usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
        costUsd: 0.02,
        attempts: 1,
        routingReason: "r",
      })
    const reportUsage = jest.fn()
    const result = await executeAiPrompt(
      makeCtx(
        {
          mode: "routed",
          modelAlias: "fast",
          userPrompt: "hi",
          responseFormat: "json",
          outputSchema,
        },
        { reportUsage }
      )
    )
    const output = result.output as { structured: unknown; schemaValid?: boolean }
    expect(output.structured).toEqual({ title: "fixed" })
    expect(output.schemaValid).toBe(true)
    expect(output).toMatchObject({
      attempts: 2,
      costUsd: expect.closeTo(0.03),
      usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 },
    })
    expect(mockRunRoutedPrompt).toHaveBeenCalledTimes(2)
    expect(reportUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        inputTokens: 30,
        outputTokens: 10,
        totalTokens: 40,
        costUsd: expect.closeTo(0.03),
      })
    )
  })

  it("publishes only the accepted JSON and reads explicit usage cumulatively", async () => {
    const emitStream = jest.fn()
    const reportUsage = jest.fn()
    mockStream
      .mockImplementationOnce(async function* () {
        yield '{"nope":1}'
      })
      .mockImplementationOnce(async function* () {
        yield '{"title":'
        yield '"fixed"}'
      })
    const result = await executeAiPrompt(makeCtx(schemaParams, { emitStream, reportUsage }))
    expect(emitStream.mock.calls).toEqual([['{"title":"fixed"}']])
    expect(result.output).toMatchObject({
      completion: '{"title":"fixed"}',
      attempts: 2,
      usage: { totalTokens: 10 },
    })
    expect(reportUsage).toHaveBeenCalledTimes(1)
    expect(reportUsage).toHaveBeenCalledWith(expect.objectContaining({ totalTokens: 10 }))
  })

  it("writes one parseable routed result to the step sink after a fenced repair", async () => {
    const chunks: string[] = []
    const sink = createStreamSink({
      stepId: "n1",
      logger: { stepStream: async (_, delta) => chunks.push(delta) },
      maxBufferChars: 1,
    })
    const reportUsage = jest.fn()
    const ctx = makeCtx({ ...schemaParams, mode: "routed" }, { emitStream: sink.push, reportUsage })
    for (const [completion, costUsd] of [
      ['{"nope":1}', 0.01],
      ['```json\n{"title":"fixed"}\n```', undefined],
    ] as const) {
      mockRunRoutedPrompt.mockImplementationOnce(async (input) => {
        input.onDelta(completion)
        return {
          provider: "p1",
          model: "m1",
          completion,
          usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
          attempts: 1,
          costUsd,
        }
      })
    }
    const result = await executeAiPrompt(ctx)
    sink.final()
    expect(chunks).toEqual(['{"title":"fixed"}'])
    expect(result.output).toMatchObject({
      completion: chunks.join(""),
      structured: JSON.parse(chunks.join("")),
      attempts: 2,
      usage: { totalTokens: 24 },
    })
    expect(reportUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        costKnown: false,
        costUsd: undefined,
        totalTokens: 24,
      })
    )
  })

  it("keeps an explicit answer and its tokens if local pricing throws", async () => {
    const reportUsage = jest.fn()
    jest.mocked(estimateCallCostUsd).mockImplementationOnce(() => {
      throw new Error("local price error")
    })
    mockComplete.mockResolvedValueOnce('{"title":"ok"}')
    const result = await executeAiPrompt(makeCtx(schemaParams, { reportUsage }))
    expect(result.output).toMatchObject({
      completion: '{"title":"ok"}',
      usage: { totalTokens: 10 },
    })
    expect(reportUsage).toHaveBeenCalledWith(
      expect.objectContaining({ costUsd: undefined, totalTokens: 10 })
    )
    expect(mockComplete).toHaveBeenCalledTimes(1)
  })

  it("retains explicit usage after a rejected correction without publishing invalid JSON", async () => {
    const reportUsage = jest.fn()
    const emitStream = jest.fn()
    mockStream.mockImplementation(async function* () {
      yield '{"wrong":1}'
    })
    await expect(
      executeAiPrompt(makeCtx(schemaParams, { reportUsage, emitStream }))
    ).rejects.toMatchObject({ name: "SchemaViolationError" })
    expect(emitStream).not.toHaveBeenCalled()
    expect(reportUsage).toHaveBeenCalledTimes(1)
    expect(reportUsage).toHaveBeenCalledWith(expect.objectContaining({ totalTokens: 10 }))
  })

  it("reports what a first reply spent before it broke off", async () => {
    const reportUsage = jest.fn()
    mockStream.mockImplementation(async function* () {
      yield '{"ti'
      throw new Error("finish reason: length")
    })
    await expect(
      executeAiPrompt(makeCtx(schemaParams, { reportUsage, emitStream: jest.fn() }))
    ).rejects.toThrow("finish reason: length")
    expect(reportUsage).toHaveBeenCalledTimes(1)
    expect(reportUsage).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: "openai", modelId: "gpt-x", totalTokens: 10 })
    )
  })

  it("adds the routed attempts that broke off to the one that answered, or to none", async () => {
    const reportUsage = jest.fn()
    const spend = (provider: string, costUsd?: number) => ({
      provider,
      model: `${provider}-m`,
      usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
      costUsd,
    })
    mockRunRoutedPrompt.mockImplementationOnce(async (input) => {
      input.onUnanswered(spend("p1", 0.5))
      return { ...spend("p2", 0.25), attempts: 2, completion: "hi", routingReason: "" }
    })
    const params = { mode: "routed", modelAlias: "fast", userPrompt: "hi" }
    await executeAiPrompt(makeCtx(params, { reportUsage }))
    expect(reportUsage).toHaveBeenLastCalledWith(
      expect.objectContaining({ providerId: "p2", totalTokens: 24, costUsd: 0.75 })
    )

    mockRunRoutedPrompt.mockImplementationOnce(async (input) => {
      input.onUnanswered(spend("p1"))
      throw new Error("all providers failed")
    })
    await expect(executeAiPrompt(makeCtx(params, { reportUsage }))).rejects.toThrow("all providers")
    expect(reportUsage).toHaveBeenCalledTimes(2)
    expect(reportUsage).toHaveBeenLastCalledWith(
      expect.objectContaining({ providerId: "p1", totalTokens: 12, costKnown: false })
    )
  })

  it("settles routed usage and ledger deductions once even when both attempts are invalid", async () => {
    const reportUsage = jest.fn()
    const emitStream = jest.fn()
    const badReply = {
      provider: "p1",
      model: "m1",
      attempts: 1,
      completion: '{"wrong":1}',
      usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12, cacheReadTokens: 3 },
      ledgerBookedUsage: { inputTokens: 8, outputTokens: 1, cacheReadTokens: 2 },
    }
    mockRunRoutedPrompt.mockResolvedValueOnce(badReply).mockResolvedValueOnce(badReply)
    const ctx = makeCtx({ ...schemaParams, mode: "routed" }, { reportUsage, emitStream })
    await expect(executeAiPrompt(ctx)).rejects.toMatchObject({ name: "SchemaViolationError" })
    expect(reportUsage).toHaveBeenCalledTimes(1)
    expect(reportUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        totalTokens: 24,
        cacheReadTokens: 6,
        bookedElsewhere: expect.objectContaining({
          inputTokens: 16,
          outputTokens: 2,
          cacheReadTokens: 4,
        }),
      })
    )
    expect(emitStream).not.toHaveBeenCalled()
  })

  it("passes the step signal and stops before issuing a repair without losing usage", async () => {
    const controller = new AbortController()
    const reportUsage = jest.fn()
    const emitStream = jest.fn()
    mockRunRoutedPrompt.mockImplementationOnce(async (input) => {
      input.onDelta('{"wrong":1}')
      controller.abort(new Error("stop before repair"))
      return {
        provider: "p1",
        model: "m1",
        attempts: 1,
        completion: '{"wrong":1}',
        usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
      }
    })
    const ctx = makeCtx(
      { ...schemaParams, mode: "routed" },
      { signal: controller.signal, reportUsage, emitStream }
    )
    await expect(executeAiPrompt(ctx)).rejects.toThrow("stop before repair")
    expect(mockRunRoutedPrompt).toHaveBeenCalledTimes(1)
    expect(mockRunRoutedPrompt.mock.calls[0][0].signal).toBe(controller.signal)
    expect(emitStream).not.toHaveBeenCalled()
    expect(reportUsage).toHaveBeenCalledTimes(1)
    expect(reportUsage).toHaveBeenCalledWith(expect.objectContaining({ totalTokens: 12 }))
  })

  it("does not start routing for a stopped step", async () => {
    const controller = new AbortController()
    controller.abort(new Error("already stopped"))
    const ctx = makeCtx({ ...schemaParams, mode: "routed" }, { signal: controller.signal })
    await expect(executeAiPrompt(ctx)).rejects.toThrow("already stopped")
    expect(mockDefaultRoutedPromptDeps).not.toHaveBeenCalled()
    expect(mockRunRoutedPrompt).not.toHaveBeenCalled()
  })

  it("the credential-less stub never enforces the schema (no model to auto-fix)", async () => {
    const result = await executeAiPrompt(
      makeCtx({ userPrompt: "hi", responseFormat: "json", outputSchema })
    )
    const output = result.output as { stub: boolean; schemaValid?: boolean }
    expect(output.stub).toBe(true)
    expect(output.schemaValid).toBe(false)
    expect(mockComplete).not.toHaveBeenCalled()
  })

  it("a bare jsonSchema string stays a hint only — no validation fields", async () => {
    mockComplete.mockResolvedValue('{"anything": true}')
    const result = await executeAiPrompt(
      makeCtx({
        provider: "openai",
        model: "gpt-x",
        apiKey: "k",
        userPrompt: "hi",
        responseFormat: "json",
        jsonSchema: '{ "title": "string" }',
      })
    )
    const output = result.output as Record<string, unknown>
    expect(output.structured).toEqual({ anything: true })
    expect("schemaValid" in output).toBe(false)
    expect(mockComplete).toHaveBeenCalledTimes(1)
  })
})

describe("executeAiPrompt — PII gate", () => {
  it("blocks PII prompts before any call when piiGate=block", async () => {
    const ctx = makeCtx({
      provider: "openai",
      model: "gpt-x",
      apiKey: "k",
      userPrompt: "email me at bob@example.com",
      piiGate: "block",
    })
    await expect(executeAiPrompt(ctx)).rejects.toMatchObject({
      code: "pii_blocked",
      retryable: false,
    })
    expect(mockCreateLlmClient).not.toHaveBeenCalled()
    expect(mockRunRoutedPrompt).not.toHaveBeenCalled()
  })

  it("redacts the prompt and flags the output when piiGate=redact", async () => {
    const ctx = makeCtx({
      provider: "openai",
      model: "gpt-x",
      apiKey: "k",
      userPrompt: "email me at bob@example.com",
      piiGate: "redact",
    })
    const result = await executeAiPrompt(ctx)
    expect((result.output as { piiRedacted?: boolean }).piiRedacted).toBe(true)
    const sentPrompt = mockComplete.mock.calls[0][0] as string
    expect(sentPrompt).not.toContain("bob@example.com")
  })
})

describe("executeAiPrompt — routed mode", () => {
  it("delegates to runRoutedPrompt and reports routed usage", async () => {
    mockRunRoutedPrompt.mockResolvedValue({
      provider: "p2",
      model: "m2",
      completion: "routed text",
      usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
      costUsd: 0.01,
      attempts: 2,
      routingReason: "alias fast",
    })
    const reportUsage = jest.fn()
    const ctx = makeCtx({ mode: "routed", modelAlias: "fast", userPrompt: "hi" }, { reportUsage })
    const result = await executeAiPrompt(ctx)
    const output = result.output as Record<string, unknown>
    expect(output.completion).toBe("routed text")
    expect(output.provider).toBe("p2")
    expect(output.attempts).toBe(2)
    expect(output.routingReason).toBe("alias fast")
    expect(reportUsage).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: "p2", modelId: "m2", costUsd: 0.01 })
    )
    // The routed call received the gated prompt + delegated logger.
    expect(mockRunRoutedPrompt).toHaveBeenCalledWith(
      expect.objectContaining({ modelAlias: "fast", userPrompt: "hi" }),
      { marker: "deps" }
    )
    // Every candidate attempt is ledgered as this node's work.
    expect(mockDefaultRoutedPromptDeps).toHaveBeenCalledWith({
      ledger: {
        surface: "agentsWorkflows",
        origin: "workflow",
        featureId: "workflow:n1",
        workspaceId: null,
      },
      // And every candidate's model call reserves on the run tree's budget ledger.
      executionRunId: `execution:workflow:${ctx.runId}`,
    })
  })

  it("fails the span and rethrows when routing fails", async () => {
    mockRunRoutedPrompt.mockRejectedValue(new Error("no usable provider"))
    const ctx = makeCtx({ mode: "routed", modelAlias: "fast", userPrompt: "hi" })
    await expect(executeAiPrompt(ctx)).rejects.toThrow("no usable provider")
    expect(mockEndSpan).toHaveBeenCalledWith(
      "span1",
      expect.objectContaining({ errorMessage: "no usable provider" })
    )
  })

  it("parses routed structured output in json mode", async () => {
    mockRunRoutedPrompt.mockResolvedValue({
      provider: "p1",
      model: "m1",
      completion: '```json\n{"ok":true}\n```',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      attempts: 1,
      routingReason: "r",
    })
    const ctx = makeCtx({
      mode: "routed",
      modelAlias: "fast",
      userPrompt: "hi",
      responseFormat: "json",
    })
    const result = await executeAiPrompt(ctx)
    expect((result.output as { structured: unknown }).structured).toEqual({ ok: true })
  })

  it("calls a keyless local provider (ollama) instead of returning the stub echo", async () => {
    mockComplete.mockResolvedValueOnce("local reply")
    const result = await executeAiPrompt(
      makeCtx({ provider: "ollama", model: "llama3.2", userPrompt: "hello" })
    )
    expect(mockCreateLlmClient).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "ollama", model: "llama3.2" })
    )
    expect(result.output).toMatchObject({ completion: "local reply", stub: false })
  })
})
