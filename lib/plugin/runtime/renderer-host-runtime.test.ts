import { streamText } from "ai"
import { generateEmbeddings } from "@cognia/vector/embedding"
import { createFeatureProviderModel } from "@/lib/ai/provider-consumption"
import {
  activatePluginRuntimeAccount,
  blockPluginRuntimeAccount,
} from "@/lib/plugin/security/account-runtime-gate"
import type { WebToolRunDeps } from "@/lib/web/agent-tools"

import {
  abortableStreamModel,
  drainRejectionReports,
  simulateWebviewRuntime,
  truncatedStreamModel,
} from "@/lib/ai/webview-stream-fixtures"

import type { PluginHostRuntime } from "./host-runtime"
import { createRendererHostRuntime } from "./renderer-host-runtime"

const OPENAI = {
  defaultProvider: "openai",
  providerSettings: { openai: { apiKey: "sk-openai", enabled: true, defaultModel: "gpt-4o" } },
}
let mockSettings: Record<string, unknown> = OPENAI
jest.mock("@/stores/settings/settings-store", () => ({
  useSettingsStore: { getState: () => ({ settings: mockSettings }) },
}))

jest.mock("ai", () => ({ streamText: jest.fn() }))

jest.mock("@/lib/plugin/bridge/agent-tool-dispatch", () => ({
  resolveWebToolDeps: jest.fn(async () => ({
    enabled: true,
    searchExecutor: async () => ({ query: "q", provider: "tavily", results: [] }),
  })),
}))

jest.mock("@cognia/vector/embedding", () => ({
  embeddingConnection: jest.requireActual("@cognia/vector/embedding").embeddingConnection,
  generateEmbeddings: jest.fn(async () => ({ embeddings: [[0.1, 0.2]] })),
  // Mirrors the shape the real catalog exports (built from
  // `RAG_EMBEDDING_PROVIDERS`). `anthropic` is deliberately absent — that is
  // what "this provider cannot embed" looks like.
  DEFAULT_EMBEDDING_MODELS: {
    openai: { provider: "openai", model: "text-embedding-3-small", dimensions: 1536 },
    google: { provider: "google", model: "text-embedding-004", dimensions: 768 },
    "amazon-bedrock": {
      provider: "amazon-bedrock",
      model: "amazon.titan-embed-text-v2:0",
      dimensions: 1024,
    },
  },
}))

jest.mock("@/lib/ai/provider-consumption", () => ({
  createFeatureProviderModel: jest.fn(() => ({ id: "gpt-4o" })),
}))

const mockStreamText = streamText as jest.Mock
const mockEmbeddings = generateEmbeddings as jest.Mock
const mockModel = createFeatureProviderModel as jest.Mock

function textStream(chunks: string[]) {
  return {
    finishReason: Promise.resolve("stop"),
    textStream: (async function* () {
      for (const chunk of chunks) yield chunk
    })(),
    usage: Promise.resolve({ inputTokens: 7, outputTokens: 3 }),
  }
}

async function drainChat(options?: Parameters<PluginHostRuntime["chat"]>[1]) {
  const runtime = createRendererHostRuntime({ pluginId: "p" })
  for await (const _ of runtime.chat([{ role: "user", content: "hi" }], options)) {
    // drain
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  activatePluginRuntimeAccount("account-a")
  mockSettings = OPENAI
  mockModel.mockReturnValue({ id: "gpt-4o" })
})

