import type { ClaudeEvent, SendOptions } from "@cognia/agent-config-types"
import { loggers } from "@cognia/logging"
import type { RoutingPlan } from "@cognia/provider-types/auto-router"

import { convertToModelMessages, streamText, type UIMessage } from "ai"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  LOCAL_PERSON_RUN,
  recordAbsorbedRequester,
  startToolExecutionRun,
} from "@/lib/execution/acting-authority"
import { preparePersonalHistory } from "@/lib/execution/personal-visibility"
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider"
import { MockLanguageModelV4 } from "ai/test"
import { abortableStreamModel } from "@/lib/ai/webview-stream-fixtures"

import { createFeatureProviderModel } from "@/lib/ai/provider-consumption"
import { makeUserMessage } from "@/lib/chat/sdk-message-adapter"

import { resolveProviderAttemptOptions } from "@/lib/ai/providers/provider-attempt-options"
import { handleRouterFusionSidecarFrame } from "@/lib/router-fusion/gate/chat-events"
import { isTurnOutcomeClaimed } from "@/lib/usage/claimed-turn-usage"
import { resolveStandaloneProvider } from "./resolve-standalone-provider"
import { runStandaloneTurn as runEngineTurn } from "./standalone-engine"
import {
  registerInterceptor,
  __resetInterceptorRegistryForTesting,
} from "@/lib/plugin/interceptors/registry"
import { createInterceptorRegistration } from "@/lib/plugin/interceptors/normalize"
import type { AgentTraceSpan } from "@cognia/agent-trace"
import { setAgentTraceWriter } from "@cognia/agent-trace/emitter"

jest.mock("@/lib/ai/providers/provider-attempt-options", () => ({
  ...jest.requireActual("@/lib/ai/providers/provider-attempt-options"),
  resolveProviderAttemptOptions: jest.fn(),
  applyProviderAttemptLimits: jest.fn(({ modelParams, provider }) => ({
    modelParams,
    compaction: { contextWindow: provider === "openai" ? 90 : 5000 },
  })),
}))
jest.mock("@/lib/router-fusion/gate/chat-events", () => ({
  handleRouterFusionSidecarFrame: jest.fn(),
}))
jest.mock("./resolve-standalone-provider", () => ({ resolveStandaloneProvider: jest.fn() }))
jest.mock("@/lib/ai/provider-consumption", () => ({
  createFeatureProviderModel: jest.fn(() => ({ __model: true })),
}))
jest.mock("@/lib/runtime/streaming-fetch", () => ({
  getStreamingFetch: () => globalThis.fetch,
  browserDirectHeaders: () => ({}),
}))
jest.mock("@/lib/ai/agent/agent-executor", () => ({
  composeSystem: (...parts: Array<string | undefined>) => parts.filter(Boolean).join("\n\n"),
}))
jest.mock("ai", () => ({
  convertToModelMessages: jest.fn((m: unknown) => m),
  streamText: jest.fn(),
  // `standalone-tools` builds real tool defs off these; identity wrappers keep
  // the assertions readable while still proving what gets handed to streamText.
  tool: (def: unknown) => def,
  jsonSchema: jest.requireActual("ai").jsonSchema,
  // v7 renamed `stepCountIs` to `isStepCount`.
  isStepCount: (n: number) =>
    Object.assign(jest.requireActual("ai").isStepCount(n), { __stopAfterSteps: n }),
}))
jest.mock("@/lib/plugin/bridge/agent-tool-dispatch", () => ({
  handlePluginToolExec: jest.fn(async () => ({ result: "ok" })),
}))
let mockSettings: Record<string, unknown> = {}
jest.mock("@/stores/settings/settings-store", () => ({
  useSettingsStore: { getState: () => ({ settings: mockSettings }) },
}))
jest.mock("@/lib/ai/finish-reason-retry", () => ({
  ...jest.requireActual("@/lib/ai/finish-reason-retry"),
  // Real classification; zeroed delay so retry tests don't wait on backoff.
  finishRetryDelayMs: jest.fn(() => 0),
}))
const mockRecordProviderOutcome = jest.fn()
jest.mock("@/lib/claude/provider-telemetry", () => ({
  beginProviderAttempt: (identity: object) => ({
    succeeded: (usage: unknown) => mockRecordProviderOutcome({ ...identity, ok: true, usage }),
    failed: (failure: { kind: string }) => {
      if (failure.kind === "provider") {
        mockRecordProviderOutcome({ ...identity, ok: false, ...failure })
      }
    },
  }),
}))

/** A turn that ran to its end: its `session_ended` carries the `result`. */
const CLEAN_END = {
  type: "session_ended",
  sessionId: "s1",
  result: expect.objectContaining({ type: "result" }),
}
/** A Stop: the end says so, so the renderer settles the turn as cancelled. */
const STOPPED_END = { type: "session_ended", sessionId: "s1", interrupted: true }
let mockPiiSafe = true
let mockPiiPrivateToken: string | undefined
jest.mock("@cognia/redact", () => ({
  ...jest.requireActual("@cognia/redact"),
  hasNoLeakingPiiDeep: (value: unknown) =>
    mockPiiPrivateToken && JSON.stringify(value).includes(mockPiiPrivateToken)
      ? false
      : mockPiiSafe,
}))

/** Every turn names its provider (`resolveSendOptions`). */
const runStandaloneTurn: typeof runEngineTurn = (turn) =>
  runEngineTurn({ ...turn, sendOptions: { provider: "anthropic", ...turn.sendOptions } })

const mockResolve = resolveStandaloneProvider as jest.MockedFunction<
  typeof resolveStandaloneProvider
>
const personalFixture = createDbTestFixture({ seeded: false })
beforeAll(personalFixture.initialize)
beforeEach(personalFixture.restore)
afterAll(personalFixture.dispose)

const resolved = {
  kind: "resolved" as const,
  providerId: "anthropic",
  protocol: "anthropic" as const,
  apiKey: "sk",
  baseURL: undefined,
  model: "claude-sonnet-4-6",
  isCustomProvider: false,
  useProxy: false,
}

function routingPlan(): RoutingPlan {
  const orderedCandidates = [
    {
      providerId: "anthropic",
      modelId: "claude-sonnet-4-6",
      deploymentId: "anthropic::claude-sonnet-4-6",
      reasonCodes: [],
    },
    {
      providerId: "openai",
      modelId: "gpt-5.6",
      deploymentId: "openai::gpt-5.6",
      reasonCodes: [],
    },
  ]
  return {
    decisionId: "standalone-route",
    surface: "chat",
    requested: { kind: "auto" },
    strategy: "reliability",
    selected: orderedCandidates[0],
    orderedCandidates,
    reasonCodes: [],
    rejected: [],
    replayPolicy: "pre-commit-only",
    createdAt: 1,
  }
}

function fakeStream(parts: unknown[], usage?: unknown, finishReason = "stop") {
  return (() => ({
    stream: (async function* () {
      for (const p of parts) yield p
    })(),
    usage: Promise.resolve(usage ?? { promptTokens: 3, completionTokens: 7 }),
    finishReason: Promise.resolve(finishReason),
  })) as never
}

function run(over: Partial<Parameters<typeof runStandaloneTurn>[0]> = {}) {
  const events: ClaudeEvent[] = []
  const controller = new AbortController()
  const promise = runStandaloneTurn({
    sessionId: "s1",
    messages: [],
    sendOptions: { systemPrompt: "be nice" } as SendOptions,
    emit: (e) => {
      events.push(e)
    },
    signal: controller.signal,
    streamTextImpl: fakeStream([{ type: "text-delta", text: "hi" }]),
    ...over,
  })
  return { events, controller, promise }
}

beforeEach(() => {
  __resetInterceptorRegistryForTesting()
  jest.clearAllMocks()
  mockResolve.mockImplementation((_settings, _provider, account) => ({ ...resolved, ...account }))
  jest.mocked(resolveProviderAttemptOptions).mockImplementation(async (id) => ({
    providerCredentials: {
      apiKey: `${id}-key`,
      protocol: id === "openai" ? "openai" : "anthropic",
    },
  }))
  mockPiiSafe = true
  mockPiiPrivateToken = undefined
})
afterEach(() => __resetInterceptorRegistryForTesting())

const personalHistoryMessage = {
  id: "private-answer",
  role: "assistant",
  content: "private salary 12345",
  metadata: {
    personalMarks: [{ person: { kind: "local-person" }, source: "lark-user", markedAt: 1 }],
  },
}

it("forwards the resolved mode's output budget and zero temperature to standalone chat", async () => {
  const stream = jest.fn(fakeStream([]))
  await run({
    sendOptions: { modelParams: { temperature: 0, maxOutputTokens: 256 } } as SendOptions,
    streamTextImpl: stream as never,
  }).promise
  expect(stream).toHaveBeenCalledWith(
    expect.objectContaining({ temperature: 0, maxOutputTokens: 256 })
  )
})

it("filters marked history inside the standalone engine for the live Host readers", async () => {
  const stream = jest.fn(fakeStream([]))
  await run({ messages: [personalHistoryMessage] as never, streamTextImpl: stream as never })
    .promise
  expect(stream).toHaveBeenCalled()
  expect(JSON.stringify(stream.mock.calls)).toContain("[Withheld: personal content of Host owner]")
  expect(JSON.stringify(stream.mock.calls)).not.toContain("private salary 12345")
})

