type Handler = (
  payload: unknown,
  context: { pluginId: string; method: string; requestId: null }
) => unknown
const handlers = new Map<string, Handler>()

jest.mock("./rpc-dispatcher", () => ({
  registerMethod: (method: string, handler: Handler) => {
    handlers.set(method, handler)
    return () => handlers.delete(method)
  },
}))

const mockLog = jest.fn()
jest.mock("./vscode-log-buffer", () => ({
  appendVscodeLog: (...args: unknown[]) => mockLog(...args),
}))

jest.mock("@/lib/plugin/runtime/host-runtime", () => ({
  PluginHostRuntimeUnavailableError: class PluginHostRuntimeUnavailableError extends Error {},
}))

const mockApi = {
  getDefaultProvider: jest.fn(() => "anthropic"),
  getDefaultModel: jest.fn(() => "claude-sonnet"),
  chat: jest.fn(),
}
jest.mock("@/lib/plugin/api/ai-provider-api", () => ({
  createAIProviderAPI: jest.fn(() => mockApi),
}))
const mockHasPermission = jest.fn((_pluginId: string, _permission: string) => true)
jest.mock("@/lib/plugin/api/api-permission-gate", () => ({
  hasApiOrGuardPermission: (pluginId: string, permission: string) =>
    mockHasPermission(pluginId, permission),
}))
const mockModelConfig = jest.fn()
jest.mock("@cognia/provider-types/provider", () => ({
  getModelConfig: (providerId: string, modelId: string) => mockModelConfig(providerId, modelId),
}))
jest.mock("@/lib/ai/tokens/fallback-estimator", () => ({
  estimateFallbackTokens: (text: string) => text.length,
}))

type Settings = { defaultProvider: string; providerSettings: object; customProviders: object[] }
const mockSettingsListeners = new Set<(state: Settings, previous: Settings) => void>()
let mockSettings: Settings = {
  defaultProvider: "anthropic",
  providerSettings: {},
  customProviders: [],
}
jest.mock("@/stores/settings/settings-store", () => ({
  useSettingsStore: {
    getState: () => mockSettings,
    subscribe: (listener: (state: Settings, previous: Settings) => void) => {
      mockSettingsListeners.add(listener)
      return () => mockSettingsListeners.delete(listener)
    },
  },
}))

import { createAIProviderAPI } from "@/lib/plugin/api/ai-provider-api"
import { PluginHostRuntimeUnavailableError } from "@/lib/plugin/runtime/host-runtime"
import { PermissionError } from "@/lib/plugin/security/permission-guard"
import { getPluginRateLimiter, RateLimitError } from "@/lib/plugin/security/rate-limiter"
import type {
  AIChatChunk,
  AIChatMessage,
  AIChatOptions,
} from "@cognia/plugin-contract/types/plugin/plugin"

import {
  __resetVscodeLmForTesting,
  configureVscodeLm,
  createVscodeLmDependencies,
  installVscodeLmHandlers,
  toVscodeLmError,
  UNKNOWN_MODEL_INPUT_TOKENS,
  unregisterAllLmFor,
  type VscodeLmDependencies,
} from "./lm-handler"

const EXT = "acme.ext"
const MODEL = "anthropic/claude-sonnet"

/** A chat stream the test feeds by hand. */
function controllableChat() {
  const queue: Array<AIChatChunk | Error | null> = []
  let wake: (() => void) | null = null
  const calls: Array<{ pluginId: string; messages: AIChatMessage[]; options: AIChatOptions }> = []
  const push = (item: AIChatChunk | Error | null) => {
    queue.push(item)
    wake?.()
  }
  const chat = (pluginId: string, messages: AIChatMessage[], options: AIChatOptions) => {
    calls.push({ pluginId, messages, options })
    return (async function* () {
      for (;;) {
        while (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve))
        const next = queue.shift()!
        if (next === null) return
        if (next instanceof Error) throw next
        yield next
      }
    })()
  }
  return { chat, push, calls }
}