describe("chat", () => {
  it("does not use the previous account's model after a switch during SDK loading", async () => {
    const runtime = createRendererHostRuntime({ pluginId: "p" })
    const pending = runtime
      .chat([{ role: "user", content: "hi" }])
      [Symbol.asyncIterator]()
      .next()
    activatePluginRuntimeAccount("account-b")
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect(mockModel).not.toHaveBeenCalled()
    expect(mockStreamText).not.toHaveBeenCalled()
  })

  it("streams content and a trailing usage chunk", async () => {
    mockStreamText.mockReturnValue(textStream(["he", "llo"]))
    const runtime = createRendererHostRuntime({ pluginId: "p" })
    const chunks = []
    for await (const chunk of runtime.chat([{ role: "user", content: "hi" }])) chunks.push(chunk)
    expect(chunks.map((c) => c.content).join("")).toBe("hello")
    expect(chunks.at(-1)?.usage).toEqual({
      promptTokens: 7,
      completionTokens: 3,
      totalTokens: 10,
    })
  })

  it("publishes length even without reported usage", async () => {
    mockStreamText.mockReturnValue({
      ...textStream(["hi"]),
      finishReason: Promise.resolve("length"),
      usage: undefined,
    })
    const runtime = createRendererHostRuntime({ pluginId: "p" })
    const chunks = []
    for await (const part of runtime.chat([{ role: "user", content: "hi" }])) chunks.push(part)
    expect(chunks).toEqual([{ content: "hi" }, { content: "", finishReason: "length" }])
  })

  it("maps the plugin-facing option names onto the AI SDK's", async () => {
    // `maxTokens` became `maxOutputTokens` in AI SDK v5; forwarding the old key
    // silently dropped every plugin's cap.
    mockStreamText.mockReturnValue(textStream([]))
    const runtime = createRendererHostRuntime({ pluginId: "p" })
    const controller = new AbortController()
    for await (const _ of runtime.chat([{ role: "user", content: "hi" }], {
      maxTokens: 128,
      temperature: 0.3,
      topP: 0.9,
      stop: ["END"],
      signal: controller.signal,
    })) {
      // drain
    }
    expect(mockStreamText).toHaveBeenCalledWith(
      expect.objectContaining({
        maxOutputTokens: 128,
        temperature: 0.3,
        topP: 0.9,
        stopSequences: ["END"],
        abortSignal: controller.signal,
      })
    )
  })

  it("throws a structured NO_PROVIDER_AVAILABLE error when nothing resolves", async () => {
    // The default has no key. Anthropic has one, and is not what was chosen.
    mockSettings = {
      defaultProvider: "openai",
      providerSettings: {
        openai: { enabled: true },
        anthropic: { enabled: true, apiKey: "sk-ant" },
      },
    }
    await expect(drainChat()).rejects.toMatchObject({
      code: "NO_PROVIDER_AVAILABLE",
      suggestion: expect.stringContaining("API key"),
    })
    expect(mockStreamText).not.toHaveBeenCalled()
  })

  it("runs on a custom default provider with its own key, address and headers", async () => {
    mockStreamText.mockReturnValue(textStream([]))
    mockSettings = {
      defaultProvider: "relay",
      defaultModel: "house-model",
      providerSettings: { openai: { enabled: true, apiKey: "sk-openai" } },
      customProviders: [
        {
          id: "relay",
          name: "Relay",
          baseURL: "https://relay.example.com/v1",
          apiKey: "sk-relay",
          customHeaders: { "x-tenant": "acme" },
        },
      ],
    }
    await drainChat()
    expect(mockModel).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "relay",
        model: "house-model",
        apiKey: "sk-relay",
        baseURL: "https://relay.example.com/v1",
        headers: { "x-tenant": "acme" },
      }),
      expect.anything()
    )
    const runtime = createRendererHostRuntime({ pluginId: "p" })
    expect([runtime.getDefaultProvider(), runtime.getDefaultModel()]).toEqual([
      "relay",
      "house-model",
    ])
  })

  it("runs the model the plugin asked for on a provider that offers it", async () => {
    mockStreamText.mockReturnValue(textStream([]))
    mockSettings = {
      ...OPENAI,
      providerSettings: {
        ...OPENAI.providerSettings,
        deepseek: { enabled: true, apiKey: "sk-ds" },
      },
    }
    await drainChat({ model: "gpt-5" })
    expect(mockModel).toHaveBeenLastCalledWith(
      expect.objectContaining({ providerId: "openai", model: "gpt-5" }),
      expect.anything()
    )
    await drainChat({ model: "deepseek-v4-pro" })
    expect(mockModel).toHaveBeenLastCalledWith(
      expect.objectContaining({
        providerId: "deepseek",
        model: "deepseek-v4-pro",
        apiKey: "sk-ds",
      }),
      expect.anything()
    )
  })

  it("sends nothing the data policy rules out", async () => {
    mockSettings = {
      ...OPENAI,
      autoRouting: { enabled: false, dataPolicy: { locality: "local-only" } },
    }
    await expect(drainChat()).rejects.toThrow(/data policy/)
    expect(mockModel).not.toHaveBeenCalled()
  })

  // The REAL `streamText` on the webview runtime `ctx.ai.chat` serves plugins
  // from. A failed or stopped stream must not leak the SDK's tracing
  // `completion` promise as an unhandled rejection (see
  // `webview-safe-telemetry.ts`).
  describe("with the real AI SDK stream (webview runtime)", () => {
    const actualAi = jest.requireActual<typeof import("ai")>("ai")
    let restoreRuntime: () => void
    beforeEach(() => {
      restoreRuntime = simulateWebviewRuntime()
      mockStreamText.mockImplementation(actualAi.streamText)
    })
    afterEach(() => {
      mockStreamText.mockReset()
      restoreRuntime()
    })

    it("ends a stream cut off mid-response without leaking an unhandled rejection", async () => {
      // The terminal observer consumes errors without dumping provider payloads.
      const consoleError = jest.spyOn(console, "error").mockImplementation(() => {})
      mockModel.mockReturnValue(truncatedStreamModel())
      const runtime = createRendererHostRuntime({ pluginId: "p" })

      const chunks: unknown[] = []
      await expect(
        (async () => {
          for await (const chunk of runtime.chat([{ role: "user", content: "hi" }]))
            chunks.push(chunk)
        })()
      ).rejects.toThrow("No output generated")
      await drainRejectionReports()

      // No usage was reported, so no trailing usage chunk either.
      expect(chunks).toEqual([])
      expect(consoleError).not.toHaveBeenCalled()
      consoleError.mockRestore()
    })

    it("stops on a mid-stream abort without leaking an unhandled rejection", async () => {
      mockModel.mockReturnValue(abortableStreamModel())
      const runtime = createRendererHostRuntime({ pluginId: "p" })
      const abort = new AbortController()

      const chunks: unknown[] = []
      await expect(
        (async () => {
          for await (const chunk of runtime.chat([{ role: "user", content: "hi" }], {
            signal: abort.signal,
          })) {
            chunks.push(chunk)
            abort.abort()
          }
        })()
      ).rejects.toMatchObject({ name: "AbortError" })
      await drainRejectionReports()

      expect(abort.signal.aborted).toBe(true)
      expect(chunks).toEqual([{ content: "partial answer" }])
    })
  })
})

