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
import type { AgentTraceSpan } from "@cognia/plugin-contract/types/agent-trace/span"
import type { EvalCase } from "@cognia/plugin-contract/types/eval/eval"
import {
  assembleSampleFromSpans,
  createChatTarget,
  defaultChatTargetDeps,
  personalEvalSampleForRun,
} from "./chat"

it("keeps source visibility when a child sample outlives its transient source", async () => {
  const sample = assembleSampleFromSpans(
    [
      span({
        operationName: "execute_tool",
        toolName: "PrivateTool",
        metadata: { args: { secret: "PRIVATE ARG" }, retrievedChunks: [{ text: "PRIVATE CHUNK" }] },
      }),
    ],
    { output: "PRIVATE OUTPUT" }
  )
  sample.retrievedChunks = [{ text: "PRIVATE CHUNK" }]
  sample.error = "PRIVATE ERROR"
  const filtered = await personalEvalSampleForRun(sample, undefined, [
    { sessionId: "private-source" },
  ])
  expect(filtered.output).toContain("[Withheld: personal content of")
  expect(filtered.evidenceWithheld).toBe(true)
  expect(JSON.stringify(filtered)).not.toMatch(/PRIVATE|PrivateTool/)
  expect(await personalEvalSampleForRun(filtered)).toEqual(filtered)
  const publicSample = assembleSampleFromSpans([], { output: "public output" })
  const publicResult = await personalEvalSampleForRun(publicSample, undefined, [
    { sessionId: "public-source" },
  ])
  expect(publicResult.output).toBe("public output")
  expect((await personalEvalSampleForRun(publicResult)).output).toBe("public output")
})

function span(overrides: Partial<AgentTraceSpan>): AgentTraceSpan {
  const id = overrides.id ?? "sp_" + Math.random().toString(36).slice(2)
  return {
    id,
    traceId: "tr1",
    spanId: overrides.spanId ?? id,
    startTime: 0,
    operationName: "chat",
    providerName: "anthropic",
    sessionId: "ses1",
    surface: "chat",
    ...overrides,
  }
}

function makeCase(input = "do x", history?: EvalCase["history"]): EvalCase {
  return {
    id: "c1",
    datasetId: "d1",
    input,
    capability: "chat.tool-use",
    source: "handwritten",
    createdAt: 0,
    updatedAt: 0,
    ...(history ? { history } : {}),
  }
}

