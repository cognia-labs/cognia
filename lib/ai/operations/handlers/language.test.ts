/** @jest-environment node */
jest.mock("@/lib/ai/ledgered-model-call", () => ({
  ...jest.requireActual("@/lib/ai/ledgered-model-call"),
}))
jest.mock("@/lib/router-fusion/gate/current-settings", () => ({
  currentRouterFusionGateSettings: async () => null,
}))
jest.mock("./ai-sdk-surface", () => ({
  generateTextGated: jest.fn(),
  streamTextGated: jest.fn(),
  generateObjectGated: jest.fn(),
  jsonSchemaTool: jest.fn((definition: unknown) => ({ tool: definition })),
  jsonSchemaOf: jest.fn((schema: unknown) => ({ schema })),
}))
const surface = jest.requireMock("./ai-sdk-surface") as Record<string, jest.Mock>
jest.mock("@/lib/ai/provider-consumption", () => ({
  createFeatureProviderModel: jest.fn((resolved: { model: string }) => ({
    modelId: resolved.model,
  })),
}))
const consumption = jest.requireMock("@/lib/ai/provider-consumption") as {
  createFeatureProviderModel: jest.Mock
}

import {
  languageGenerateOutput,
  languageStreamOutput,
  languageStructuredOutputOutput,
  type ProviderOperationId,
} from "@cognia/provider-types"
import type { ResolvedProvider } from "@/lib/ai/provider-consumption"

import { ProviderOperationFailureError } from "../failure"
import { getProviderOperationDescriptor } from "../manifest"
import {
  LANGUAGE_HANDLERS,
  finishReasonOf,
  languageGenerateHandler,
  languageStreamHandler,
  languageToolsHandler,
  toModelMessages,
} from "./language"

const provider: ResolvedProvider = {
  kind: "resolved",
  providerId: "openai",
  protocol: "openai",
  apiKey: "k",
  baseURL: "https://a/v1",
  model: "configured",
  isCustomProvider: false,
  useProxy: false,
}
const settings = { defaultProvider: "openai", providers: {}, customProviders: [] }
const user = [{ role: "user" as const, content: "hi" }]

function ctx<T>(operationId: ProviderOperationId, input: T) {
  return {
    descriptor: getProviderOperationDescriptor(operationId)!,
    provider,
    settings,
    request: {
      operationId,
      scopes: ["provider:invoke" as const],
      surface: "sidecar" as const,
      input,
    },
  }
}