describe("embed", () => {
  it("invalidates the embedding request even if the same account unlocks again", async () => {
    const runtime = createRendererHostRuntime({ pluginId: "p" })
    const pending = runtime.embed(["a"])
    blockPluginRuntimeAccount("account-a")
    activatePluginRuntimeAccount("account-a")
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect(mockEmbeddings).not.toHaveBeenCalled()
  })

  it("honors cancellation while loading the embedding adapter", async () => {
    const runtime = createRendererHostRuntime({ pluginId: "p" })
    const controller = new AbortController()
    const pending = runtime.embed(["a"], { signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect(mockEmbeddings).not.toHaveBeenCalled()
  })

  it("does not dispatch cancelled inputs and propagates the signal for live requests", async () => {
    const runtime = createRendererHostRuntime({ pluginId: "p" })
    const cancelled = new AbortController()
    cancelled.abort()
    await expect(runtime.embed(["a"], { signal: cancelled.signal })).rejects.toMatchObject({
      name: "AbortError",
    })
    expect(mockEmbeddings).not.toHaveBeenCalled()
    const controller = new AbortController()
    await runtime.embed(["a"], { signal: controller.signal })
    expect(mockEmbeddings).toHaveBeenCalledWith(
      ["a"],
      expect.objectContaining({ abortSignal: controller.signal }),
      "sk-openai"
    )
  })

  it("uses the resolved provider's default embedding model", async () => {
    const runtime = createRendererHostRuntime({ pluginId: "p" })
    await expect(runtime.embed(["a"])).resolves.toEqual([[0.1, 0.2]])
    expect(mockEmbeddings).toHaveBeenCalledWith(
      ["a"],
      expect.objectContaining({ provider: "openai", model: "text-embedding-3-small" }),
      "sk-openai"
    )
  })

  it("embeds through a relay row's own address and headers", async () => {
    const row = {
      enabled: true,
      apiKey: "relay-key",
      baseURL: "https://relay.example/v1",
      customHeaders: { "X-Tenant": "a" },
    }
    mockSettings = { defaultProvider: "openai", providerSettings: { openai: row } }
    await createRendererHostRuntime({ pluginId: "p" }).embed(["a"])
    expect(mockEmbeddings).toHaveBeenCalledWith(
      ["a"],
      expect.objectContaining({ baseURL: row.baseURL, headers: row.customHeaders }),
      "relay-key"
    )
  })

  it("maps Bedrock to the embedding catalog after loading the adapter", async () => {
    mockSettings = {
      defaultProvider: "bedrock",
      providerSettings: {
        bedrock: {
          enabled: true,
          bedrock: { authMode: "default-chain", region: "us-west-2" },
        },
      },
    }
    const runtime = createRendererHostRuntime({ pluginId: "p" })
    await expect(runtime.embed(["a"])).resolves.toEqual([[0.1, 0.2]])
    expect(mockEmbeddings).toHaveBeenCalledWith(
      ["a"],
      expect.objectContaining({
        provider: "amazon-bedrock",
        model: "amazon.titan-embed-text-v2:0",
        dimensions: 1024,
      }),
      ""
    )
  })

  it("refuses a provider with no embedding model instead of guessing one", async () => {
    mockSettings = {
      defaultProvider: "anthropic",
      providerSettings: { anthropic: { enabled: true, apiKey: "sk-a" } },
    }
    const runtime = createRendererHostRuntime({ pluginId: "p" })
    await expect(runtime.embed(["a"])).rejects.toMatchObject({ code: "NO_PROVIDER_AVAILABLE" })
  })

  it("embeds on another provider only when the default has no embeddings and the policy allows it", async () => {
    const connected = {
      anthropic: { enabled: true, apiKey: "sk-a" },
      openai: { enabled: true },
      google: { enabled: true, apiKey: "sk-g" },
    }
    const runtime = createRendererHostRuntime({ pluginId: "p" })

    // The default can embed but has no key: an error, not Google.
    mockSettings = { defaultProvider: "openai", providerSettings: connected }
    await expect(runtime.embed(["a"])).rejects.toMatchObject({ code: "NO_PROVIDER_AVAILABLE" })

    mockSettings = { defaultProvider: "anthropic", providerSettings: connected }
    await runtime.embed(["a"])
    expect(mockEmbeddings).toHaveBeenLastCalledWith(
      ["a"],
      expect.objectContaining({ provider: "google" }),
      "sk-g"
    )

    mockEmbeddings.mockClear()
    mockSettings = { ...mockSettings, autoRouting: { excludedProviders: ["google"] } }
    await expect(runtime.embed(["a"])).rejects.toMatchObject({ code: "NO_PROVIDER_AVAILABLE" })
    expect(mockEmbeddings).not.toHaveBeenCalled()
  })
})

describe("defaults", () => {
  it("reads the live settings store", () => {
    const runtime = createRendererHostRuntime({ pluginId: "p" })
    expect(runtime.getDefaultProvider()).toBe("openai")
    expect(runtime.getDefaultModel()).toBe("gpt-4o")
  })
})

describe("runHostTool", () => {
  it.each(["ambient", "caller"] as const)(
    "preserves %s cancellation through the renderer adapter",
    async (cancel) => {
      const { resolveWebToolDeps } = jest.requireMock("@/lib/plugin/bridge/agent-tool-dispatch")
      const ambient = new AbortController()
      const caller = new AbortController()
      const searchExecutor = jest.fn(
        async (
          _query: string,
          options: Parameters<NonNullable<WebToolRunDeps["searchExecutor"]>>[1]
        ) => {
          const controller = cancel === "ambient" ? ambient : caller
          controller.abort()
          expect(options.signal?.aborted).toBe(true)
          throw new DOMException("Aborted", "AbortError")
        }
      )
      resolveWebToolDeps.mockResolvedValueOnce({
        enabled: true,
        signal: ambient.signal,
        searchExecutor,
      })
      const runtime = createRendererHostRuntime({ pluginId: "p" })
      await expect(
        runtime.runHostTool("web_search", { query: "q" }, { signal: caller.signal })
      ).resolves.toMatchObject({ ok: false, code: "execution-failed" })
      expect(searchExecutor).toHaveBeenCalledWith(
        "q",
        expect.objectContaining({
          signal: expect.any(AbortSignal),
        })
      )
    }
  )

  it("executes a promoted web tool against the host's own web deps", async () => {
    // The renderer runtime must not own a second search policy: it reuses the
    // exact snapshot the agent's promoted built-ins run with.
    const runtime = createRendererHostRuntime({ pluginId: "p" })
    const result = (await runtime.runHostTool("web_search", { query: "q" })) as Record<
      string,
      unknown
    >
    expect(result.ok).toBe(true)
    expect(result.provider).toBe("tavily")
  })

  it("refuses a host-private tool name", async () => {
    const runtime = createRendererHostRuntime({ pluginId: "p" })
    await expect(runtime.runHostTool("dispatch_agent" as never, {})).resolves.toMatchObject({
      ok: false,
      code: "not-author-callable",
    })
  })
})

const mockReserve = jest.fn()
jest.mock("@/lib/router-fusion/gate/current-settings", () => ({
  currentRouterFusionGateSettings: async () =>
    mockReserve.getMockImplementation()
      ? { routerFusion: { enabled: true, surfaces: { utilityLedger: true } } }
      : null,
}))
jest.mock("@/lib/router-fusion/gate/load-engine", () => ({
  loadRouterFusionHost: async () => ({ beginLedgeredUtilityCall: mockReserve }),
}))

it("settles a reservation without dispatch if the account locks during admission", async () => {
  const failed = jest.fn()
  mockReserve.mockImplementation(async () => {
    blockPluginRuntimeAccount()
    return { kind: "granted", handle: { maxOutputTokens: 20, failed } }
  })
  const runtime = createRendererHostRuntime({ pluginId: "p" })
  const pending = runtime
    .chat([{ role: "user", content: "hi" }])
    [Symbol.asyncIterator]()
    .next()
  await expect(pending).rejects.toMatchObject({ name: "AbortError" })
  expect(mockStreamText).not.toHaveBeenCalled()
  expect(failed).toHaveBeenCalledWith("not_sent", null)
})

it("holds the reservation when a plugin abandons a stream after one chunk", async () => {
  const unknown = jest.fn()
  mockReserve.mockResolvedValue({ kind: "granted", handle: { maxOutputTokens: 20, unknown } })
  mockSettings = { ...OPENAI, defaultModel: "fixture" }
  mockStreamText.mockReturnValue(textStream(["a", "b"]))
  const runtime = createRendererHostRuntime({ pluginId: "p" })
  for await (const chunk of runtime.chat([{ role: "user", content: "hi" }], { maxTokens: 50 })) {
    expect(chunk.content).toBe("a")
    break
  }
  expect(mockReserve).toHaveBeenCalledWith(
    expect.objectContaining({ providerId: "openai", modelId: "fixture", maxOutputTokens: 50 })
  )
  expect(mockStreamText).toHaveBeenCalledWith(
    expect.objectContaining({ maxOutputTokens: 20, maxRetries: 0 })
  )
  expect(unknown).toHaveBeenCalledWith("stream_abandoned")
  expect(mockStreamText.mock.calls[0][0].abortSignal.aborted).toBe(true)
})