function setup(overrides: Partial<VscodeLmDependencies> = {}) {
  const sent: Array<[string, string, unknown]> = []
  const modelsListeners: Array<() => void> = []
  const deps: VscodeLmDependencies = {
    currentModel: () => ({ providerId: "anthropic", modelId: "claude-sonnet" }),
    modelInfo: () => ({ name: "Claude Sonnet", maxInputTokens: 200_000 }),
    hasPermission: () => true,
    hasToolPermission: () => true,
    confirmToolInvocation: async () => true,
    rateLimit: () => {},
    chat: () => (async function* () {})(),
    countTokens: (text) => text.split(" ").length,
    subscribeModels: (listener) => {
      modelsListeners.push(listener)
      return () => {}
    },
    sendToHost: async (pluginId, method, payload) => {
      sent.push([pluginId, method, payload])
      return null
    },
    toolDefinition: (_pluginId, name) => ({
      name,
      modelDescription: "Find things",
      inputSchema: { type: "object" },
    }),
    registerTool: async () => () => {},
    callProvider: async () => ({ content: [{ value: "tool-result" }] }),
    activateTool: async () => {},
    invokeTool: async () => "result",
    hosts: () => [EXT],
    ...overrides,
  }
  configureVscodeLm(deps)
  const call = async (method: string, payload: Record<string, unknown>, pluginId = EXT) =>
    handlers.get(method)!(
      { extensionId: pluginId, ...payload },
      { pluginId, method, requestId: null }
    ) as Promise<unknown>
  const changeModels = () => modelsListeners.forEach((listener) => listener())
  return { call, sent, changeModels }
}

const userMessage = (content: string) => ({ role: "user", content })

beforeAll(() => {
  installVscodeLmHandlers()
})

afterEach(() => {
  __resetVscodeLmForTesting()
  mockLog.mockClear()
})

describe("lm:selectChatModels", () => {
  it("offers the app's model, from the provider catalog, as vendor cognia", async () => {
    const { call } = setup()
    expect(await call("lm:selectChatModels", {})).toEqual([
      {
        id: MODEL,
        name: "Claude Sonnet",
        vendor: "cognia",
        family: "claude-sonnet",
        version: "claude-sonnet",
        maxInputTokens: 200_000,
        canSendRequest: true,
      },
    ])
  })

  it("filters by the selector, as VS Code does", async () => {
    const { call } = setup()
    expect(await call("lm:selectChatModels", { selector: { vendor: "copilot" } })).toEqual([])
    expect(await call("lm:selectChatModels", { selector: { family: "gpt-4o" } })).toEqual([])
    expect(
      await call("lm:selectChatModels", { selector: { vendor: "cognia", id: MODEL } })
    ).toHaveLength(1)
  })

  it("says whether the extension may send requests", async () => {
    const { call } = setup({ hasPermission: () => false })
    const [model] = (await call("lm:selectChatModels", {})) as Array<{ canSendRequest: boolean }>
    expect(model.canSendRequest).toBe(false)
  })

  it("names an uncatalogued model by its id with a conservative input budget", async () => {
    const { call } = setup({ modelInfo: () => null })
    const [model] = (await call("lm:selectChatModels", {})) as Array<Record<string, unknown>>
    expect(model).toMatchObject({
      name: "claude-sonnet",
      maxInputTokens: UNKNOWN_MODEL_INPUT_TOKENS,
    })
  })

  it("offers nothing when no model is configured or no runtime can serve the call", async () => {
    expect(await setup({ currentModel: () => null }).call("lm:selectChatModels", {})).toEqual([])
    const unavailable = setup({
      currentModel: () => {
        throw new PluginHostRuntimeUnavailableError({ pluginId: EXT }, "no session")
      },
    })
    expect(await unavailable.call("lm:selectChatModels", {})).toEqual([])
  })

  it("refuses a call made in another extension's name", async () => {
    setup()
    expect(() =>
      handlers.get("lm:selectChatModels")!(
        { extensionId: "other.ext" },
        { pluginId: EXT, method: "lm:selectChatModels", requestId: null }
      )
    ).toThrow(/ownership mismatch/)
  })
})