it("refuses an audience that tightens while message conversion is pending", async () => {
  const root = await startToolExecutionRun("s1", { localAuthorization: LOCAL_PERSON_RUN })
  jest.mocked(convertToModelMessages).mockImplementationOnce(async (messages) => {
    await recordAbsorbedRequester(root.id, {
      kind: "platform",
      platform: "lark",
      adapterId: "a",
      remoteUserId: "other",
    })
    return messages as never
  })
  const stream = jest.fn(fakeStream([]))
  const { promise, events } = run({
    executionRunId: root.id,
    messages: [personalHistoryMessage] as never,
    streamTextImpl: stream as never,
  })
  await promise
  expect(stream).not.toHaveBeenCalled()
  expect(events.at(-1)).toMatchObject({
    type: "session_ended",
    error: "personal_visibility_changed",
  })
})

it("refuses an old history-derived system prompt after another requester joins", async () => {
  const root = await startToolExecutionRun("s1", { localAuthorization: LOCAL_PERSON_RUN })
  const readers = await preparePersonalHistory("s1", [], { executionRunId: root.id })
  await recordAbsorbedRequester(root.id, {
    kind: "platform",
    platform: "lark",
    adapterId: "a",
    remoteUserId: "other",
  })
  const stream = jest.fn(fakeStream([]))
  const { promise, events } = run({
    sendOptions: {
      appendSystemPrompt: "private summary",
      personalContextReadersDigest: readers.visibilityDigest,
    },
    streamTextImpl: stream as never,
  })
  await promise
  expect(stream).not.toHaveBeenCalled()
  expect(events.at(-1)).toMatchObject({
    type: "session_ended",
    error: "personal_history_context_changed",
  })
})

it("gates derived assistant history before the first provider attempt", async () => {
  mockPiiPrivateToken = "LOCAL_PRIVATE_NOTE"
  const stream = jest.fn(fakeStream([]))
  const { promise, events } = run({
    messages: [
      { role: "assistant", content: "LOCAL_PRIVATE_NOTE" },
      { role: "user", content: "Continue" },
    ] as never,
    streamTextImpl: stream as never,
  })
  await promise
  expect(stream).not.toHaveBeenCalled()
  expect(events.at(-1)).toMatchObject({
    error: expect.stringContaining("derived context contains private data"),
  })
})

it("consumes transformed deltas in the actual accumulated assistant snapshot", async () => {
  registerInterceptor(
    createInterceptorRegistration({
      pluginId: "projection",
      pointId: "model.stream.transform",
      semantic: "transform",
      source: "interceptors",
      handler: ((value: { text: string }) => ({
        ...value,
        text: value.text.replace("private", "safe"),
      })) as never,
    })
  )
  const { events, promise } = run({
    streamTextImpl: fakeStream([{ type: "text-delta", id: "message", text: "private answer" }]),
  })
  await promise
  const snapshots = events.filter(
    (event) => event.type === "event" && (event.event as { type: string }).type === "assistant"
  )
  expect(JSON.stringify(snapshots)).toContain("safe answer")
  expect(JSON.stringify(events)).not.toContain("private answer")
})

it("correlates guards and stream chunks within one unique standalone turn", async () => {
  const operations: string[] = []
  for (const pointId of ["agent.turn.decide", "model.stream.transform"] as const) {
    registerInterceptor(
      createInterceptorRegistration({
        pluginId: "correlator",
        pointId,
        semantic: pointId === "agent.turn.decide" ? "guard" : "transform",
        source: "interceptors",
        handler: ((value: unknown, meta: { operationId: string }) => {
          operations.push(meta.operationId)
          return pointId === "agent.turn.decide" ? { decision: "pass" } : value
        }) as never,
      })
    )
  }
  const streamTextImpl = ((options: {
    prepareStep(input: { stepNumber: number }): Promise<unknown>
  }) => ({
    stream: (async function* () {
      await options.prepareStep({ stepNumber: 0 })
      yield { type: "text-delta", text: "one" }
      yield { type: "text-delta", text: "two" }
    })(),
    usage: Promise.resolve({ promptTokens: 1, completionTokens: 1 }),
    finishReason: Promise.resolve("stop"),
  })) as never
  await run({ streamTextImpl }).promise
  expect(operations).toHaveLength(3)
  expect(new Set(operations).size).toBe(1)
  const first = operations[0]
  operations.length = 0
  await run({ streamTextImpl }).promise
  expect(operations).toHaveLength(3)
  expect(operations[0]).not.toBe(first)
})