describe("language handlers", () => {
  beforeEach(() => jest.clearAllMocks())

  it("maps contract messages to SDK messages, tool results included", () => {
    expect(
      toModelMessages([
        { role: "system", content: [{ type: "text", text: "be brief" }] },
        { role: "user", content: "hi" },
        { role: "assistant", content: [{ type: "text", text: "call" }] },
        { role: "tool", name: "echo", toolCallId: "c1", content: "done" },
      ])
    ).toEqual([
      { role: "system", content: "be brief" },
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "text", text: "call" }] },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "c1",
            toolName: "echo",
            output: { type: "text", value: "done" },
          },
        ],
      },
    ])
    expect(finishReasonOf("unknown")).toBe("other")
    expect(finishReasonOf("tool-calls")).toBe("tool-calls")
  })

  it("generates over the requested model and answers in the contract shape", async () => {
    surface.generateTextGated.mockResolvedValueOnce({
      text: "out",
      finishReason: "stop",
      usage: { inputTokens: 3, outputTokens: 5 },
      toolCalls: [{ toolCallId: "c1", toolName: "t", input: { a: 1 } }],
      response: { modelId: "m1-2026" },
    })
    const output = await languageGenerateHandler.handler(
      ctx("language.generate", { model: "m1", messages: user, maxOutputTokens: 9, topP: 0.5 })
    )
    expect(consumption.createFeatureProviderModel).toHaveBeenCalledWith(
      expect.objectContaining({ model: "m1" })
    )
    expect(surface.generateTextGated).toHaveBeenCalledWith(
      expect.objectContaining({
        model: { modelId: "m1" },
        messages: user,
        maxOutputTokens: 9,
        topP: 0.5,
      })
    )
    expect(languageGenerateOutput.parse(output)).toEqual({
      model: "m1-2026",
      text: "out",
      finishReason: "stop",
      toolCalls: [{ id: "c1", name: "t", input: { a: 1 } }],
      usage: { inputTokens: 3, outputTokens: 5, totalTokens: 8 },
    })
    await expect(
      languageGenerateHandler.handler(ctx("language.generate", { model: "m1", messages: [] }))
    ).rejects.toThrow(ProviderOperationFailureError)
  })

  it("hoists system content into instructions instead of messages", async () => {
    // AI SDK 7 throws InvalidPromptError on a `{ role: "system" }` entry inside
    // `messages`, and `chatMessageSchema` accepts one at any position.
    surface.generateTextGated.mockResolvedValueOnce({
      text: "out",
      finishReason: "stop",
      usage: {},
      toolCalls: [],
    })
    await languageGenerateHandler.handler(
      ctx("language.generate", {
        model: "m",
        system: "be terse",
        messages: [
          { role: "system" as const, content: "you are a linter" },
          { role: "user" as const, content: "hi" },
        ],
      })
    )
    const args = surface.generateTextGated.mock.calls[0][0]
    expect(args.instructions).toEqual([
      { role: "system", content: "be terse" },
      { role: "system", content: "you are a linter" },
    ])
    expect(args.messages).toEqual([{ role: "user", content: "hi" }])
    expect(args.system).toBeUndefined()
    expect(args.allowSystemInMessages).toBeUndefined()
  })

  it("keeps an interleaved system turn in place and opts it back in", async () => {
    surface.streamTextGated.mockReturnValueOnce({
      textStream: (async function* () {})(),
      text: Promise.resolve(""),
      finishReason: Promise.resolve("stop"),
      usage: Promise.resolve({}),
    })
    await languageStreamHandler.handler(
      ctx("language.stream", {
        model: "m",
        messages: [
          { role: "system" as const, content: "head" },
          { role: "user" as const, content: "hi" },
          { role: "system" as const, content: "switch to bullets" },
          { role: "user" as const, content: "again" },
        ],
      })
    )
    const args = surface.streamTextGated.mock.calls[0][0]
    expect(args.instructions).toEqual([{ role: "system", content: "head" }])
    expect(args.messages).toEqual([
      { role: "user", content: "hi" },
      { role: "system", content: "switch to bullets" },
      { role: "user", content: "again" },
    ])
    expect(args.allowSystemInMessages).toBe(true)
  })

  it("leaves instructions off a structured-output call with no system content", async () => {
    surface.generateObjectGated.mockResolvedValueOnce({
      object: { ok: true },
      finishReason: "stop",
      usage: {},
    })
    const native = LANGUAGE_HANDLERS.filter(
      (h) => h.operationId === "language.structured-output"
    )[2]
    await native.handler(
      ctx("language.structured-output", { model: "m", messages: user, schema: { type: "object" } })
    )
    const args = surface.generateObjectGated.mock.calls[0][0]
    expect(args).not.toHaveProperty("instructions")
    expect(args).not.toHaveProperty("system")
    expect(args.messages).toEqual(user)
  })

  it("passes JSON-schema tools and the tool choice through the surface helper", async () => {
    surface.generateTextGated.mockResolvedValueOnce({
      text: "",
      finishReason: "tool-calls",
      usage: {},
      toolCalls: [],
    })
    await languageToolsHandler.handler(
      ctx("language.tools", {
        model: "m",
        messages: user,
        tools: [{ name: "echo", inputSchema: { type: "object" } }],
        toolChoice: "required" as const,
      })
    )
    expect(surface.generateTextGated).toHaveBeenCalledWith(
      expect.objectContaining({
        tools: { echo: { tool: { description: undefined, inputSchema: { type: "object" } } } },
        toolChoice: "required",
      })
    )
  })

  describe("runtime JSON schema validation", () => {
    const schema = {
      type: "object",
      properties: { fruit: { type: "string" } },
      required: ["fruit"],
      additionalProperties: false,
    }

    function generate(value: unknown, name = "fruit") {
      surface.generateTextGated.mockResolvedValueOnce({
        text: "",
        toolCalls: [{ toolName: name, toolCallId: "call", input: value }],
      })
      return languageToolsHandler.handler(
        ctx("language.tools", {
          model: "m",
          messages: user,
          tools: [{ name: "fruit", inputSchema: schema }],
        })
      )
    }
    function structured(value: unknown) {
      surface.generateObjectGated.mockResolvedValueOnce({ object: value })
      return LANGUAGE_HANDLERS.find((h) => h.operationId === "language.structured-output")!.handler(
        ctx("language.structured-output", { model: "m", messages: user, schema })
      )
    }
    const failure = { failure: { code: "schema", retryable: false } }
    it.each([{}, { fruit: 123 }, { fruit: "apple", extra: true }])(
      "rejects invalid structured output and arguments %j",
      async (value) => {
        await expect(generate(value)).rejects.toMatchObject(failure)
        await expect(structured(value)).rejects.toMatchObject(failure)
      }
    )
    it("rejects calls for undeclared tools", async () => {
      await expect(generate({ fruit: "apple" }, "other")).rejects.toMatchObject(failure)
    })
    it("preserves valid structured output and arguments", async () => {
      const value = { fruit: "apple" }
      await expect(generate(value)).resolves.toMatchObject({ toolCalls: [{ input: value }] })
      await expect(structured(value)).resolves.toMatchObject({ object: value })
    })
  })

  it("propagates aggregate failure to text-only consumers, including delayed consumption", async () => {
    surface.streamTextGated.mockReturnValueOnce({
      textStream: (async function* () {
        yield "partial"
      })(),
      text: Promise.reject(new Error("truncated")),
      finishReason: Promise.resolve("error"),
      usage: Promise.resolve({}),
    })
    const output = await languageStreamHandler.handler(
      ctx("language.stream", { model: "m", messages: user })
    )
    await new Promise((resolve) => setImmediate(resolve))
    const iterator = output.textStream[Symbol.asyncIterator]()
    await expect(iterator.next()).resolves.toEqual({ value: "partial", done: false })
    await expect(iterator.next()).rejects.toThrow("truncated")
    await expect(output.completed).rejects.toThrow("truncated")
    expect(output.final).toBeUndefined()
  })

  it("streams and writes the terminal aggregate into the contract output", async () => {
    surface.streamTextGated.mockReturnValueOnce({
      textStream: (async function* () {
        yield "a"
      })(),
      text: Promise.resolve("a"),
      finishReason: Promise.resolve("stop"),
      usage: Promise.resolve({ inputTokens: 1, outputTokens: 1 }),
    })
    const output = await languageStreamHandler.handler(
      ctx("language.stream", { model: "m", messages: user })
    )
    const chunks: string[] = []
    for await (const chunk of output.textStream) chunks.push(chunk)
    expect(chunks).toEqual(["a"])
    const final = await output.completed
    expect(final).toEqual({
      model: "m",
      text: "a",
      finishReason: "stop",
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    })
    expect(languageStreamOutput.parse(output)).toEqual({
      streamId: output.streamId,
      model: "m",
      final,
    })
  })

  it("registers structured output as translated on anthropic and bedrock and native elsewhere", async () => {
    const structured = LANGUAGE_HANDLERS.filter(
      (h) => h.operationId === "language.structured-output"
    )
    expect(structured.map((h) => [h.providerMatch, h.support])).toEqual([
      [{ kind: "protocol", protocol: "anthropic" }, "translated"],
      [{ kind: "protocol", protocol: "bedrock" }, "translated"],
      [{ kind: "any" }, "native"],
    ])
    surface.generateObjectGated.mockResolvedValueOnce({
      object: { ok: true },
      finishReason: "stop",
      usage: { inputTokens: 2, outputTokens: 2 },
    })
    const output = await structured[2].handler(
      ctx("language.structured-output", {
        model: "m",
        messages: user,
        schema: { type: "object" },
        schemaName: "Answer",
      })
    )
    expect(surface.jsonSchemaOf).toHaveBeenCalledWith({ type: "object" })
    expect(surface.generateObjectGated).toHaveBeenCalledWith(
      expect.objectContaining({ schemaName: "Answer" })
    )
    expect(languageStructuredOutputOutput.parse(output)).toMatchObject({
      object: { ok: true },
      text: '{"ok":true}',
    })
  })
})