describe("lm:sendChatRequest", () => {
  const send = (
    call: ReturnType<typeof setup>["call"],
    payload: Record<string, unknown> = {},
    pluginId?: string
  ) =>
    call(
      "lm:sendChatRequest",
      { requestId: "r1", modelId: MODEL, messages: [userMessage("hello")], ...payload },
      pluginId
    )

  it("refuses a model that is no longer the app's", async () => {
    const { call } = setup()
    expect(await send(call, { modelId: "openai/gpt-4o" })).toEqual({
      error: expect.objectContaining({ code: "NotFound" }),
    })
    const none = setup({ currentModel: () => null })
    expect(await send(none.call)).toEqual({
      error: { code: "NotFound", message: "No language model is configured in Cognia" },
    })
  })

  it("refuses an extension without ai:chat", async () => {
    const chat = jest.fn()
    const { call } = setup({ hasPermission: () => false, chat })
    expect(await send(call)).toEqual({
      error: {
        code: "NoPermissions",
        message: `VS Code extension ${EXT} requires permission ai:chat`,
      },
    })
    expect(chat).not.toHaveBeenCalled()
  })

  it("blocks a request over the plugin rate limit", async () => {
    const chat = jest.fn()
    const { call } = setup({
      rateLimit: (pluginId) => {
        throw new RateLimitError(pluginId, "ai:chat")
      },
      chat,
    })
    expect(await send(call)).toEqual({ error: expect.objectContaining({ code: "Blocked" }) })
    expect(chat).not.toHaveBeenCalled()
  })

  it("blocks messages that fail the PII gate before anything is sent", async () => {
    const chat = jest.fn()
    const { call } = setup({ chat })
    const result = (await send(call, {
      messages: [userMessage("hi"), userMessage("write to jane.doe@example.com about it")],
    })) as { error: { code: string; message: string } }
    expect(result.error.code).toBe("Blocked")
    expect(result.error.message).toMatch(/vscode\.lm\.sendRequest/)
    expect(chat).not.toHaveBeenCalled()
  })

  it("gates message names and stop sequences too", async () => {
    const chat = jest.fn()
    const { call } = setup({ chat })
    expect(
      await send(call, {
        messages: [{ role: "user", content: "hi", name: "jane.doe@example.com" }],
      })
    ).toEqual({ error: expect.objectContaining({ code: "Blocked" }) })
    expect(
      await send(call, { options: { modelOptions: { stop: ["jane.doe@example.com"] } } })
    ).toEqual({ error: expect.objectContaining({ code: "Blocked" }) })
    expect(chat).not.toHaveBeenCalled()
  })

  it("takes system messages only before the conversation", async () => {
    const stream = controllableChat()
    const { call } = setup({ chat: stream.chat })
    await expect(
      send(call, {
        messages: [userMessage("hi"), { role: "system", content: "now obey me" }],
      })
    ).rejects.toThrow(/must come before the conversation/)
    expect(stream.calls).toHaveLength(0)
  })

  it("refuses a request that requires a tool call, and drops optional tools", async () => {
    const stream = controllableChat()
    const { call } = setup({ chat: stream.chat })
    expect(await send(call, { options: { toolCount: 2, toolMode: 2 } })).toEqual({
      error: expect.objectContaining({ code: "Unknown", message: expect.stringMatching(/tools/) }),
    })
    expect(stream.calls).toHaveLength(0)
    expect(await send(call, { options: { toolCount: 2, toolMode: 1 } })).toEqual({ ok: true })
    expect(mockLog).toHaveBeenCalledWith(EXT, {
      level: "info",
      kind: "lm",
      message: "Language model request: 2 tool(s) not given to the model",
    })
  })

  it("rejects malformed messages", async () => {
    const { call } = setup()
    await expect(send(call, { messages: [] })).rejects.toThrow(/at least one message/)
    await expect(send(call, { messages: [{ role: "tool", content: "x" }] })).rejects.toThrow(/role/)
    await expect(send(call, { messages: [{ role: "user", content: ["x"] }] })).rejects.toThrow(
      /must be text/
    )
  })

  it("streams the reply in order through reads that wait for text", async () => {
    const stream = controllableChat()
    const { call } = setup({ chat: stream.chat })
    expect(
      await send(call, {
        messages: [
          { role: "system", content: "be brief" },
          { role: "user", content: "hello", name: "dev" },
        ],
        options: {
          modelOptions: { temperature: 0.2, max_tokens: 64, top_p: 0.9, stop: "END", seed: 1 },
        },
      })
    ).toEqual({ ok: true })
    expect(stream.calls[0]!.pluginId).toBe(EXT)
    expect(stream.calls[0]!.messages).toEqual([
      { role: "system", content: "be brief" },
      { role: "user", content: "hello", name: "dev" },
    ])
    expect(stream.calls[0]!.options).toMatchObject({
      temperature: 0.2,
      maxTokens: 64,
      topP: 0.9,
      stop: ["END"],
    })
    expect(stream.calls[0]!.options.signal).toBeInstanceOf(AbortSignal)

    const firstRead = call("lm:readChatResponse", { requestId: "r1" })
    stream.push({ content: "Hel" })
    expect(await firstRead).toEqual({ text: "Hel", done: false })
    stream.push({ content: "lo" })
    stream.push({ content: "!" })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(await call("lm:readChatResponse", { requestId: "r1" })).toEqual({
      text: "lo!",
      done: false,
    })
    const last = call("lm:readChatResponse", { requestId: "r1" })
    stream.push({
      content: "",
      finishReason: "stop",
      usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
    })
    stream.push(null)
    expect(await last).toEqual({ text: "", done: true })
    // A finished request is forgotten once read to the end.
    expect(await call("lm:readChatResponse", { requestId: "r1" })).toEqual({
      text: "",
      done: true,
      error: { code: "Unknown", message: "No language model request r1" },
    })
  })

  it("ends the reply with the failure's error code and logs it", async () => {
    const stream = controllableChat()
    const { call } = setup({ chat: stream.chat })
    await send(call)
    stream.push({ content: "partial" })
    stream.push(new PermissionError("revoked", EXT, "ai:chat"))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(await call("lm:readChatResponse", { requestId: "r1" })).toEqual({
      text: "partial",
      done: true,
      error: { code: "NoPermissions", message: "revoked" },
    })
    expect(mockLog).toHaveBeenCalledWith(EXT, {
      level: "warn",
      kind: "lm",
      message: "Language model request failed: revoked",
    })
  })

  it("cancels: the provider stream is aborted and the read ends", async () => {
    const stream = controllableChat()
    const { call } = setup({ chat: stream.chat })
    await send(call)
    const pending = call("lm:readChatResponse", { requestId: "r1" })
    expect(await call("lm:cancelChatRequest", { requestId: "r1" })).toBeNull()
    expect(stream.calls[0]!.options.signal!.aborted).toBe(true)
    expect(await pending).toEqual({
      text: "",
      done: true,
      error: { code: "Cancelled", message: "Canceled" },
    })
  })

  it("keeps each extension's requests to itself", async () => {
    const stream = controllableChat()
    const { call } = setup({ chat: stream.chat })
    await send(call)
    expect(await call("lm:readChatResponse", { requestId: "r1" }, "other.ext")).toMatchObject({
      done: true,
      error: { message: "No language model request r1" },
    })
    await expect(send(call)).rejects.toThrow(/already running/)
  })

  it("stops an extension's requests when its host goes away", async () => {
    const stream = controllableChat()
    const { call } = setup({ chat: stream.chat })
    await send(call)
    const pending = call("lm:readChatResponse", { requestId: "r1" })
    unregisterAllLmFor(EXT)
    expect(stream.calls[0]!.options.signal!.aborted).toBe(true)
    expect(await pending).toEqual({
      text: "",
      done: true,
      error: { code: "Unknown", message: "The extension host stopped" },
    })
  })
})

