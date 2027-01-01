jest.mock("@/lib/tauri", () => ({ transport: { call: jest.fn(), subscribe: jest.fn() } }))

import {
  createSidecarFeatureCallClient,
  callSidecarToolHost,
  defaultClient,
} from "./sidecar-feature-client"
import type { ClaudeEvent } from "@cognia/agent-config-types"
import { transport } from "@/lib/tauri"

describe("the process-wide client", () => {
  const marker = globalThis as { __COGNIA_HEADLESS__?: boolean }
  afterEach(() => {
    delete marker.__COGNIA_HEADLESS__
  })

  it.each([
    ["a desktop's own sidecar", false, ["claude_feature_call", "claude_feature_abort"]],
    ["its server Host's sidecar", true, ["agent_host_feature_call", "agent_host_feature_abort"]],
  ])("asks %s", async (_name, headless, commands) => {
    if (headless) marker.__COGNIA_HEADLESS__ = true
    const call = jest.mocked(transport.call).mockReset().mockResolvedValue(undefined)
    jest.mocked(transport.subscribe).mockReturnValue(() => undefined)
    const controller = new AbortController()
    const pending = defaultClient.requestResult(
      { operation: "mcp-discover", credentials: {} },
      controller.signal
    )
    const aborted = expect(pending).rejects.toThrow("Feature call aborted")
    await new Promise((resolve) => setTimeout(resolve))
    controller.abort()
    await aborted
    expect(call.mock.calls.map(([command]) => command)).toEqual(commands)
    const [[, sent], [, stopped]] = call.mock.calls as [string, Record<string, unknown>][]
    expect(sent).toEqual({
      request: { operation: "mcp-discover", credentials: {}, requestId: expect.any(String) },
    })
    expect(stopped).toEqual({ requestId: (sent!.request as { requestId: string }).requestId })
  })
})

it("forwards tool-host lease control through trusted feature calls without model credentials", async () => {
  const requestResult = jest.fn(async () => ({ accepted: true }))
  const lease = { leaseId: "scoped-lease", ownerSessionId: "chat-1", pause: true }
  await expect(callSidecarToolHost("tool-host-stop", lease, requestResult)).resolves.toEqual({
    accepted: true,
  })
  expect(requestResult).toHaveBeenCalledWith({
    operation: "tool-host-stop",
    credentials: {},
    toolHost: lease,
  })
})