describe("assembleSampleFromSpans", () => {
  it("marks absent accounting unavailable instead of measured zero", () => {
    const sample = assembleSampleFromSpans([], { output: "done" })
    expect(sample.metricAvailability).toEqual({
      usage: "unavailable",
      cost: "unavailable",
      latency: "unavailable",
      steps: "unavailable",
    })
  })

  it("counts repeated span rows once and excludes explicitly inclusive aggregate accounting", () => {
    const root = span({
      id: "root",
      spanId: "root",
      metadata: { accountingScope: "aggregate", role: "squad-run" },
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0 },
      costUsdEstimate: 0.02,
    })
    const child = span({
      id: "child",
      spanId: "child",
      parentSpanId: "root",
      metadata: { accountingScope: "call" },
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0 },
      costUsdEstimate: 0.02,
    })
    const sample = assembleSampleFromSpans([root, child, child], { output: "done" })
    expect(sample.usage.inputTokens).toBe(10)
    expect(sample.costUsd).toBe(0.02)
    const mirrored = assembleSampleFromSpans(
      [
        { ...root, metadata: {} },
        { ...child, metadata: { accountingParentSpanId: "root" } },
      ],
      { output: "done" }
    )
    expect(mirrored.usage.inputTokens).toBe(10)
    expect(mirrored.costUsd).toBe(0.02)
    expect(mirrored.metricAvailability).toMatchObject({ usage: "known", cost: "estimated" })
  })

  it("keeps partial call measurements as lower bounds with explicit availability", () => {
    const sample = assembleSampleFromSpans(
      [
        span({
          id: "partial-call",
          metadata: { accountingScope: "call", usageKnown: false, costKnown: false },
          usage: { inputTokens: 7, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0 },
          costUsdEstimate: 0.01,
        }),
      ],
      { output: "partial" }
    )
    expect(sample.usage.inputTokens).toBe(7)
    expect(sample.costUsd).toBe(0.01)
    expect(sample.metricAvailability).toMatchObject({ usage: "partial", cost: "partial" })
  })

  it("deduplicates aggregate usage and cost separately when descendants omit one metric", () => {
    const sample = assembleSampleFromSpans(
      [
        span({
          id: "aggregate",
          metadata: { accountingScope: "aggregate" },
          usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0 },
        }),
        span({ id: "priced-only", parentSpanId: "aggregate", costUsdEstimate: 0.01 }),
      ],
      { output: "done" }
    )
    expect(sample.usage.inputTokens).toBe(10)
    expect(sample.costUsd).toBe(0.01)
  })
  // F05: AI SDK turns now carry one `chat` child per model call, marked as a
  // component of the turn; they must not add steps or flip usage to partial.
  it("does not count per-call component spans as steps or partial usage", () => {
    const usage = { inputTokens: 30, outputTokens: 12, cacheCreationTokens: 0, cacheReadTokens: 0 }
    const root = span({
      id: "root",
      operationName: "invoke_agent",
      endTime: 100,
      usage,
      costUsdEstimate: 0.01,
    })
    const call = (id: string, inputTokens: number) =>
      span({
        id,
        parentSpanId: "root",
        startTime: 10,
        endTime: 40,
        usage: { inputTokens, outputTokens: 6, cacheCreationTokens: 0, cacheReadTokens: 0 },
        metadata: { accountingScope: "component", localOnly: true },
      })
    const s = assembleSampleFromSpans([root, call("c1", 10), call("c2", 20)], { output: "" })
    expect(s.stepCount).toBe(1)
    expect(s.usage).toMatchObject({ inputTokens: 30, outputTokens: 12 })
    expect(s.metricAvailability).toMatchObject({ usage: "known" })
  })

  it("extracts tool calls in start-time order with args parsed from inputPreview", () => {
    const spans = [
      span({
        operationName: "execute_tool",
        toolName: "Edit",
        startTime: 20,
        inputPreview: '{"path":"/b"}',
      }),
      span({
        operationName: "execute_tool",
        toolName: "Read",
        startTime: 10,
        inputPreview: '{"path":"/a"}',
      }),
    ]
    const s = assembleSampleFromSpans(spans, { output: "done" })
    expect(s.toolCalls.map((t) => t.name)).toEqual(["Read", "Edit"])
    expect(s.toolCalls[0].args).toEqual({ path: "/a" })
    expect(s.toolCalls[0].index).toBe(0)
  })

  it("defaults args to an empty bag when inputPreview is absent or not JSON", () => {
    const spans = [
      span({ operationName: "execute_tool", toolName: "Bash", startTime: 1 }),
      span({
        operationName: "execute_tool",
        toolName: "Bash",
        startTime: 2,
        inputPreview: "not json",
      }),
    ]
    const s = assembleSampleFromSpans(spans, { output: "" })
    expect(s.toolCalls[0].args).toEqual({})
    expect(s.toolCalls[0].argsKnown).toBe(false)
    expect(s.toolCalls[1].args).toEqual({})
    expect(s.toolCalls[1].argsKnown).toBe(false)
  })

  it("preserves argsKnown for genuinely empty {}, argsGroup and legacy argsDigest (audit A13)", () => {
    const spans = [
      span({
        operationName: "execute_tool",
        toolName: "GetTime",
        startTime: 1,
        metadata: { argsEmpty: true },
      }),
      span({
        operationName: "execute_tool",
        toolName: "Read",
        startTime: 2,
        metadata: { argsGroup: 3 },
      }),
      span({ operationName: "execute_tool", toolName: "Ping", startTime: 3, inputPreview: "{}" }),
      span({
        operationName: "execute_tool",
        toolName: "Legacy",
        startTime: 4,
        metadata: { argsDigest: "0123456789abcdef" },
      }),
    ]
    const s = assembleSampleFromSpans(spans, { output: "" })
    expect(s.toolCalls[0]).toMatchObject({ name: "GetTime", args: {}, argsKnown: true })
    expect(s.toolCalls[1]).toMatchObject({
      name: "Read",
      args: {},
      argsKnown: true,
      argsGroup: 3,
    })
    expect(s.toolCalls[2]).toMatchObject({ name: "Ping", args: {}, argsKnown: true })
    expect(s.toolCalls[3]).toMatchObject({
      name: "Legacy",
      args: {},
      argsKnown: true,
      argsDigest: "0123456789abcdef",
    })
  })

  it("flags a tool call as errored when the span carries an error", () => {
    const spans = [
      span({
        operationName: "execute_tool",
        toolName: "Bash",
        startTime: 1,
        errorType: "ExecError",
      }),
    ]
    expect(assembleSampleFromSpans(spans, { output: "" }).toolCalls[0].errored).toBe(true)
  })

  it("extracts retrieved chunks from a retrieval span's metadata", () => {
    const spans = [
      span({
        operationName: "retrieval",
        startTime: 5,
        metadata: { retrievedChunks: [{ text: "chunk a", score: 0.9 }, { text: "chunk b" }] },
      }),
    ]
    const s = assembleSampleFromSpans(spans, { output: "" })
    expect(s.retrievedChunks).toHaveLength(2)
    expect(s.retrievedChunks[0]).toMatchObject({ text: "chunk a", score: 0.9 })
  })

  it("sums usage and cost, derives latency window, and counts steps", () => {
    const spans = [
      span({
        operationName: "chat",
        startTime: 100,
        endTime: 300,
        costUsdEstimate: 0.02,
        usage: { inputTokens: 50, outputTokens: 20, cacheReadTokens: 5, cacheCreationTokens: 0 },
      }),
      span({
        operationName: "execute_tool",
        toolName: "Read",
        startTime: 150,
        endTime: 200,
        costUsdEstimate: 0.01,
        usage: { inputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
      }),
    ]
    const s = assembleSampleFromSpans(spans, { output: "" })
    expect(s.usage.inputTokens).toBe(60)
    expect(s.costUsd).toBeCloseTo(0.03, 6)
    expect(s.latencyMs).toBe(200) // 300 - 100
    expect(s.stepCount).toBe(2) // one chat turn + one tool call
  })

  it("carries output and degraded through from options", () => {
    const s = assembleSampleFromSpans([], { output: "hello", degraded: true })
    expect(s.output).toBe("hello")
    expect(s.degraded).toBe(true)
  })

  it("prefers structured metadata.args over inputPreview", () => {
    const spans = [
      span({
        operationName: "execute_tool",
        toolName: "Read",
        startTime: 1,
        metadata: { args: { path: "/from-meta" } },
        inputPreview: '{"path":"/from-preview"}',
      }),
    ]
    expect(assembleSampleFromSpans(spans, { output: "" }).toolCalls[0].args).toEqual({
      path: "/from-meta",
    })
  })

  it("keeps chunk id and score when present", () => {
    const spans = [
      span({
        operationName: "retrieval",
        startTime: 1,
        metadata: { retrievedChunks: [{ id: "c1", text: "t", score: 0.42 }] },
      }),
    ]
    expect(assembleSampleFromSpans(spans, { output: "" }).retrievedChunks[0]).toEqual({
      id: "c1",
      text: "t",
      score: 0.42,
    })
  })
})