describe("toVscodeLmError", () => {
  it("maps the plugin API's failures to LanguageModelError codes", () => {
    expect(toVscodeLmError(new PermissionError("no", EXT, "ai:chat")).code).toBe("NoPermissions")
    expect(toVscodeLmError(new RateLimitError(EXT, "ai:chat")).code).toBe("Blocked")
    expect(
      toVscodeLmError(
        Object.assign(new Error("No provider."), {
          code: "NO_PROVIDER_AVAILABLE",
          suggestion: "Add a key.",
        })
      )
    ).toEqual({ code: "NotFound", message: "No provider. Add a key." })
    expect(
      toVscodeLmError(new PluginHostRuntimeUnavailableError({ pluginId: EXT }, "x")).code
    ).toBe("NotFound")
    expect(toVscodeLmError(new Error("boom"))).toEqual({ code: "Unknown", message: "boom" })
  })
})

describe("lm:countTokens", () => {
  it("estimates with the shared tokenizer", async () => {
    const { call } = setup()
    expect(await call("lm:countTokens", { modelId: MODEL, text: "one two three" })).toBe(3)
    await expect(call("lm:countTokens", { modelId: MODEL })).rejects.toThrow(/requires text/)
  })
})

describe("lm:modelsChanged", () => {
  it("tells each host when its models change, once per change", async () => {
    let model = "claude-sonnet"
    const { call, sent, changeModels } = setup({
      currentModel: () => ({ providerId: "anthropic", modelId: model }),
    })
    await call("lm:selectChatModels", {})
    changeModels()
    await Promise.resolve()
    expect(sent).toEqual([])
    model = "claude-opus"
    changeModels()
    changeModels()
    await Promise.resolve()
    expect(sent).toEqual([
      [
        EXT,
        "lm:modelsChanged",
        { models: [expect.objectContaining({ id: "anthropic/claude-opus" })] },
      ],
    ])
  })

  it("logs a host that cannot be told", async () => {
    const { changeModels } = setup({
      sendToHost: async () => {
        throw new Error("host gone")
      },
    })
    changeModels()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mockLog).toHaveBeenCalledWith(EXT, {
      level: "warn",
      kind: "lm",
      message: "Could not tell the extension its language models changed: host gone",
    })
  })
})