describe("sidecar feature-call LanguageModelV3 proxy", () => {
  it("forwards a protocol adapter spec for a diagnostic-compatible custom provider", async () => {
    const calls: Array<Record<string, unknown> | undefined> = []
    const client = createSidecarFeatureCallClient({
      randomUUID: () => "custom-stream",
      subscribe: async () => () => undefined,
      call: async (_command, args) => {
        calls.push(args)
      },
    })
    const spec = {
      kind: "openai-compatible-variant" as const,
      urlTemplate: "{baseURL}/chat/completions",
      responsePaths: { textDelta: "choices.0.delta.content" },
    }
    const model = client.languageModel({
      modelId: "custom-model",
      providerId: "custom-provider",
      credentials: { protocol: "plugin:custom", baseURL: "https://gateway.example/v1" },
      protocolAdapterSpec: spec,
    })

    await model.doStream({ prompt: [] } as never)

    expect(calls[0]).toEqual({
      request: expect.objectContaining({
        requestId: "custom-stream",
        protocolAdapterSpec: spec,
      }),
    })
  })

  it("correlates generate results while sending only default-chain selection metadata", async () => {
    const calls: Array<[string, Record<string, unknown> | undefined]> = []
    let listener: ((event: ClaudeEvent) => void) | undefined
    const client = createSidecarFeatureCallClient({
      randomUUID: () => "request-1",
      subscribe: async (_event, handler) => {
        listener = handler
        return () => undefined
      },
      call: async (command, args) => {
        calls.push([command, args])
        queueMicrotask(() =>
          listener?.({
            type: "feature_call_result",
            requestId: "request-1",
            result: {
              content: [{ type: "text", text: "hello" }],
              finishReason: "stop",
              usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
              warnings: [],
            },
          })
        )
      },
    })
    const model = client.languageModel({
      modelId: "us.amazon.nova-lite-v1:0",
      credentials: {
        protocol: "bedrock",
        bedrockAuthMode: "default-chain",
        region: "us-east-1",
        profile: "engineering",
      },
    })

    const result = await model.doGenerate({ prompt: [] } as never)
    expect(result.content).toEqual([{ type: "text", text: "hello" }])
    expect(calls[0]).toEqual([
      "claude_feature_call",
      {
        request: expect.objectContaining({
          requestId: "request-1",
          operation: "language-generate",
          credentials: {
            protocol: "bedrock",
            bedrockAuthMode: "default-chain",
            region: "us-east-1",
            profile: "engineering",
          },
        }),
      },
    ])
    expect(JSON.stringify(calls)).not.toContain("accessKeyId")
    expect(JSON.stringify(calls)).not.toContain("secretAccessKey")
  })

  it("reconstructs a stream and forwards aborts by request id", async () => {
    const calls: string[] = []
    let listener: ((event: ClaudeEvent) => void) | undefined
    const client = createSidecarFeatureCallClient({
      randomUUID: () => "stream-1",
      subscribe: async (_event, handler) => {
        listener = handler
        return () => undefined
      },
      call: async (command) => {
        calls.push(command)
      },
    })
    const controller = new AbortController()
    const model = client.languageModel({
      modelId: "us.amazon.nova-lite-v1:0",
      credentials: {
        protocol: "bedrock",
        bedrockAuthMode: "default-chain",
        region: "us-east-1",
      },
    })
    const result = await model.doStream({ prompt: [], abortSignal: controller.signal } as never)
    const reader = result.stream.getReader()
    listener?.({
      type: "feature_call_stream",
      requestId: "stream-1",
      part: { type: "text-delta", id: "1", delta: "hello" },
    })
    const first = await reader.read()
    expect(first.value).toEqual({ type: "text-delta", id: "1", delta: "hello" })
    controller.abort()
    listener?.({
      type: "feature_call_stream",
      requestId: "stream-1",
      part: { type: "text-delta", id: "1", delta: "late" },
    })
    await expect(reader.read()).rejects.toMatchObject({ name: "AbortError" })
    await Promise.resolve()
    expect(calls).toEqual(["claude_feature_call", "claude_feature_abort"])
  })

  it.each(["end", "error", "cancel", "dispose", "dispatch"])(
    "detaches stream abort forwarding on %s",
    async (exit) => {
      let listener!: (event: ClaudeEvent) => void
      const calls: string[] = []
      const client = createSidecarFeatureCallClient({
        randomUUID: () => "req",
        subscribe: (_event, handler) => {
          listener = handler
          return () => undefined
        },
        call: async (command) => {
          calls.push(command)
          if (command === "claude_feature_call" && exit === "dispatch") throw new Error("offline")
        },
      })
      const controller = new AbortController()
      const model = client.languageModel({ modelId: "m", credentials: {} })
      const request = model.doStream({ prompt: [], abortSignal: controller.signal })
      if (exit === "dispatch") {
        await expect(request).rejects.toThrow("offline")
      } else {
        const { stream } = await request
        if (exit === "cancel") await stream.cancel()
        if (exit === "dispose") client.dispose()
        if (exit === "end") listener({ type: "feature_call_stream_end", requestId: "req" })
        if (exit === "error")
          listener({ type: "feature_call_error", requestId: "req", error: "failed" })
      }
      controller.abort()
      expect(calls.filter((cmd) => cmd === "claude_feature_abort")).toHaveLength(
        exit === "cancel" ? 1 : 0
      )
    }
  )

  it.each([true, undefined])("keeps whether a failed call was never sent (%s)", async (notSent) => {
    let listener!: (event: ClaudeEvent) => void
    const client = createSidecarFeatureCallClient({
      randomUUID: () => "req",
      subscribe: (_event, handler) => {
        listener = handler
        return () => undefined
      },
      call: async (command) => {
        if (command !== "claude_feature_call") return
        listener({
          type: "feature_call_error",
          requestId: "req",
          error: "offline",
          ...(notSent ? { notSent } : {}),
        })
      },
    })
    const error: unknown = await client
      .embeddingModel({ modelId: "m", credentials: {} })
      .doEmbed({ values: ["text"] })
      .then(
        () => undefined,
        (reason: unknown) => reason
      )
    expect(error).toMatchObject({ message: "offline" })
    expect((error as { notSent?: unknown }).notSent).toBe(notSent)
  })

  it("rejects a locally aborted embedding before a stale result can resolve it", async () => {
    let listener!: (event: ClaudeEvent) => void
    const controller = new AbortController()
    const client = createSidecarFeatureCallClient({
      randomUUID: () => "cancel-embed",
      subscribe: (_event, handler) => {
        listener = handler
        return () => undefined
      },
      call: async (command) => {
        if (command !== "claude_feature_call") return
        controller.abort()
        listener({
          type: "feature_call_result",
          requestId: "cancel-embed",
          result: { embeddings: [[1]] },
        })
      },
    })
    const model = client.embeddingModel({ modelId: "m", credentials: {} })
    await expect(
      model.doEmbed({ values: ["text"], abortSignal: controller.signal })
    ).rejects.toMatchObject({ name: "AbortError" })
  })

  it("proxies embedding batches through the same correlated channel", async () => {
    let listener: ((event: ClaudeEvent) => void) | undefined
    const client = createSidecarFeatureCallClient({
      randomUUID: () => "embed-1",
      subscribe: async (_event, handler) => {
        listener = handler
        return () => undefined
      },
      call: async () => {
        queueMicrotask(() =>
          listener?.({
            type: "feature_call_result",
            requestId: "embed-1",
            result: { embeddings: [{ values: [0.2, 0.8] }], warnings: [] },
          })
        )
      },
    })
    const model = client.embeddingModel({
      modelId: "amazon.titan-embed-text-v2:0",
      credentials: {
        bedrockAuthMode: "default-chain",
        region: "us-east-1",
      },
    })
    await expect(model.doEmbed({ values: ["safe text"] })).resolves.toEqual({
      embeddings: [{ values: [0.2, 0.8] }],
      warnings: [],
    })
  })
})