describe("createChatTarget", () => {
  it("drives the turn, fetches spans, and assembles a sample", async () => {
    const seen: { prompt?: unknown; sessionId?: string; cleanedSessionId?: string } = {}
    const target = createChatTarget(
      { label: "opus", model: "claude-opus-4-8" },
      {
        runTurn: async ({ prompt }) => {
          seen.prompt = prompt
          return { text: "the answer", sessionId: "ses-xyz" }
        },
        fetchSpans: async (sessionId) => {
          seen.sessionId = sessionId
          return [span({ operationName: "execute_tool", toolName: "Read", startTime: 1 })]
        },
        cleanupSession: async (sessionId) => {
          seen.cleanedSessionId = sessionId
        },
        isToolCapable: () => true,
      }
    )
    const sample = await target.run(makeCase("PROMPT-TEXT"))
    expect(seen.prompt).toBe("PROMPT-TEXT")
    expect(seen.sessionId).toBe("ses-xyz")
    expect(seen.cleanedSessionId).toBe("ses-xyz")
    expect(sample.output).toBe("the answer")
    expect(sample.degraded).toBe(false)
    expect(sample.toolCalls).toHaveLength(1)
    expect(target.label).toBe("opus")
  })

  it("cleans up the isolated session even when trace loading fails", async () => {
    const cleanupSession = jest.fn<Promise<void>, [string]>().mockResolvedValue()
    const target = createChatTarget(
      { label: "agent", model: "x" },
      {
        runTurn: async () => ({ text: "t", sessionId: "eval-session" }),
        fetchSpans: async () => {
          throw new Error("trace unavailable")
        },
        cleanupSession,
        isToolCapable: () => true,
      }
    )

    await expect(target.run(makeCase())).rejects.toThrow("trace unavailable")
    expect(cleanupSession).toHaveBeenCalledWith("eval-session")
  })

  it("does not treat missing traces as proof that the agent never called a tool", async () => {
    const target = createChatTarget(
      { label: "agent", model: "x" },
      {
        runTurn: async () => ({ text: "answer", sessionId: "s" }),
        fetchSpans: async () => [],
        isToolCapable: () => true,
      }
    )
    const task = { ...makeCase(), reference: { expectedTools: [] } }
    await expect(target.run(task)).resolves.toMatchObject({
      executionStatus: "failed",
      evidenceWithheld: true,
      error: expect.stringMatching(/trace/i),
    })
    await expect(target.run(makeCase())).resolves.toMatchObject({
      executionStatus: "completed",
      output: "answer",
    })
  })

  it("uses captured tool names when the trace sink did not persist tool spans", async () => {
    const target = createChatTarget(
      { label: "agent", model: "x" },
      {
        runTurn: async () => ({ text: "answer", sessionId: "s", toolNames: ["Read", "Read"] }),
        fetchSpans: async () => [],
        isToolCapable: () => true,
      }
    )
    const sample = await target.run({ ...makeCase(), reference: { expectedTools: [] } })
    expect(sample.toolCalls).toEqual(
      [0, 1].map((index) => ({ index, name: "Read", args: {}, argsKnown: false }))
    )
    expect(sample.stepCount).toBe(2)
  })

  it("marks the sample degraded when the run is not tool-capable", async () => {
    const target = createChatTarget(
      { label: "web", model: "x" },
      {
        runTurn: async () => ({ text: "t", sessionId: "s" }),
        fetchSpans: async () => [],
        isToolCapable: () => false,
      }
    )
    expect((await target.run(makeCase())).degraded).toBe(true)
  })

  it("prepends conversation history to the prompt", async () => {
    const seen: { prompt?: unknown } = {}
    const target = createChatTarget(
      { label: "t", model: "x" },
      {
        runTurn: async ({ prompt }) => {
          seen.prompt = prompt
          return { text: "t", sessionId: "s" }
        },
        fetchSpans: async () => [],
        isToolCapable: () => true,
      }
    )
    await target.run(makeCase("NOW", [{ role: "user", content: "EARLIER" }]))
    expect(seen.prompt).toBe("USER: EARLIER\n\nNOW")
  })

  it("includes the question with assets from the editor", async () => {
    const runTurn = jest.fn(async () => ({ text: "ok", sessionId: "s" }))
    const target = createChatTarget(
      { label: "vision", model: "x" },
      {
        runTurn,
        resolveAsset: async () => ({ data: "data", mediaType: "image/png" }),
        fetchSpans: async () => [],
        isToolCapable: () => true,
      }
    )
    await target.run({
      ...makeCase("Describe"),
      contentParts: [{ type: "asset", assetId: "a", mediaType: "image/png", privacy: "scanned" }],
    })
    expect(runTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: [{ type: "text", text: "Describe" }, expect.objectContaining({ type: "image" })],
      })
    )
  })
  it("preserves ordered multimodal parts through the existing chat transport", async () => {
    const runTurn = jest.fn(async () => ({ text: "ok", sessionId: "s" }))
    const target = createChatTarget(
      { label: "multimodal", providerId: "ollama", model: "x" },
      {
        runTurn,
        resolveAsset: async () => ({ data: "base64-data", mediaType: "image/png" }),
        fetchSpans: async () => [],
        isToolCapable: () => true,
      }
    )
    const evalCase = makeCase("legacy")
    evalCase.contentParts = [
      { type: "text", text: "inspect" },
      {
        type: "asset",
        assetId: "asset-1",
        mediaType: "image/png",
        privacy: "scanned",
      },
    ]

    await target.run(evalCase)

    expect(runTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "ollama",
        prompt: [
          { type: "text", text: "inspect" },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: "base64-data",
            },
          },
        ],
      })
    )
  })
})

jest.mock("@/lib/db/sessions", () => ({
  createSession: jest.fn(async () => {
    throw new Error("stop at session creation")
  }),
}))

it("marks the real evaluation dependency's session before running a provider", async () => {
  const { createSession } = await import("@/lib/db/sessions")
  await expect(
    defaultChatTargetDeps().runTurn({
      prompt: "test",
      providerId: "anthropic",
      model: "test",
      character: { id: "eval", name: "Eval" } as never,
    })
  ).rejects.toThrow("stop at session creation")
  expect(createSession).toHaveBeenCalledWith(
    expect.objectContaining({ programmaticCreator: "evaluation" })
  )
})