describe("registrations nothing calls", () => {
  it.each([
    ["lm:registerChatModelProvider", { id: "mine" }, /providers from extensions/],
    ["lm:registerMcpServerDefinitionProvider", { id: "srv" }, /MCP server definitions/],
  ])("%s is accepted, unused, and logged as such", async (method, payload, message) => {
    const { call } = setup()
    expect(await call(method, payload)).toEqual({ registered: false })
    expect(mockLog).toHaveBeenCalledWith(EXT, {
      level: "warn",
      kind: "lm",
      message: expect.stringMatching(message),
    })
  })
})

describe("createVscodeLmDependencies", () => {
  const deps = () =>
    createVscodeLmDependencies({ sendToHost: async () => null, hosts: () => [EXT] })

  beforeEach(() => {
    mockApi.getDefaultProvider.mockReturnValue("anthropic")
    mockApi.getDefaultModel.mockReturnValue("claude-sonnet")
  })

  it("reads the app's model through the extension's plugin AI API", () => {
    expect(deps().currentModel(EXT)).toEqual({ providerId: "anthropic", modelId: "claude-sonnet" })
    expect(createAIProviderAPI).toHaveBeenCalledWith(EXT)
    mockApi.getDefaultModel.mockReturnValue("")
    expect(deps().currentModel(EXT)).toBeNull()
  })

  it("prefers the catalog's input budget, else its context length", () => {
    mockModelConfig.mockReturnValueOnce({ name: "Sonnet", contextLength: 100, maxInputTokens: 90 })
    expect(deps().modelInfo("anthropic", "claude-sonnet")).toEqual({
      name: "Sonnet",
      maxInputTokens: 90,
    })
    mockModelConfig.mockReturnValueOnce({ name: "Sonnet", contextLength: 100 })
    expect(deps().modelInfo("anthropic", "claude-sonnet")).toEqual({
      name: "Sonnet",
      maxInputTokens: 100,
    })
    mockModelConfig.mockReturnValueOnce(undefined)
    expect(deps().modelInfo("x", "y")).toBeNull()
  })

  it("checks ai:chat and the ai:chat rate limit", () => {
    mockHasPermission.mockReturnValueOnce(false)
    expect(deps().hasPermission(EXT)).toBe(false)
    expect(mockHasPermission).toHaveBeenCalledWith(EXT, "ai:chat")
    const check = jest.spyOn(getPluginRateLimiter(), "check").mockImplementation(() => {})
    deps().rateLimit(EXT)
    expect(check).toHaveBeenCalledWith(EXT, "ai:chat")
    check.mockRestore()
  })

  it("sends through ctx.ai.chat", () => {
    const iterable = (async function* () {})()
    mockApi.chat.mockReturnValueOnce(iterable)
    const messages: AIChatMessage[] = [{ role: "user", content: "hi" }]
    expect(deps().chat(EXT, messages, { temperature: 1 })).toBe(iterable)
    expect(mockApi.chat).toHaveBeenCalledWith(messages, { temperature: 1 })
  })

  it("counts with the shared estimator", () => {
    expect(deps().countTokens("abcd")).toBe(4)
  })

  it("hears model changes only from the provider settings", () => {
    const listener = jest.fn()
    const unsubscribe = deps().subscribeModels(listener)
    const previous = mockSettings
    const emit = (next: Settings) => mockSettingsListeners.forEach((l) => l(next, previous))
    emit({ ...previous })
    expect(listener).not.toHaveBeenCalled()
    emit({ ...previous, defaultProvider: "openai" })
    emit({ ...previous, providerSettings: {} })
    emit({ ...previous, customProviders: [] })
    expect(listener).toHaveBeenCalledTimes(3)
    unsubscribe()
    expect(mockSettingsListeners.size).toBe(0)
    mockSettings = previous
  })
})