describe("runStandaloneTurn", () => {
  it.each([0, 1])("fits history at step %i without a provider usage report", async (stepNumber) => {
    const messages = [
      { role: "user", content: "old ".repeat(1000) },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolName: "echo", toolCallId: "old", input: {} }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolName: "echo",
            toolCallId: "old",
            output: { type: "text", value: "past" },
          },
        ],
      },
      { role: "user", content: "latest" },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolName: "echo", toolCallId: "new", input: {} }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolName: "echo",
            toolCallId: "new",
            output: { type: "json", value: { long: "x".repeat(3000) } },
          },
        ],
      },
    ]
    let prepared: unknown
    const impl = jest.fn((options) => ({
      stream: (async function* () {
        prepared = await options.prepareStep({
          stepNumber,
          messages,
          steps: stepNumber ? [{ usage: {} }] : [],
        })
        yield { type: "text-delta", text: "ok" }
      })(),
      finishReason: Promise.resolve("stop"),
    }))
    await run({
      sendOptions: { compaction: { enabled: true, contextWindow: 180 } } as SendOptions,
      streamTextImpl: impl as never,
    }).promise
    expect(prepared).toMatchObject({
      messages: [
        messages[3],
        messages[4],
        {
          role: "tool",
          content: [
            {
              toolCallId: "new",
              output: { type: "text", value: expect.stringContaining("truncated") },
            },
          ],
        },
      ],
    })
  })

  it("rotates a directly selected candidate once and never borrows an unresolved account", async () => {
    mockSettings = { providerSettings: { anthropic: { apiKeyRotationEnabled: true } } }
    const stream = jest.fn(fakeStream([{ type: "text-delta", text: "ok" }]))
    jest
      .mocked(resolveProviderAttemptOptions)
      .mockResolvedValueOnce({ providerCredentials: { apiKey: "slot-two" } })
    try {
      await run({
        sendOptions: { provider: "anthropic", model: "claude-sonnet-4-6" },
        streamTextImpl: stream as never,
      }).promise
      expect(resolveProviderAttemptOptions).toHaveBeenCalledTimes(1)
      expect(createFeatureProviderModel).toHaveBeenCalledWith(
        expect.objectContaining({ apiKey: "slot-two" }),
        expect.anything()
      )
      const { events, promise } = run({
        sendOptions: { provider: "anthropic", providerCredentials: undefined },
        streamTextImpl: stream as never,
      })
      await promise
      expect(events.at(-1)).toMatchObject({
        type: "session_ended",
        providerUnresolved: { code: "missing_credential" },
      })
      expect(stream).toHaveBeenCalledTimes(1)
      expect(resolveProviderAttemptOptions).toHaveBeenCalledTimes(1)
    } finally {
      mockSettings = {}
    }
  })

  it("resolves the fallback slot and its own input window after a prepared primary fails", async () => {
    mockSettings = { providerSettings: { openai: { enabled: true, apiKeyRotationEnabled: true } } }
    mockResolve.mockImplementation((_settings, id, account) => ({
      ...resolved,
      providerId: id!,
      ...account,
    }))
    jest.mocked(resolveProviderAttemptOptions).mockResolvedValueOnce({
      providerCredentials: { apiKey: "fallback-slot", protocol: "openai" },
    })
    let prepared: unknown
    const stream = jest
      .fn()
      .mockImplementationOnce(
        fakeStream([
          { type: "error", error: Object.assign(new Error("busy"), { statusCode: 503 }) },
        ])
      )
      .mockImplementationOnce((opts) => ({
        stream: (async function* () {
          prepared = await opts.prepareStep({
            stepNumber: 0,
            steps: [],
            messages: [
              { role: "user", content: "old ".repeat(500) },
              { role: "user", content: "latest" },
            ],
          })
          yield { type: "text-delta", text: "ok" }
        })(),
        finishReason: Promise.resolve("stop"),
      }))
    try {
      await run({
        sendOptions: {
          provider: "anthropic",
          providerCredentials: { apiKey: "prepared" },
          routingPlan: routingPlan(),
          compaction: { enabled: true, contextWindow: 5000 },
        },
        streamTextImpl: stream as never,
      }).promise
      expect(resolveProviderAttemptOptions).toHaveBeenCalledTimes(1)
      expect(resolveProviderAttemptOptions).toHaveBeenCalledWith(
        "openai",
        mockSettings,
        null,
        false,
        "gpt-5.6"
      )
      expect(createFeatureProviderModel).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ providerId: "openai", apiKey: "fallback-slot" }),
        expect.anything()
      )
      expect(prepared).toMatchObject({ messages: [{ role: "user", content: "latest" }] })
    } finally {
      mockSettings = {}
    }
  })

  it("keeps tool call pairs while trimming results that exceed the next step's input window", async () => {
    const tool = {
      type: "tool-result",
      toolCallId: "c",
      toolName: "echo",
      output: { type: "text", value: "long ".repeat(1000) },
    }
    const messages = [
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "c", toolName: "echo", input: {} }],
      },
      { role: "tool", content: [tool] },
    ]
    let prepared: unknown
    const impl = jest.fn((options) => ({
      stream: (async function* () {
        prepared = await options.prepareStep({
          stepNumber: 1,
          steps: [{ usage: { totalTokens: 70 } }],
          messages,
        })
        yield { type: "text-delta", text: "ok" }
      })(),
      finishReason: Promise.resolve("stop"),
    }))
    await run({
      sendOptions: {
        compaction: { enabled: true, contextWindow: 140 },
        runBudget: { tokens: 100 },
      } as SendOptions,
      streamTextImpl: impl as never,
    }).promise
    expect(prepared).toMatchObject({
      maxOutputTokens: 30,
      messages: [
        messages[0],
        {
          role: "tool",
          content: [
            {
              toolCallId: "c",
              output: { type: "text", value: expect.stringContaining("truncated") },
            },
          ],
        },
      ],
    })
    expect(tool.output.value.length).toBe(5000)
  })

  it("drops a transformed delta returned after cancellation", async () => {
    const ctrl = new AbortController()
    registerInterceptor(
      createInterceptorRegistration({
        pluginId: "cancel-projection",
        pointId: "model.stream.transform",
        semantic: "transform",
        source: "interceptors",
        handler: (async (value: unknown) => {
          ctrl.abort()
          return value
        }) as never,
      })
    )
    const { events, promise } = run({
      signal: ctrl.signal,
      streamTextImpl: fakeStream([{ type: "text-delta", id: "m", text: "late text" }]),
    })
    await promise
    expect(events.at(-1)).toEqual(STOPPED_END)
    expect(JSON.stringify(events)).not.toContain("late text")
  })
  it("projects an attachment card as text and a native PDF as bytes for the real SDK", async () => {
    jest
      .mocked(convertToModelMessages)
      .mockImplementationOnce(jest.requireActual("ai").convertToModelMessages)
    const content = [
      { type: "text", text: "document body" },
      {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" },
      },
      { type: "text", text: "question" },
    ] as const
    const message = makeUserMessage([...content], "q", [
      { mediaType: "text/plain", filename: "example.txt" },
      { mediaType: "application/pdf", filename: "example.pdf" },
    ] as never)
    const impl = jest.fn(fakeStream([{ type: "text-delta", text: "ok" }]))
    await run({
      messages: [message],
      documents: { messageId: "q", blocks: [content[1]] },
      streamTextImpl: impl as never,
    }).promise
    expect(impl).toHaveBeenCalledTimes(1)
    expect(impl.mock.calls[0][0].messages[0].content).toMatchObject([
      { type: "text", text: "document body" },
      {
        type: "file",
        mediaType: "application/pdf",
        data: { type: "url", url: new URL("data:application/pdf;base64,JVBERi0=") },
      },
      { type: "text", text: "question" },
    ])
    expect(message.parts[1]).not.toHaveProperty("url")
  })

  it("stops at assistant sealing even after the provider drained", async () => {
    const ctrl = new AbortController()
    const events: ClaudeEvent[] = []
    await run({
      signal: ctrl.signal,
      emit: (event) => {
        events.push(event)
        if (event.type === "event" && event.event.type === "assistant") ctrl.abort()
      },
    }).promise
    expect(events.at(-1)).toEqual(STOPPED_END)
    expect(events.filter((e) => e.type === "event" && e.event.type === "result")).toEqual([
      expect.objectContaining({
        event: expect.objectContaining({ terminal_reason: "aborted_streaming" }),
      }),
    ])
  })

  it("rehydrates a saved PDF only from the session's matching original", async () => {
    const { putSessionAsset, clearTemporarySessionAssets } = await import("@/lib/db/session-assets")
    const asset = await putSessionAsset({
      sessionId: "s1",
      assetId: "doc",
      filename: "saved.pdf",
      mediaType: "application/pdf",
      blob: new Blob(["%PDF-"], { type: "application/pdf" }),
      temporary: true,
    })
    const saved = {
      id: "saved",
      role: "user",
      parts: [
        {
          type: "file",
          mediaType: "application/pdf",
          filename: asset.filename,
          extractedContent: {
            attachmentId: asset.assetId,
            contentHash: asset.contentHash,
            status: "ready",
            processor: { id: "pdf", version: "1" },
            segments: [{ id: "p", text: "page", locator: { type: "page", page: 1 } }],
          },
        },
      ],
    } as unknown as UIMessage
    const impl = jest.fn(fakeStream([{ type: "text-delta", text: "ok" }]))
    try {
      for (const sessionId of ["s1", "s2"]) {
        jest
          .mocked(convertToModelMessages)
          .mockImplementationOnce(jest.requireActual("ai").convertToModelMessages)
        await run({
          sessionId,
          messages: [saved, makeUserMessage("hello")],
          streamTextImpl: impl as never,
        }).promise
      }
      expect(impl).toHaveBeenCalledTimes(2)
      expect(JSON.stringify(impl.mock.calls[0][0].messages)).toContain(
        "data:application/pdf;base64,JVBERi0="
      )
      expect(JSON.stringify(impl.mock.calls[1][0].messages)).not.toContain("JVBERi0=")
    } finally {
      clearTemporarySessionAssets()
    }
  })

  it("does not copy the first account or vendor options onto a fallback provider", async () => {
    mockResolve.mockImplementation((_settings, id) => ({
      ...resolved,
      providerId: id!,
      apiKey: id + "-key",
      protocol: id === "openai" ? "openai" : "anthropic",
    }))
    const impl = jest
      .fn()
      .mockImplementationOnce(
        fakeStream([
          { type: "error", error: Object.assign(new Error("busy"), { statusCode: 503 }) },
        ])
      )
      .mockImplementationOnce(fakeStream([{ type: "text-delta", text: "done" }]))
    await run({
      sendOptions: {
        provider: "anthropic",
        routingPlan: routingPlan(),
        providerCredentials: { apiKey: "selected" },
        modelParams: { providerOptions: { anthropic: { effort: "high" } } },
      } as SendOptions,
      streamTextImpl: impl as never,
    }).promise
    expect(impl).toHaveBeenCalledTimes(2)
    expect(createFeatureProviderModel).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ apiKey: "openai-key", providerId: "openai" }),
      expect.anything()
    )
    expect(impl.mock.calls[1][0]).not.toHaveProperty("providerOptions")
    expect(convertToModelMessages).toHaveBeenCalledTimes(1)
  })
  it("uses this attempt's selected account, generation parameters and tighter turn limit", async () => {
    const stream = jest.fn(fakeStream([{ type: "text-delta", text: "ok" }]))
    const openrouter = { provider: { order: ["azure"] } }
    const providerOptions = { anthropic: { effort: "low" }, openrouter }
    await run({
      sendOptions: {
        provider: "anthropic",
        providerCredentials: {
          apiKey: "chosen-slot",
          baseURL: "https://selected.invalid",
          headers: { "X-Slot": "two" },
        },
        modelParams: { maxOutputTokens: 23, temperature: 0.3, maxRetries: 0, providerOptions },
        effort: "low",
        runBudget: { tokens: 17 },
      } as SendOptions,
      streamTextImpl: stream as never,
    }).promise
    expect(stream).toHaveBeenCalledWith(
      expect.objectContaining({
        maxOutputTokens: 17,
        temperature: 0.3,
        maxRetries: 0,
        providerOptions,
        reasoning: "low",
      })
    )
    expect(createFeatureProviderModel).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: "chosen-slot",
        baseURL: "https://selected.invalid",
        headers: { "X-Slot": "two" },
      }),
      expect.objectContaining({ openRouterBody: openrouter })
    )
  })

  it.each([
    { type: "file", file: { mediaType: "image/png", base64: "YWJj" } },
    { type: "source", sourceType: "url", url: "https://source.invalid", id: "s" },
    { type: "tool-input-start", id: "t", toolName: "echo" },
  ])("does not replay visible $type output after a 503", async (part) => {
    const impl = jest
      .fn()
      .mockImplementationOnce(
        fakeStream([
          part,
          { type: "error", error: Object.assign(new Error("busy"), { statusCode: 503 }) },
        ])
      )
      .mockImplementationOnce(fakeStream([{ type: "text-delta", text: "duplicate" }]))
    const { events, promise } = run({
      sendOptions: { routingPlan: routingPlan() } as SendOptions,
      streamTextImpl: impl as never,
    })
    await promise
    expect(events.some((e) => e.type === "event" && e.event.type === "assistant")).toBe(true)
    expect(impl).toHaveBeenCalledTimes(1)
    expect(events.at(-1)).toMatchObject({ type: "session_ended", httpStatus: 503 })
  })

  it("seals failed streams with completed-step usage exactly once", async () => {
    const { events, promise } = run({
      streamTextImpl: fakeStream([
        { type: "text-delta", text: "partial" },
        { type: "finish-step", usage: { inputTokens: 100, outputTokens: 5 } },
        { type: "error", error: new Error("reader failed") },
      ]),
    })
    await promise
    expect(events.filter((e) => e.type === "event" && e.event.type === "result")).toEqual([
      expect.objectContaining({
        event: expect.objectContaining({
          is_error: true,
          usage: expect.objectContaining({
            input_tokens: 100,
            output_tokens: 5,
            context_tokens: 105,
          }),
        }),
      }),
    ])
    expect(events.at(-1)).toMatchObject({ error: "reader failed" })
  })

  it("charges 429 and 503 to separate retry limits", async () => {
    const plan = routingPlan()
    plan.orderedCandidates.push({
      ...plan.orderedCandidates[1],
      modelId: "other-model",
      deploymentId: "openai::other-model",
    })
    plan.retryPolicy = { "rate-limit": { maxRetries: 1 }, "server-error": { maxRetries: 1 } }
    const impl = jest
      .fn()
      .mockImplementationOnce(
        fakeStream([
          { type: "error", error: Object.assign(new Error("rate limit"), { statusCode: 429 }) },
        ])
      )
      .mockImplementationOnce(
        fakeStream([
          { type: "error", error: Object.assign(new Error("unavailable"), { statusCode: 503 }) },
        ])
      )
      .mockImplementationOnce(fakeStream([{ type: "text-delta", text: "ok" }]))
    const { events, promise } = run({
      streamTextImpl: impl as never,
      sendOptions: { routingPlan: plan } as SendOptions,
    })
    await promise
    expect(impl).toHaveBeenCalledTimes(3)
    expect(events.at(-1)).toEqual(CLEAN_END)
  })

  it.each([
    ["extensions.dynamic", { runtimeExtensions: [{ kind: "directory", path: "/trusted/plugin" }] }],
    ["tools.permission-policy", { toolPermissionRules: [{ tool: "Read", decision: "ask" }] }],
    ["subagents.context-fork", { subagentRuntime: { contextMode: "fork" } }],
    [
      "subagents.auto-compaction",
      {
        agents: {
          reviewer: {
            description: "Review",
            prompt: "Review",
            contextPolicy: { compactAtTokens: 1000 },
          },
        },
      },
    ],
  ])(
    "rejects unsupported %s before provider resolution even with a spoofed frozen grant",
    async (capability, options) => {
      const stream = jest.fn(fakeStream([]))
      const { events, promise } = run({
        sendOptions: {
          ...options,
          execution: { capabilities: { effective: [capability] } },
        } as SendOptions,
        streamTextImpl: stream as never,
      })
      await promise
      expect(events).toEqual([
        { type: "capability_error", sessionId: "s1", capability, command: "send" },
        { type: "session_ended", sessionId: "s1", error: expect.stringContaining(capability) },
      ])
      expect(mockResolve).not.toHaveBeenCalled()
      expect(createFeatureProviderModel).not.toHaveBeenCalled()
      expect(stream).not.toHaveBeenCalled()
    }
  )

  it.each([
    { subagentRuntime: { contextMode: "invalid" } },
    { runtimeExtensions: [{ kind: "directory", path: "relative" }] },
    { toolPermissionRules: [{ tool: "Read", decision: "allow" }] },
    { agents: { reviewer: { contextPolicy: { compactAtTokens: 0 } } } },
  ])("rejects malformed portable options before provider resolution: %j", async (options) => {
    const stream = jest.fn(fakeStream([]))
    const { events, promise } = run({
      sendOptions: options as SendOptions,
      streamTextImpl: stream as never,
    })
    await promise
    expect(events).toEqual([
      { type: "session_ended", sessionId: "s1", error: expect.stringContaining("invalid_") },
    ])
    expect(mockResolve).not.toHaveBeenCalled()
    expect(createFeatureProviderModel).not.toHaveBeenCalled()
    expect(stream).not.toHaveBeenCalled()
  })

  it("keeps empty portable options and isolated subagents compatible", async () => {
    const { events, promise } = run({
      sendOptions: {
        runtimeExtensions: [],
        toolPermissionRules: [],
        subagentRuntime: { contextMode: "isolated" },
        agents: { reviewer: { description: "Review", prompt: "Review", contextPolicy: {} } },
      } as SendOptions,
    })
    await promise
    expect(mockResolve).toHaveBeenCalledTimes(1)
    expect(events.at(-1)).toEqual(CLEAN_END)
  })

  it("waits for each event consumer before emitting the terminal event", async () => {
    let releaseFirstEvent: (() => void) | undefined
    const firstEventPersisted = new Promise<void>((resolve) => {
      releaseFirstEvent = resolve
    })
    let observeFirstEvent: (() => void) | undefined
    const firstEventObserved = new Promise<void>((resolve) => {
      observeFirstEvent = resolve
    })
    const events: ClaudeEvent[] = []
    let firstEvent = true

    const promise = runStandaloneTurn({
      sessionId: "s1",
      messages: [],
      sendOptions: {} as SendOptions,
      emit: async (event) => {
        events.push(event)
        if (firstEvent) {
          firstEvent = false
          observeFirstEvent?.()
          await firstEventPersisted
        }
      },
      signal: new AbortController().signal,
      streamTextImpl: fakeStream([{ type: "text-delta", text: "durable" }]),
    })

    await firstEventObserved
    expect(events).toHaveLength(1)
    expect(events[0]).not.toMatchObject({ type: "session_ended" })

    releaseFirstEvent?.()
    await promise
    expect(events.at(-1)).toEqual(CLEAN_END)
  })

  it("streams assistant snapshots, a result envelope, then a clean session_ended", async () => {
    const { events, promise } = run({
      streamTextImpl: fakeStream([
        { type: "text-delta", text: "Hello" },
        { type: "finish", usage: { promptTokens: 1, completionTokens: 2 } },
      ]),
    })
    await promise

    const eventEnvelopes = events.filter((e) => e.type === "event") as Array<{
      event: { type: string }
    }>
    expect(eventEnvelopes.some((e) => e.event.type === "assistant")).toBe(true)
    expect(eventEnvelopes.some((e) => e.event.type === "result")).toBe(true)
    const last = events.at(-1)!
    expect(last).toEqual(CLEAN_END)
  })

  it("emits session_ended.error when no provider is configured", async () => {
    mockResolve.mockReturnValue({
      kind: "unresolved",
      reason: 'Provider "anthropic" is missing both an API key and a base URL.',
      attemptedProviderIds: ["anthropic"],
    })
    const { events, promise } = run()
    await promise
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: "session_ended",
      sessionId: "s1",
      error: expect.stringContaining("missing both"),
    })
  })

  it("carries the resolver's code on session_ended so the card can offer settings", async () => {
    mockResolve.mockReturnValue({
      kind: "unresolved",
      reason: 'Provider "anthropic" is not configured.',
      nextAction: "open_provider_settings",
      code: "no_candidates",
      providerId: "anthropic",
      attemptedProviderIds: ["anthropic"],
    })
    const { events, promise } = run()
    await promise
    expect(events[0]).toEqual({
      type: "session_ended",
      sessionId: "s1",
      error: 'Provider "anthropic" is not configured.',
      providerUnresolved: {
        code: "no_candidates",
        nextAction: "open_provider_settings",
        providerId: "anthropic",
      },
    })
  })

  it("leaves providerUnresolved off a failure that reached the provider", async () => {
    const { events, promise } = run({
      streamTextImpl: (() => {
        throw new Error("401 unauthorized")
      }) as never,
    })
    await promise
    expect(events.at(-1)).not.toHaveProperty("providerUnresolved")
  })

  it("surfaces a provider/stream error as session_ended.error", async () => {
    const { events, promise } = run({
      streamTextImpl: (() => {
        throw new Error("401 unauthorized")
      }) as never,
    })
    await promise
    expect(events.at(-1)).toMatchObject({
      type: "session_ended",
      sessionId: "s1",
      error: expect.stringContaining("401"),
    })
  })

  it("treats an error stream part as a failed turn", async () => {
    const { events, promise } = run({
      streamTextImpl: fakeStream([
        {
          type: "error",
          error: new Error("401 invalid api key"),
        },
      ]),
    })

    await promise

    expect(events.at(-1)).toMatchObject({
      type: "session_ended",
      sessionId: "s1",
      error: expect.stringContaining("401 invalid api key"),
    })
  })

  it("threads the provider's HTTP status and Retry-After onto session_ended", async () => {
    // The AI SDK's APICallError shape. Without the status the renderer had
    // only "API key is invalid." to classify, and called it unexpected.
    const rejected = Object.assign(new Error("API key is invalid."), {
      statusCode: 401,
      responseHeaders: { "Retry-After": "7" },
    })
    const { events, promise } = run({
      streamTextImpl: fakeStream([{ type: "error", error: rejected }]),
    })
    await promise
    expect(events.at(-1)).toMatchObject({
      type: "session_ended",
      error: "API key is invalid.",
      httpStatus: 401,
      retryAfterMs: 7000,
    })
  })

  it("keeps a provider error body's message instead of [object Object]", async () => {
    const { events, promise } = run({
      streamTextImpl: fakeStream([
        {
          type: "error",
          error: {
            type: "error",
            error: { type: "authentication_error", message: "invalid x-api-key" },
          },
        },
      ]),
    })
    await promise
    expect(events.at(-1)).toMatchObject({ type: "session_ended", error: "invalid x-api-key" })
  })

  it("executes the plan-selected provider and retries locally before commitment", async () => {
    mockResolve.mockImplementation((_settings, providerId) => ({
      ...resolved,
      providerId: providerId ?? "anthropic",
      protocol: providerId === "openai" ? ("openai" as const) : ("anthropic" as const),
    }))
    const impl = jest
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("primary unavailable")
      })
      .mockImplementationOnce(fakeStream([{ type: "text-delta", text: "fallback" }]))

    const { events, promise } = run({
      sendOptions: { routingPlan: routingPlan() } as SendOptions,
      streamTextImpl: impl as never,
    })
    await promise

    expect(mockResolve.mock.calls.map((call) => call[1])).toEqual(["anthropic", "openai"])
    expect(impl).toHaveBeenCalledTimes(2)
    expect(events.at(-1)).toEqual(CLEAN_END)
  })

  it("books a fallback's failure and its success against the candidates that ran (F05)", async () => {
    mockRecordProviderOutcome.mockClear()
    mockResolve.mockImplementation((_settings, providerId) => ({
      ...resolved,
      providerId: providerId ?? "anthropic",
      protocol: providerId === "openai" ? ("openai" as const) : ("anthropic" as const),
    }))
    const rateLimited = Object.assign(new Error("rate limited"), { statusCode: 429 })
    const impl = jest
      .fn()
      .mockImplementationOnce(() => {
        throw rateLimited
      })
      .mockImplementationOnce(fakeStream([{ type: "text-delta", text: "fallback" }]))

    const { events, promise } = run({
      sendOptions: {
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        turnId: "t1",
        routingPlan: routingPlan(),
        traceId: "a".repeat(32),
        spanId: "b".repeat(16),
      } as SendOptions,
      streamTextImpl: impl as never,
    })
    await promise

    // Each candidate's outcome is recorded against it, once.
    expect(mockRecordProviderOutcome.mock.calls).toEqual([
      [
        expect.objectContaining({
          providerId: "anthropic",
          modelId: "claude-sonnet-4-6",
          ok: false,
          httpStatus: 429,
          sessionId: "s1",
          traceId: "a".repeat(32),
          parentSpanId: "b".repeat(16),
        }),
      ],
      [expect.objectContaining({ providerId: "openai", modelId: "gpt-5.6", ok: true })],
    ])
    // The renderer leaves the turn's outcome to the engine.
    expect(isTurnOutcomeClaimed("s1", "t1")).toBe(true)
    // The result names who actually served the turn.
    const result = events
      .filter((e) => e.type === "event")
      .map((e) => (e as { event: Record<string, unknown> }).event)
      .find((e) => e.type === "result")
    expect(result?.served_by).toEqual({
      provider_id: "openai",
      model_id: "gpt-5.6",
      fallback_attempts: 1,
      fallback_reason: "fallback-transient:rate-limit",
    })
  })

  it("takes a prompt that is too long to the mapping's own list for it", async () => {
    mockResolve.mockImplementation((_settings, providerId, account) => ({
      ...resolved,
      providerId: providerId!,
      ...account,
    }))
    const impl = jest
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("prompt is too long: 210000 tokens > 200000 maximum")
      })
      .mockImplementationOnce(fakeStream([{ type: "text-delta", text: "read it all" }]))
    const { events, promise } = run({
      sendOptions: {
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        routingPlan: {
          ...routingPlan(),
          specialFallbacks: {
            contextWindowExceeded: [{ providerId: "google", modelId: "long-context" }],
          },
        },
      } as SendOptions,
      streamTextImpl: impl as never,
    })
    await promise
    expect(mockResolve.mock.calls.map((call) => call[1])).toEqual(["anthropic", "google"])
    expect(events.at(-1)).toMatchObject({
      result: {
        served_by: {
          provider_id: "google",
          model_id: "long-context",
          fallback_reason: "fallback-context",
        },
      },
    })
  })

  it("ends a Stop mid-stream as a stop, never as a finished answer (F03)", async () => {
    const abort = new AbortController()
    const events: ClaudeEvent[] = []
    await runStandaloneTurn({
      sessionId: "s1",
      messages: [],
      sendOptions: {} as SendOptions,
      emit: (event) => {
        events.push(event)
        if (JSON.stringify(event).includes("half")) abort.abort()
      },
      signal: abort.signal,
      streamTextImpl: fakeStream([
        { type: "text-delta", text: "half" },
        { type: "text-delta", text: " more" },
      ]),
    })
    const result = events
      .filter((e) => e.type === "event")
      .map((e) => (e as { event: Record<string, unknown> }).event)
      .find((e) => e.type === "result")
    // The partial spend is still reported, as a stop the classifier reads as
    // unfinished.
    expect(result).toMatchObject({ terminal_reason: "aborted_streaming", is_error: false })
    expect(events.at(-1)).toEqual(STOPPED_END)
    expect(mockRecordProviderOutcome).not.toHaveBeenCalled()
  })

  it("fails closed before resending private history to a fallback provider", async () => {
    // Match the actual content. Derived context may be checked just once per turn.
    mockPiiPrivateToken = "alice@example.com"
    const impl = jest.fn().mockImplementationOnce(() => {
      throw new Error("primary unavailable")
    })

    const { events, promise } = run({
      messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "alice@example.com" }] }],
      sendOptions: { routingPlan: routingPlan() } as SendOptions,
      streamTextImpl: impl as never,
    })
    await promise

    expect(impl).toHaveBeenCalledTimes(1)
    expect(events.at(-1)).toMatchObject({
      type: "session_ended",
      error: expect.stringContaining("private data"),
    })
  })

  it("fails closed before sending derived system context to the first provider", async () => {
    mockPiiSafe = false
    const impl = jest.fn(fakeStream([{ type: "text-delta", text: "never sent" }]))

    const { events, promise } = run({
      sendOptions: { systemPrompt: "Local transcript with alice@example.com" } as SendOptions,
      streamTextImpl: impl as never,
    })
    await promise

    expect(impl).not.toHaveBeenCalled()
    expect(events.at(-1)).toMatchObject({
      type: "session_ended",
      error: expect.stringContaining("derived context contains private data"),
    })
  })

  it("never replays a routed standalone turn after visible output commits it", async () => {
    const impl = (() => ({
      stream: (async function* () {
        yield { type: "text-delta", text: "partial" }
        throw new Error("failed after output")
      })(),
      usage: Promise.resolve(undefined),
    })) as never

    const { events, promise } = run({
      sendOptions: { routingPlan: routingPlan() } as SendOptions,
      streamTextImpl: impl,
    })
    await promise

    expect(mockResolve).toHaveBeenCalledTimes(1)
    expect(events.at(-1)).toMatchObject({
      type: "session_ended",
      error: "failed after output",
    })
  })

  it("treats an aborted turn as a clean stop (no error)", async () => {
    const controller = new AbortController()
    controller.abort()
    const events: ClaudeEvent[] = []
    await runStandaloneTurn({
      sessionId: "s1",
      messages: [],
      sendOptions: {} as SendOptions,
      emit: (e) => {
        events.push(e)
      },
      signal: controller.signal,
      streamTextImpl: (() => {
        const err = new Error("aborted")
        err.name = "AbortError"
        throw err
      }) as never,
    })
    expect(events.at(-1)).toEqual(STOPPED_END)
    expect(events.some((e) => e.type === "session_ended" && "error" in e && e.error)).toBe(false)
  })

  it("passes the composed system prompt and resolved model to streamText", async () => {
    const streamSpy = jest.fn(fakeStream([{ type: "text-delta", text: "x" }]))
    await run({
      streamTextImpl: streamSpy as never,
      sendOptions: { systemPrompt: "SYS" } as SendOptions,
    }).promise
    // The composed prompt travels as a SystemModelMessage list, not a bare
    // string, so per-segment providerOptions survive the AI SDK 7 split.
    expect(streamSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        instructions: [{ role: "system", content: "SYS" }],
        model: { __model: true },
      })
    )
  })

  it("omits the system field when there is no system prompt", async () => {
    const streamSpy = jest.fn(fakeStream([{ type: "text-delta", text: "x" }]))
    await run({ streamTextImpl: streamSpy as never, sendOptions: {} as SendOptions }).promise
    expect(streamSpy.mock.calls[0][0]).not.toHaveProperty("instructions")
  })

  it("falls back to the real `ai` streamText when no impl is injected", async () => {
    ;(streamText as unknown as jest.Mock).mockReturnValue({
      stream: (async function* () {
        yield { type: "text-delta", text: "viaAi" }
      })(),
      usage: Promise.resolve({ promptTokens: 1, completionTokens: 1 }),
    })
    const events: ClaudeEvent[] = []
    await runStandaloneTurn({
      sessionId: "s1",
      messages: [],
      sendOptions: {} as SendOptions,
      emit: (e) => {
        events.push(e)
      },
      signal: new AbortController().signal,
    })
    expect(streamText).toHaveBeenCalled()
    expect(events.at(-1)).toEqual(CLEAN_END)
  })

  it("uses a default message when the unresolved reason is empty", async () => {
    mockResolve.mockReturnValue({ kind: "unresolved", reason: "", attemptedProviderIds: [] })
    const { events, promise } = run()
    await promise
    expect(events[0]).toMatchObject({ error: expect.stringContaining("No model provider") })
  })

  it("breaks out of the stream loop when the signal is already aborted", async () => {
    const controller = new AbortController()
    controller.abort()
    const events: ClaudeEvent[] = []
    await runStandaloneTurn({
      sessionId: "s1",
      messages: [],
      sendOptions: {} as SendOptions,
      emit: (e) => {
        events.push(e)
      },
      signal: controller.signal,
      streamTextImpl: fakeStream([{ type: "text-delta", text: "never-seen" }]),
    })
    // No assistant snapshot streamed (loop broke at the first guard), clean end.
    const snapshots = events.filter(
      (e) => e.type === "event" && (e as { event?: { type?: string } }).event?.type === "assistant"
    )
    expect(snapshots).toHaveLength(0)
    expect(events.at(-1)).toEqual(STOPPED_END)
  })

  it("stringifies a non-Error thrown value in session_ended.error", async () => {
    const { events, promise } = run({
      streamTextImpl: (() => {
        throw "string failure"
      }) as never,
    })
    await promise
    expect(events.at(-1)).toMatchObject({ type: "session_ended", error: "string failure" })
  })

  it("still seals cleanly when the usage promise rejects", async () => {
    const stream = (() => ({
      stream: (async function* () {
        yield { type: "text-delta", text: "hi" }
      })(),
      usage: Promise.reject(new Error("no usage")),
    })) as never
    const { events, promise } = run({ streamTextImpl: stream })
    await promise
    expect(events.at(-1)).toEqual(CLEAN_END)
  })

  // === Tool loop (BYOK parity) ============================================
  //
  // Standalone mode used to be a plain completion: no tools, no steps. These
  // pin that a turn carrying a renderer-executable manifest now actually runs
  // an agent loop, and that a turn without one stays single-shot.

  const manifest = [
    {
      name: "web_search",
      description: "Search the web",
      jsonSchema: { type: "object", properties: { query: { type: "string" } } },
      pluginId: "cognia-web-builtin",
    },
  ]

  it("hands the renderer tool manifest and a step ceiling to streamText", async () => {
    const impl = jest.fn(fakeStream([{ type: "text-delta", text: "hi" }]) as never)
    const { promise } = run({
      sendOptions: { systemPrompt: "be nice", pluginTools: manifest } as SendOptions,
      streamTextImpl: impl as never,
    })
    await promise

    const args = (impl as unknown as jest.Mock).mock.calls[0][0]
    expect(Object.keys(args.tools)).toEqual(["web_search"])
    expect(args.tools.web_search.description).toBe("Search the web")
    expect(args.stopWhen.__stopAfterSteps).toBe(8)
  })

  it("runs the loop for the step budget the turn was configured with", async () => {
    const impl = jest.fn(fakeStream([{ type: "text-delta", text: "hi" }]) as never)
    const { promise } = run({
      sendOptions: { pluginTools: manifest, maxTurns: 40 } as SendOptions,
      streamTextImpl: impl as never,
    })
    await promise
    expect((impl as unknown as jest.Mock).mock.calls[0][0].stopWhen.__stopAfterSteps).toBe(40)
  })

  it("stays single-shot when the turn carries no tools", async () => {
    const impl = jest.fn(fakeStream([{ type: "text-delta", text: "hi" }]) as never)
    const { promise } = run({ streamTextImpl: impl as never })
    await promise

    const args = (impl as unknown as jest.Mock).mock.calls[0][0]
    expect(args).not.toHaveProperty("tools")
    expect(args).not.toHaveProperty("stopWhen")
  })

  it("sanitizes prior transcript names for the provider and restores streamed names", async () => {
    const impl = jest.fn(
      fakeStream([
        { type: "tool-call", toolCallId: "new-ocr", toolName: "ocr_extract_2", input: {} },
        { type: "tool-result", toolCallId: "new-ocr", output: "text" },
      ]) as never
    )
    const prior = [
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "prior", toolName: "ocr.extract", input: {} }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "prior",
            toolName: "ocr.extract",
            output: { type: "text", value: "prior result" },
          },
        ],
      },
    ]
    const { promise, events } = run({
      messages: prior as never,
      streamTextImpl: impl as never,
      sendOptions: {
        pluginTools: ["ocr.extract", "ocr_extract"].map((name) => ({ ...manifest[0], name })),
      },
    })
    await promise
    expect(impl).toHaveBeenCalled()
    const args = impl.mock.calls[0][0] as unknown as {
      messages: Array<{ content: Array<{ toolName?: string }> }>
    }
    expect(
      args.messages.flatMap((message) => message.content).map((part) => part.toolName)
    ).toEqual(["ocr_extract_2", "ocr_extract_2"])
    expect(prior[0].content[0].toolName).toBe("ocr.extract")
    expect(events).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({
          type: "assistant",
          message: expect.objectContaining({
            content: expect.arrayContaining([expect.objectContaining({ name: "ocr.extract" })]),
          }),
        }),
      })
    )
  })

  it("refuses unattended permission profiles before a provider is called", async () => {
    const impl = jest.fn(fakeStream([]))
    const { promise, events } = run({
      streamTextImpl: impl as never,
      sendOptions: { permissionProfile: { workspace: "sandbox" } } as SendOptions,
    })
    await promise
    expect(events).toContainEqual({
      type: "capability_error",
      sessionId: "s1",
      capability: "tools.permission-policy",
      command: "send",
    })
    expect(impl).not.toHaveBeenCalled()
  })

  it("runs an ordinary project turn with confinement, process sandbox and GitHub enforcement", async () => {
    const impl = jest.fn(fakeStream([{ type: "text-delta", text: "project answer" }]))
    const { promise, events } = run({
      streamTextImpl: impl as never,
      sendOptions: {
        cwd: "/workspace",
        confinement: { enabled: true, roots: ["/workspace"] },
        builtinProcessSandbox: {
          launcher: "sandbox",
          writableRoots: ["/workspace"],
          readableRoots: [],
          network: false,
        },
        alwaysExplicitGithubWritesMode: "enforce",
        pluginTools: manifest,
      },
    })
    await promise
    expect(impl).toHaveBeenCalled()
    expect(events.some((event) => event.type === "capability_error")).toBe(false)
    expect(events.at(-1)).toEqual(CLEAN_END)
  })

  it("sanitizes tools a provider would reject without dropping them", async () => {
    const warn = jest.spyOn(loggers.chat, "warn").mockImplementation(() => {})
    const impl = jest.fn(fakeStream([{ type: "text-delta", text: "hi" }]) as never)
    const { promise } = run({
      sendOptions: {
        pluginTools: [...manifest, { ...manifest[0], name: "not a valid name" }],
      } as SendOptions,
      streamTextImpl: impl as never,
    })
    await promise

    const args = (impl as unknown as jest.Mock).mock.calls[0][0]
    // The standalone tool builder sorts the sanitized names for a stable cache prefix.
    expect(Object.keys(args.tools)).toEqual(["not_a_valid_name", "web_search"])
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it("maps a tool call and its result into renderer envelopes", async () => {
    const { events, promise } = run({
      sendOptions: { pluginTools: manifest } as SendOptions,
      streamTextImpl: fakeStream([
        { type: "start-step" },
        { type: "tool-call", toolCallId: "c1", toolName: "web_search", input: { query: "x" } },
        { type: "tool-result", toolCallId: "c1", output: { hits: 2 } },
        { type: "finish-step" },
        { type: "text-delta", text: "found it" },
      ]),
    })
    await promise

    const serialized = JSON.stringify(events)
    expect(serialized).toContain("tool_use")
    expect(serialized).toContain("web_search")
    expect(serialized).toContain("tool_result")
    expect(events.at(-1)).toEqual(CLEAN_END)
  })

  it("retries the same provider when the stream finishes on network_error with no output", async () => {
    const impl = jest
      .fn()
      .mockImplementationOnce(fakeStream([{ type: "start" }], undefined, "network_error"))
      .mockImplementationOnce(fakeStream([{ type: "text-delta", text: "ok" }], undefined, "stop"))
    const { events, promise } = run({ streamTextImpl: impl as never })
    await promise

    expect(impl).toHaveBeenCalledTimes(2)
    expect(events.at(-1)).toEqual(CLEAN_END)
  })

  it("surfaces an error once same-provider finish retries are exhausted", async () => {
    const impl = jest
      .fn()
      .mockImplementation(fakeStream([{ type: "start" }], undefined, "network_error"))
    const { events, promise } = run({ streamTextImpl: impl as never })
    await promise

    // 1 initial attempt + FINISH_RETRY_MAX_ATTEMPTS retries, then a real error.
    expect(impl).toHaveBeenCalledTimes(3)
    const ended = events.at(-1)
    expect(ended?.type).toBe("session_ended")
    expect((ended as { error?: string }).error).toContain("network_error")
  })

  it("accepts partial output instead of retrying when a delta was already committed", async () => {
    const impl = jest
      .fn()
      .mockImplementation(
        fakeStream([{ type: "text-delta", text: "partial" }], undefined, "unknown")
      )
    const { events, promise } = run({ streamTextImpl: impl as never })
    await promise

    expect(impl).toHaveBeenCalledTimes(1)
    expect(events.at(-1)).toEqual(CLEAN_END)
  })

  it("does not retry a definitive stop finish", async () => {
    const impl = jest.fn().mockImplementation(fakeStream([{ type: "start" }], undefined, "stop"))
    const { events, promise } = run({ streamTextImpl: impl as never })
    await promise

    expect(impl).toHaveBeenCalledTimes(1)
    expect(events.at(-1)).toEqual(CLEAN_END)
    expect(events.at(-1)).toMatchObject({
      result: { is_error: true, subtype: "error_during_execution" },
    })
  })

  it("falls back to the next routing candidate after same-provider retries fail", async () => {
    const impl = jest
      .fn()
      .mockImplementation(fakeStream([{ type: "start" }], undefined, "network_error"))
    const { events, promise } = run({
      sendOptions: { routingPlan: routingPlan() } as SendOptions,
      streamTextImpl: impl as never,
    })
    await promise

    // anthropic: 1 + 2 retries, then openai: 1 + 2 retries → all non-answer.
    expect(impl).toHaveBeenCalledTimes(6)
    const ended = events.at(-1)
    expect((ended as { error?: string }).error).toContain("network_error")
  })
})