it("disposes in-flight feature calls even while their dispatch is pending", async () => {
  const unsubscribe = jest.fn()
  let dispatched: (() => void) | undefined
  const started = new Promise<void>((resolve) => {
    dispatched = resolve
  })
  const client = createSidecarFeatureCallClient({
    randomUUID: () => "pending-disconnect",
    subscribe: async () => unsubscribe,
    call: async () => {
      dispatched?.()
      return new Promise(() => {})
    },
  })
  const pending = client.requestResult({
    operation: "tool-host-stop",
    credentials: {},
    toolHost: { leaseId: "lease", ownerSessionId: "chat" },
  })
  const rejected = expect(pending).rejects.toThrow("Host switched")
  await started
  client.dispose(new Error("Host switched"))
  await rejected
  await Promise.resolve()
  expect(unsubscribe).toHaveBeenCalledTimes(1)
  await expect(
    client.requestResult({
      operation: "tool-host-stop",
      credentials: {},
      toolHost: { leaseId: "lease", ownerSessionId: "chat" },
    })
  ).rejects.toThrow("Host switched")
})

it("refuses to dispatch claude_feature_call when abortSignal is already aborted (Wave 7 #1c)", async () => {
  const call = jest.fn(async () => undefined)
  const subscribe = jest.fn(async () => () => {})
  const client = createSidecarFeatureCallClient({
    randomUUID: () => "pre-aborted",
    subscribe,
    call,
  })
  const ac = new AbortController()
  ac.abort()
  await expect(
    client.requestResult({ operation: "mcp-call-tool", credentials: {} }, ac.signal)
  ).rejects.toThrow("Feature call aborted")
  expect(call).not.toHaveBeenCalled()
})