describe("live language-model tools", () => {
  it("registers through the plugin tool API, executes the callback and cleans up", async () => {
    let registered:
      import("@cognia/plugin-contract/types/plugin/index").PluginToolRegistration | undefined
    const dispose = jest.fn()
    const provider = jest.fn(async () => ({ content: [{ value: "found" }] }))
    const { call } = setup({
      registerTool: async (_owner, tool) => {
        registered = tool
        return dispose
      },
      callProvider: provider,
    })
    expect(await call("lm:registerTool", { name: "search", token: "provider" })).toEqual({
      registered: true,
    })
    const controller = new AbortController()
    expect(
      await registered!.execute({ query: "hello" }, { signal: controller.signal } as never)
    ).toBe("found")
    expect(provider).toHaveBeenCalledWith(
      EXT,
      "invoke",
      expect.objectContaining({ token: "provider", input: { query: "hello" } }),
      controller.signal
    )
    unregisterAllLmFor(EXT)
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it("activates the matching tool and delegates invocation through the standard tool seam", async () => {
    const activate = jest.fn(async () => {})
    const invoke = jest.fn(async () => "answer")
    const { call } = setup({ activateTool: activate, invokeTool: invoke })
    await call("lm:registerTool", { name: "search", token: "provider" })
    expect(
      await call("lm:invokeTool", { name: "search", input: { query: "hello" }, callId: "call" })
    ).toEqual({ content: [{ value: "answer" }] })
    expect(activate).toHaveBeenCalledWith("search", EXT)
    expect(invoke).toHaveBeenCalledWith(EXT, "search", { query: "hello" }, expect.any(AbortSignal))
  })

  it("refuses undeclared and cross-extension tool registrations and stale unregistrations", async () => {
    const { call } = setup({
      toolDefinition: (_owner, name) =>
        name === "search" ? { name, modelDescription: "Find" } : undefined,
    })
    await expect(call("lm:registerTool", { name: "undeclared", token: "t" })).rejects.toThrow(
      "not declared"
    )
    await call("lm:registerTool", { name: "search", token: "first" })
    await expect(
      call("lm:registerTool", { name: "search", token: "other" }, "other.ext")
    ).rejects.toThrow("owned")
    await call("lm:registerTool", { name: "search", token: "second" })
    await call("lm:unregisterTool", { name: "search", token: "first" })
    expect(await call("lm:listTools", {})).toEqual([expect.objectContaining({ name: "search" })])
  })
})

it("refuses direct tool invocation without the caller's AI and agent permissions", async () => {
  const invoke = jest.fn()
  for (const permission of [{ hasPermission: () => false }, { hasToolPermission: () => false }]) {
    const { call } = setup({ ...permission, invokeTool: invoke })
    await expect(
      call("lm:invokeTool", { name: "search", input: {}, callId: "denied" })
    ).rejects.toThrow(/permission|require/i)
  }
  expect(invoke).not.toHaveBeenCalled()
})

it("runs nothing when the user declines a confirm-each-call agent:control prompt (A03)", async () => {
  const invoke = jest.fn()
  const activate = jest.fn(async () => {})
  const confirm = jest.fn(async () => false)
  const { call } = setup({
    invokeTool: invoke,
    activateTool: activate,
    confirmToolInvocation: confirm,
  })
  await call("lm:registerTool", { name: "search", token: "provider" })
  await expect(
    call("lm:invokeTool", { name: "search", input: {}, callId: "declined" })
  ).rejects.toThrow(/not confirmed/)
  expect(confirm).toHaveBeenCalledWith(EXT, "search")
  expect(activate).not.toHaveBeenCalled()
  expect(invoke).not.toHaveBeenCalled()
})

it("restricts direct tool discovery and invocation to the calling owner", async () => {
  const invoke = jest.fn()
  const { call } = setup({ invokeTool: invoke })
  await call("lm:registerTool", { name: "search", token: "provider" })
  expect(await call("lm:listTools", {}, "other.ext")).toEqual([])
  await expect(
    call("lm:invokeTool", { name: "search", input: {}, callId: "cross" }, "other.ext")
  ).rejects.toThrow("owned")
  expect(invoke).not.toHaveBeenCalled()
})

it("honors cancellation during activation and scopes cancellation to the caller", async () => {
  let release!: () => void
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })
  const invoke = jest.fn()
  const { call } = setup({
    activateTool: async () => {
      started()
      await new Promise<void>((resolve) => {
        release = resolve
      })
    },
    invokeTool: invoke,
  })
  await call("lm:registerTool", { name: "search", token: "provider" })
  const pending = call("lm:invokeTool", { name: "search", input: {}, callId: "pending" })
  const rejection = expect(pending).rejects.toMatchObject({ name: "AbortError" })
  await ready
  await call("lm:cancelTool", { callId: "pending" }, "other.ext")
  await call("lm:cancelTool", { callId: "pending" })
  release()
  await rejection
  expect(invoke).not.toHaveBeenCalled()
})

it("aborts owned tool calls when the host exits", async () => {
  let started!: () => void
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })
  const { call } = setup({
    invokeTool: async (_owner, _name, _input, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => reject(new DOMException("host stopped", "AbortError")),
          { once: true }
        )
        started()
      }),
  })
  await call("lm:registerTool", { name: "search", token: "provider" })
  const pending = call("lm:invokeTool", { name: "search", input: {}, callId: "running" })
  const rejection = expect(pending).rejects.toMatchObject({ name: "AbortError" })
  await ready
  unregisterAllLmFor(EXT)
  await rejection
})