// === Real AI SDK result promises in the webview runtime ======================
//
// These drive the REAL `streamText` against a mock language model. In a
// browser/Capacitor webview the SDK's `isNodeRuntime()` is false, and on that
// path it opens no tracing-channel context yet never observes the `completion`
// promise it derived from the result's usage. A failed or aborted stream then
// rejects that orphan (NoOutputGeneratedError / the abort reason) as an
// unhandled rejection. Jest 30's circus fails the running test on any
// unhandled rejection Node reports while it runs, so each test drains one
// macrotask after the turn to let Node report before the test ends.
describe("runStandaloneTurn with the real AI SDK stream (webview runtime)", () => {
  const actualAi = jest.requireActual<typeof import("ai")>("ai")
  const mockModel = createFeatureProviderModel as jest.MockedFunction<
    typeof createFeatureProviderModel
  >
  // `convertToModelMessages` is identity-mocked above, so the history is
  // handed to `streamText` as-is and must already be model-message shaped.
  const history = [
    { role: "user", content: [{ type: "text", text: "hello" }] },
  ] as unknown as UIMessage[]

  let releaseDescriptor: PropertyDescriptor | undefined
  beforeEach(() => {
    // The webview `process` polyfill carries no `release`, which is exactly
    // what the SDK's `isNodeRuntime()` probes.
    releaseDescriptor = Object.getOwnPropertyDescriptor(process, "release")
    Object.defineProperty(process, "release", { configurable: true, value: undefined })
  })
  afterEach(() => {
    if (releaseDescriptor) Object.defineProperty(process, "release", releaseDescriptor)
  })

  const drainRejectionReports = () => new Promise<void>((resolve) => setImmediate(resolve))

  it.each([
    ["tool-calls", false],
    ["length", false],
    ["tool-calls", true],
  ] as const)(
    "reports real SDK %s termination with its real terminal state (ledgered=%s)",
    async (reason, ledgered) => {
      let calls = 0
      const meter = jest.mocked(handleRouterFusionSidecarFrame)
      if (ledgered)
        meter.mockImplementation(async (frame, io) => {
          if (frame.type === "call_reserve_request")
            await io!.decide!(frame.sessionId, frame.requestId, {
              decision: "granted",
              attemptId: "attempt-" + frame.logicalStepId,
            })
        })
      const model = new MockLanguageModelV4({
        doStream: async () => {
          calls++
          const parts: LanguageModelV4StreamPart[] =
            reason === "tool-calls"
              ? [{ type: "tool-call", toolCallId: `tc${calls}`, toolName: "fixture", input: "{}" }]
              : [
                  { type: "text-start", id: "text" },
                  { type: "text-delta", id: "text", delta: "partial" },
                  { type: "text-end", id: "text" },
                ]
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({ type: "stream-start", warnings: [] })
                for (const part of parts) controller.enqueue(part)
                controller.enqueue({
                  type: "finish",
                  finishReason: { unified: reason, raw: reason },
                  usage: {
                    inputTokens: {
                      total: 1,
                      noCache: 1,
                      cacheRead: undefined,
                      cacheWrite: undefined,
                    },
                    outputTokens: { total: 1, text: 1, reasoning: undefined },
                  },
                })
                controller.close()
              },
            }),
          }
        },
      })
      mockModel.mockReturnValueOnce(model as never)
      const { events, promise } = run({
        messages: history,
        streamTextImpl: actualAi.streamText,
        sendOptions: {
          ...(ledgered
            ? {
                provider: "anthropic",
                model: "claude-sonnet-4-6",
                ledger: { runId: "run", deploymentId: "deployment", transportAttempts: 2 },
              }
            : {}),
          permissionMode: "bypassPermissions",
          pluginTools: [
            {
              name: "fixture",
              description: "Fixture",
              pluginId: "fixture",
              jsonSchema: { type: "object" },
            },
          ],
        },
      })
      await promise
      const result = events.find((event) => event.type === "event" && event.event.type === "result")
      expect(result).toMatchObject({
        event: {
          subtype: reason === "tool-calls" ? "error_max_turns" : "success",
          is_error: reason === "tool-calls",
          num_turns: reason === "tool-calls" ? 8 : 1,
          stop_reason: reason === "length" ? "max_tokens" : null,
        },
      })
      expect(calls).toBe(reason === "tool-calls" ? 8 : 1)
      if (ledgered) {
        expect(meter.mock.calls.map(([frame]) => frame)).toMatchObject(
          Array.from({ length: calls }, (_, i) => [
            { type: "call_reserve_request", logicalStepId: "leg:" + (i + 1) },
            {
              type: "call_attempt_result",
              attemptId: "attempt-leg:" + (i + 1),
              status: "succeeded",
              usage: { inputTokens: 1, outputTokens: 1 },
            },
          ]).flat()
        )
      } else expect(meter).not.toHaveBeenCalled()
      expect(events.at(-1)).toEqual(CLEAN_END)
      await drainRejectionReports()
    }
  )

  it("refuses an oversized current request before the first provider call or reservation", async () => {
    const doStream = jest.fn(async () => {
      throw new Error("must not call")
    })
    mockModel.mockReturnValueOnce(new MockLanguageModelV4({ doStream }) as never)
    const { events, promise } = run({
      messages: [{ role: "user", content: "你好".repeat(500) }] as unknown as UIMessage[],
      sendOptions: { compaction: { enabled: true, contextWindow: 100 } } as SendOptions,
      streamTextImpl: actualAi.streamText,
    })
    await promise
    expect(events.at(-1)).toMatchObject({ error: expect.stringContaining("context window") })
    expect(doStream).not.toHaveBeenCalled()
    expect(mockRecordProviderOutcome).not.toHaveBeenCalled()
    expect(handleRouterFusionSidecarFrame).not.toHaveBeenCalled()
  })

  it("rechecks the readers when a slow reservation returns before dispatch", async () => {
    const root = await startToolExecutionRun("s1", { localAuthorization: LOCAL_PERSON_RUN })
    const doStream = jest.fn(async () => {
      throw new Error("must not dispatch")
    })
    mockModel.mockReturnValueOnce(new MockLanguageModelV4({ doStream }) as never)
    const meter = jest.mocked(handleRouterFusionSidecarFrame)
    meter.mockImplementationOnce(async (frame, io) => {
      if (frame.type === "call_reserve_request") {
        await recordAbsorbedRequester(root.id, {
          kind: "platform",
          platform: "lark",
          adapterId: "a",
          remoteUserId: "other",
        })
        await io!.decide!(frame.sessionId, frame.requestId, { decision: "granted", attemptId: "a" })
      }
    })
    const { promise } = run({
      executionRunId: root.id,
      messages: [personalHistoryMessage, ...history] as never,
      sendOptions: {
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        ledger: { runId: "run", deploymentId: "deployment", transportAttempts: 2 },
      },
      streamTextImpl: actualAi.streamText,
    })
    await promise
    expect(meter.mock.calls[0]?.[0]).toMatchObject({ type: "call_reserve_request" })
    expect(doStream).not.toHaveBeenCalled()
    expect(meter.mock.calls[1]?.[0]).toMatchObject({
      type: "call_attempt_result",
      attemptId: "a",
      errorClass: "not_sent",
    })
    expect(meter).toHaveBeenCalledTimes(2)
  })

  it("obeys a chat ledger refusal before the real SDK provider call and cannot fall through", async () => {
    const doStream = jest.fn(async () => {
      throw new Error("must not call")
    })
    mockModel.mockReturnValueOnce(new MockLanguageModelV4({ doStream }) as never)
    jest.mocked(handleRouterFusionSidecarFrame).mockImplementationOnce(async (frame, io) => {
      if (frame.type === "call_reserve_request")
        await io!.decide!(frame.sessionId, frame.requestId, {
          decision: "refused",
          code: "CAP_EXHAUSTED",
        })
    })
    const { events, promise } = run({
      messages: history,
      sendOptions: {
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        routingPlan: routingPlan(),
        ledger: { runId: "run", deploymentId: "deployment", transportAttempts: 2 },
      },
      streamTextImpl: actualAi.streamText,
    })
    await promise
    expect(events.at(-1)).toMatchObject({ routerFusionRefusal: { code: "CAP_EXHAUSTED" } })
    expect(doStream).not.toHaveBeenCalled()
    expect(handleRouterFusionSidecarFrame).toHaveBeenCalledTimes(1)
  })

  it("denies the real SDK model step before any provider call", async () => {
    registerInterceptor(
      createInterceptorRegistration({
        pluginId: "guard",
        pointId: "agent.turn.decide",
        semantic: "guard",
        source: "interceptors",
        handler: (() => {
          const { pluginExecutionContext } = jest.requireActual(
            "@/lib/plugin/core/invocation-identity"
          )
          expect(pluginExecutionContext("guard")).toMatchObject({
            sessionId: "s1",
            executionRunId: "standalone-private-run",
          })
          return { decision: "deny", reason: "Turn denied by policy" }
        }) as never,
      })
    )
    const doStream = jest.fn(async () => {
      throw new Error("Provider must not be called")
    })
    mockModel.mockReturnValueOnce(new MockLanguageModelV4({ doStream }) as never)
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {})
    const { events, promise } = run({
      messages: history,
      executionRunId: "standalone-private-run",
      streamTextImpl: actualAi.streamText,
    })
    await promise
    expect(doStream).not.toHaveBeenCalled()
    expect(events.at(-1)).toMatchObject({
      type: "session_ended",
      error: expect.stringContaining("Turn denied by policy"),
    })
    consoleError.mockRestore()
  })

  it("aborts the real provider stream after strict projection refusal", async () => {
    registerInterceptor(
      createInterceptorRegistration({
        pluginId: "projector",
        pointId: "model.stream.transform",
        semantic: "transform",
        source: "interceptors",
        failurePolicy: "fail-closed",
        handler: (() => {
          const { pluginExecutionContext } = jest.requireActual(
            "@/lib/plugin/core/invocation-identity"
          )
          expect(pluginExecutionContext("projector")).toMatchObject({
            sessionId: "s1",
            executionRunId: "stream-private-run",
          })
          throw new Error("projection refused")
        }) as never,
      })
    )
    const model = abortableStreamModel()
    const dispatch = jest.spyOn(model, "doStream")
    mockModel.mockReturnValueOnce(model as never)
    const { events, promise } = run({
      messages: history,
      executionRunId: "stream-private-run",
      streamTextImpl: actualAi.streamText,
    })
    await promise
    expect(dispatch.mock.calls[0][0].abortSignal?.aborted).toBe(true)
    expect(events.at(-1)).toMatchObject({
      code: "PLUGIN_INTERCEPTOR_REFUSED",
      error: expect.stringContaining("projection refused"),
    })
    await drainRejectionReports()
  })

  it("reports a provider auth failure without leaking an unhandled rejection", async () => {
    // The SDK's default `onError` logs the provider error; the turn reports it.
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {})
    mockModel.mockReturnValueOnce(
      new MockLanguageModelV4({
        doStream: async () => {
          throw new actualAi.APICallError({
            message: "invalid api key",
            url: "https://api.anthropic.test/v1/messages",
            requestBodyValues: {},
            statusCode: 401,
            isRetryable: false,
          })
        },
      }) as never
    )

    const { events, promise } = run({
      messages: history,
      streamTextImpl: actualAi.streamText,
    })
    await promise
    await drainRejectionReports()

    expect(events.at(-1)).toEqual({
      type: "session_ended",
      sessionId: "s1",
      error: "invalid api key",
      // The real SDK's APICallError status survives to the renderer, which
      // classifies on it before it reads the text.
      httpStatus: 401,
    })
    consoleError.mockRestore()
  })

  it("seals a mid-stream abort cleanly without leaking an unhandled rejection", async () => {
    mockModel.mockReturnValueOnce(
      new MockLanguageModelV4({
        doStream: async ({ abortSignal }) => ({
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "stream-start", warnings: [] })
              controller.enqueue({ type: "text-start", id: "t1" })
              controller.enqueue({ type: "text-delta", id: "t1", delta: "partial answer" })
              // Like a fetch body, the live stream errors with the abort reason.
              abortSignal?.addEventListener("abort", () => controller.error(abortSignal.reason), {
                once: true,
              })
            },
          }),
        }),
      }) as never
    )

    const abort = new AbortController()
    const events: ClaudeEvent[] = []
    await runStandaloneTurn({
      sessionId: "s1",
      messages: history,
      sendOptions: {} as SendOptions,
      emit: (event) => {
        events.push(event)
        // The user presses Stop as soon as the first streamed text reaches the
        // renderer (a `stream_event` text delta, not yet a sealed snapshot).
        if (!abort.signal.aborted && JSON.stringify(event).includes("partial answer")) {
          abort.abort()
        }
      },
      signal: abort.signal,
      streamTextImpl: actualAi.streamText,
    })
    await drainRejectionReports()

    expect(abort.signal.aborted).toBe(true)
    expect(JSON.stringify(events)).toContain("partial answer")
    expect(events.at(-1)).toEqual(STOPPED_END)
  })
})