describe("per-request language metering", () => {
  afterEach(() => jest.restoreAllMocks())

  it("reserves the actual deployment and reported bound, then settles a text-only consumer", async () => {
    const ledger = jest.requireMock<typeof import("@/lib/ai/ledgered-model-call")>(
      "@/lib/ai/ledgered-model-call"
    )
    const lease = {
      notSent: jest.fn(),
      runId: "stream",
      options: { maxRetries: 0 as const, maxOutputTokens: 19 },
      succeeded: jest.fn(),
      failed: jest.fn(),
      unknown: jest.fn(),
    }
    const reserve = jest.spyOn(ledger, "beginLedgeredGeneration").mockResolvedValue(lease)
    surface.streamTextGated.mockReturnValueOnce({
      textStream: (async function* () {
        yield "ok"
      })(),
      text: Promise.resolve("ok"),
      finishReason: Promise.resolve("stop"),
      usage: Promise.resolve({ inputTokens: 3, outputTokens: 2 }),
    })
    const output = await languageStreamHandler.handler(
      ctx("language.stream", { model: "served", messages: user })
    )
    const texts = []
    for await (const text of output.textStream) texts.push(text)
    expect(texts).toEqual(["ok"])
    expect(reserve).toHaveBeenCalledWith(
      expect.objectContaining({
        binding: expect.objectContaining({
          providerId: "openai",
          modelId: "served",
          surface: "utilityLedger",
        }),
        prompt: expect.stringContaining("hi"),
      })
    )
    expect(surface.streamTextGated).toHaveBeenLastCalledWith(expect.objectContaining(lease.options))
    expect(lease.succeeded).toHaveBeenCalledTimes(1)
    expect(lease.succeeded).toHaveBeenCalledWith(
      expect.objectContaining({ inputTokens: 3, outputTokens: 2 })
    )
    expect(lease.failed).not.toHaveBeenCalled()
  })

  it("signals the attachment writer only when the operation actually got a lease", async () => {
    const ledger = jest.requireMock<typeof import("@/lib/ai/ledgered-model-call")>(
      "@/lib/ai/ledgered-model-call"
    )
    jest
      .spyOn(ledger, "withLedgeredGeneration")
      .mockImplementationOnce((_input, send) => send({ maxRetries: 0, maxOutputTokens: 20 }))
    for (const booked of [true, false]) {
      surface.generateTextGated.mockResolvedValueOnce({
        text: "ok",
        finishReason: "stop",
        toolCalls: [],
        usage: { inputTokens: 1, outputTokens: 2 },
      })
      const result = await languageGenerateHandler.handler(
        ctx("language.generate", { model: "m", messages: user })
      )
      expect(languageGenerateOutput.parse(result).ledgered).toBe(booked ? true : undefined)
    }
  })

  it("keeps a broken stream pending once when both consumption paths reject", async () => {
    const ledger = jest.requireMock<typeof import("@/lib/ai/ledgered-model-call")>(
      "@/lib/ai/ledgered-model-call"
    )
    const lease = {
      notSent: jest.fn(),
      runId: "stream",
      options: { maxRetries: 0 as const, maxOutputTokens: 5 },
      succeeded: jest.fn(),
      failed: jest.fn(),
      unknown: jest.fn(),
    }
    jest.spyOn(ledger, "beginLedgeredGeneration").mockResolvedValue(lease)
    const failure = new Error("stream broken")
    surface.streamTextGated.mockReturnValueOnce({
      textStream: (async function* () {
        yield "a"
      })(),
      text: Promise.reject(failure),
      finishReason: Promise.reject(failure),
      usage: Promise.reject(failure),
    })
    const output = await languageStreamHandler.handler(
      ctx("language.stream", { model: "m", messages: user })
    )
    await expect(output.completed).rejects.toThrow(failure)
    await expect(Array.fromAsync(output.textStream)).rejects.toThrow(failure)
    expect(lease.unknown).toHaveBeenCalledTimes(1)
    expect(lease.succeeded).not.toHaveBeenCalled()
    expect(lease.failed).not.toHaveBeenCalled()
  })

  it("refuses generation before the SDK call and includes the tools in the estimate", async () => {
    const ledger = jest.requireMock<typeof import("@/lib/ai/ledgered-model-call")>(
      "@/lib/ai/ledgered-model-call"
    )
    const book = jest
      .spyOn(ledger, "withLedgeredGeneration")
      .mockRejectedValue(new Error("budget refused"))
    surface.generateTextGated.mockClear()
    await expect(
      languageToolsHandler.handler(
        ctx("language.tools", {
          model: "m",
          messages: user,
          tools: [{ name: "fruit", inputSchema: { type: "object" } }],
        })
      )
    ).rejects.toThrow("budget refused")
    expect(book.mock.calls[0][0].prompt).toContain("fruit")
    expect(surface.generateTextGated).not.toHaveBeenCalled()
  })
})