describe("runStandaloneTurn model-call spans", () => {
  const TRACE = { traceId: "a".repeat(32), spanId: "b".repeat(16) }
  let spans: AgentTraceSpan[] = []
  beforeEach(() => {
    spans = []
    setAgentTraceWriter((span) => spans.push(span))
  })
  afterEach(() => setAgentTraceWriter(null))
  const chats = () => spans.filter((span) => span.operationName === "chat")
  const step = (finishReason: string, input: number, output: number) => [
    { type: "start-step", request: {}, warnings: [] },
    { type: "text-delta", text: "answer text" },
    {
      type: "finish-step",
      finishReason,
      usage: { inputTokens: input, outputTokens: output },
      response: { modelId: "served-model" },
    },
  ]

  it("records the served attempt's calls under the root, and a failed attempt once", async () => {
    mockResolve.mockImplementation((_settings, providerId) => ({
      ...resolved,
      providerId: providerId ?? "anthropic",
      protocol: providerId === "openai" ? ("openai" as const) : ("anthropic" as const),
    }))
    const impl = jest
      .fn()
      .mockImplementationOnce(() => {
        throw Object.assign(new Error("rate limited"), { statusCode: 429 })
      })
      .mockImplementationOnce(fakeStream([...step("tool-calls", 30, 5), ...step("stop", 20, 9)]))

    await run({
      sendOptions: {
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        routingPlan: routingPlan(),
        ...TRACE,
      } as SendOptions,
      streamTextImpl: impl as never,
    }).promise

    // The failed first candidate is the provider outcome's span, not a call span too.
    expect(mockRecordProviderOutcome).toHaveBeenCalledTimes(2)
    expect(chats()).toHaveLength(2)
    for (const span of chats()) {
      expect(span).toMatchObject({
        traceId: TRACE.traceId,
        parentSpanId: TRACE.spanId,
        providerName: "openai",
        requestModel: "gpt-5.6",
        responseModel: "served-model",
        status: "ok",
        metadata: {
          providerId: "openai",
          accountingScope: "component",
          attempt: 2,
          routingFallback: true,
        },
      })
    }
    expect(chats().map((span) => [span.metadata?.stepIndex, span.usage?.inputTokens])).toEqual([
      [1, 30],
      [2, 20],
    ])
    expect(JSON.stringify(chats())).not.toContain("answer text")
  })

  it("ends the call a Stop interrupted as incomplete", async () => {
    const abort = new AbortController()
    await runStandaloneTurn({
      sessionId: "s1",
      messages: [],
      sendOptions: { ...TRACE } as SendOptions,
      emit: (event) => {
        if (JSON.stringify(event).includes("half")) abort.abort()
      },
      signal: abort.signal,
      streamTextImpl: fakeStream([
        { type: "start-step" },
        { type: "text-delta", text: "half" },
        { type: "text-delta", text: " more" },
      ]),
    })
    expect(chats()).toEqual([
      expect.objectContaining({ status: "incomplete", finishReasons: ["aborted"] }),
    ])
  })

  it("records nothing for a turn without a root to sit under", async () => {
    await run({ streamTextImpl: fakeStream(step("stop", 1, 1)) }).promise
    expect(chats()).toHaveLength(0)
  })

  it("enforces routingFallbackEnabled, non-transient 401 refusal, and per-class retryPolicy budget=0", async () => {
    try {
      // 1. routingFallbackEnabled === false
      mockSettings = { routingFallbackEnabled: false }
      const implDisabled = jest.fn().mockImplementation(() => {
        throw Object.assign(new Error("rate limited"), { statusCode: 429 })
      })
      await run({
        sendOptions: { routingPlan: routingPlan() } as SendOptions,
        streamTextImpl: implDisabled as never,
      }).promise
      expect(implDisabled).toHaveBeenCalledTimes(1)

      // 2. Permanent 401 unauthorized error does not fall back
      mockSettings = { routingFallbackEnabled: true }
      const impl401 = jest.fn().mockImplementation(() => {
        throw Object.assign(new Error("Unauthorized"), { statusCode: 401 })
      })
      await run({
        sendOptions: { routingPlan: routingPlan() } as SendOptions,
        streamTextImpl: impl401 as never,
      }).promise
      expect(impl401).toHaveBeenCalledTimes(1)

      // 3. Per-class retryPolicy maxRetries: 0 blocks 429 fallback
      const impl429Zero = jest.fn().mockImplementation(() => {
        throw Object.assign(new Error("rate limited"), { statusCode: 429 })
      })
      await run({
        sendOptions: {
          routingPlan: {
            ...routingPlan(),
            retryPolicy: { "rate-limit": { maxRetries: 0 } },
          },
        } as SendOptions,
        streamTextImpl: impl429Zero as never,
      }).promise
      expect(impl429Zero).toHaveBeenCalledTimes(1)
    } finally {
      mockSettings = {}
    }
  })
})

it("aborts an in-flight standalone request at the run deadline and reports it as a failure", async () => {
  jest.useFakeTimers()
  try {
    const stream = jest.fn((_options: { abortSignal: AbortSignal }) => ({
      stream: (async function* () {
        yield { type: "text-delta", text: "first" }
        await new Promise((resolve) => setTimeout(resolve, 100))
        yield { type: "text-delta", text: "too late" }
      })(),
      finishReason: Promise.resolve("stop"),
    }))
    const { promise, events } = run({
      sendOptions: { runBudget: { deadlineAt: Date.now() + 25 } } as SendOptions,
      streamTextImpl: stream as never,
    })
    await jest.advanceTimersByTimeAsync(30)
    expect(stream.mock.calls[0][0].abortSignal.aborted).toBe(true)
    await jest.advanceTimersByTimeAsync(100)
    await promise
    expect(JSON.stringify(events)).not.toContain("too late")
    expect(events.at(-1)).toMatchObject({
      type: "session_ended",
      error: expect.stringContaining("deadline"),
    })
  } finally {
    jest.useRealTimers()
  }
})
