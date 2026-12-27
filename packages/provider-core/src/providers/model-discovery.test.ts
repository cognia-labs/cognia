import {
  buildProviderModelDiscoverySnapshot,
  buildBuiltInProviderModelDiscoverySnapshot,
  type ProviderModelCandidate,
  type ProviderModelDiscoverySnapshot,
  parseProviderModelWire,
  parseProviderModelsWire,
  buildCustomProviderModelDiscoverySnapshot,
  discoverOpenAICompatibleModels,
  discoverLocalProviderModels,
  discoverCLIProxyAPIModels,
  discoverOpenRouterModels,
  isChatModelId,
  isEmbeddingModelId,
  REMOTE_MODEL_FRESHNESS_TTL_MS,
} from "./model-discovery"
import { testCustomProviderConnectionByProtocol } from "./api-test"
import { proxyFetch } from "./runtime-adapters"

jest.mock("./runtime-adapters", () => ({ proxyFetch: jest.fn() }))

function byId(snapshot: ProviderModelDiscoverySnapshot, id: string) {
  return snapshot.models.find((m) => m.id === id)
}

describe("buildProviderModelDiscoverySnapshot — layered authority", () => {
  it("retains lifecycle metadata through discovery merging and round-trip projection", () => {
    const snapshot = buildProviderModelDiscoverySnapshot({
      providerId: "custom",
      modelsDevModels: [
        { id: "old", status: "retired", replacementModelId: "new", retiredAt: "2026-07-24" },
      ],
      remoteModels: [{ id: "old" }],
    })
    const model = byId(snapshot, "old")!
    expect(model).toMatchObject({
      status: "retired",
      replacementModelId: "new",
      retiredAt: "2026-07-24",
    })
  })
  it("models.dev overwrites static model-level fields", () => {
    const catalogModels: ProviderModelCandidate[] = [
      { id: "m1", name: "M1 (static)", contextLength: 8000, supportsVision: false },
    ]
    const modelsDevModels: ProviderModelCandidate[] = [
      {
        id: "m1",
        name: "M1 (models.dev)",
        contextLength: 200000,
        supportsVision: true,
        pricing: { promptPer1M: 3, completionPer1M: 15 },
      },
    ]
    const snap = buildProviderModelDiscoverySnapshot({
      providerId: "p",
      catalogModels,
      modelsDevModels,
    })
    const m1 = byId(snap, "m1")!
    expect(m1.contextLength).toBe(200000)
    expect(m1.supportsVision).toBe(true)
    expect(m1.name).toBe("M1 (models.dev)")
    expect(m1.pricing).toMatchObject({ promptPer1M: 3, completionPer1M: 15 })
    expect(m1.mergedSources).toEqual(["catalog-static", "models-dev"])
  })

  it("remote-discovered does NOT clobber models.dev pricing/capabilities", () => {
    const modelsDevModels: ProviderModelCandidate[] = [
      {
        id: "m1",
        name: "M1",
        contextLength: 200000,
        supportsVision: true,
        pricing: { promptPer1M: 3, completionPer1M: 15 },
      },
    ]
    // Bare /v1/models entry: no pricing, no real context, vision unknown.
    const remoteModels: ProviderModelCandidate[] = [{ id: "m1", name: "m1" }]
    const snap = buildProviderModelDiscoverySnapshot({
      providerId: "p",
      modelsDevModels,
      remoteModels,
      remoteLastFetchedAt: 123,
    })
    const m1 = byId(snap, "m1")!
    // pricing + capabilities survive the bare remote entry
    expect(m1.pricing).toMatchObject({ promptPer1M: 3, completionPer1M: 15 })
    expect(m1.contextLength).toBe(200000)
    expect(m1.supportsVision).toBe(true)
    expect(m1.mergedSources).toEqual(["models-dev", "remote-discovered"])
  })

  it("does NOT downgrade a models.dev model's source/freshness when the live list also has it", () => {
    const modelsDevModels: ProviderModelCandidate[] = [
      { id: "m1", contextLength: 200000, pricing: { promptPer1M: 3, completionPer1M: 15 } },
    ]
    const remoteModels: ProviderModelCandidate[] = [{ id: "m1", name: "m1" }]
    const snap = buildProviderModelDiscoverySnapshot({
      providerId: "p",
      modelsDevModels,
      remoteModels,
      remoteLastFetchedAt: 123,
    })
    const m1 = byId(snap, "m1")!
    // Provenance stays models-dev (the higher-authority source); only the
    // mergedSources audit trail records the additional remote contribution.
    expect(m1.source).toBe("models-dev")
    expect(m1.mergedSources).toEqual(["models-dev", "remote-discovered"])
  })

  it("remote-discovered still contributes brand-new model ids", () => {
    const modelsDevModels: ProviderModelCandidate[] = [{ id: "m1" }]
    const remoteModels: ProviderModelCandidate[] = [{ id: "m2-new" }]
    const snap = buildProviderModelDiscoverySnapshot({
      providerId: "p",
      modelsDevModels,
      remoteModels,
    })
    expect(byId(snap, "m2-new")).toBeDefined()
    expect(byId(snap, "m2-new")!.source).toBe("remote-discovered")
  })

  it("user-curated takes precedence over everything", () => {
    const snap = buildProviderModelDiscoverySnapshot({
      providerId: "p",
      modelsDevModels: [{ id: "m1", name: "from models.dev", contextLength: 200000 }],
      userCuratedModels: [{ id: "m1", name: "user override", contextLength: 99 }],
    })
    const m1 = byId(snap, "m1")!
    expect(m1.name).toBe("user override")
    expect(m1.contextLength).toBe(99)
  })

  it("merges cache pricing fields without dropping models.dev values", () => {
    const snap = buildProviderModelDiscoverySnapshot({
      providerId: "p",
      modelsDevModels: [
        {
          id: "m1",
          pricing: { promptPer1M: 3, completionPer1M: 15, cachedInputPer1M: 0.3 },
        },
      ],
      remoteModels: [{ id: "m1" }],
    })
    expect(byId(snap, "m1")!.pricing).toMatchObject({
      promptPer1M: 3,
      completionPer1M: 15,
      cachedInputPer1M: 0.3,
    })
  })

  it("does not present an unknown price as free and can complete partial pricing from another layer", () => {
    const partial = buildProviderModelDiscoverySnapshot({
      providerId: "p",
      catalogModels: [{ id: "m", pricing: { promptPer1M: 3 } }],
    })
    expect(byId(partial, "m")!.pricing).toBeUndefined()
    const completed = buildProviderModelDiscoverySnapshot({
      providerId: "p",
      catalogModels: [{ id: "m", pricing: { promptPer1M: 3, cachedInputPer1M: 1 } }],
      remoteModels: [{ id: "m", pricing: { completionPer1M: 0 } }],
    })
    expect(byId(completed, "m")!.pricing).toMatchObject({
      promptPer1M: 3,
      completionPer1M: 0,
      cachedInputPer1M: 1,
    })
  })

  it("fills unknown static metadata before applying display defaults", () => {
    const snapshot = buildProviderModelDiscoverySnapshot({
      providerId: "plugin:models",
      catalogModels: [{ id: "m" }],
      remoteModels: [
        {
          id: "m",
          name: "Real",
          contextLength: 256000,
          supportsTools: false,
          supportsVision: true,
        },
      ],
    })
    expect(byId(snapshot, "m")).toMatchObject({
      name: "Real",
      contextLength: 256000,
      supportsTools: false,
      supportsVision: true,
    })
    expect(byId(snapshot, "m")!.knownFields).toEqual(
      expect.arrayContaining(["name", "contextLength", "supportsTools", "supportsVision"])
    )
    expect(byId(snapshot, "m")!.knownFields).not.toContain("supportsAudio")
  })

  it("marks only supplied metadata as known despite ModelConfig compatibility defaults", () => {
    const snapshot = buildProviderModelDiscoverySnapshot({
      providerId: "p",
      catalogModels: [{ id: "m" }],
      remoteModels: [{ id: "m", supportsVision: false }],
    })
    expect(byId(snapshot, "m")!.knownFields).toEqual(["id", "supportsVision"])
    expect(byId(snapshot, "m")!.supportsTools).toBe(true)
    expect(byId(snapshot, "m")!.knownFields).not.toContain("supportsTools")
  })

  it("retains explicit false and zero in higher-authority catalog metadata", () => {
    const snapshot = buildProviderModelDiscoverySnapshot({
      providerId: "p",
      catalogModels: [{ id: "m", contextLength: 0, supportsVision: false }],
      remoteModels: [{ id: "m", contextLength: 200, supportsVision: true }],
    })
    expect(byId(snapshot, "m")).toMatchObject({ contextLength: 0, supportsVision: false })
  })

  it("uses explicit account metadata over subscription defaults while retaining unknown fields", () => {
    const snapshot = buildProviderModelDiscoverySnapshot({
      providerId: "plugin:models",
      remoteOverridesCatalog: true,
      catalogModels: [
        {
          id: "m",
          name: "Default",
          contextLength: 1000000,
          supportsVision: true,
          supportsTools: true,
        },
      ],
      remoteModels: [{ id: "m", name: "Account", contextLength: 256000, supportsVision: false }],
    })
    expect(byId(snapshot, "m")).toMatchObject({
      name: "Account",
      contextLength: 256000,
      supportsVision: false,
      supportsTools: true,
      source: "remote-discovered",
    })
  })
})

describe("provider model wire metadata", () => {
  it("forwards cancellation and bearer credentials for compatible list requests", async () => {
    const signal = new AbortController().signal
    jest.mocked(proxyFetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: [{ id: "kimi", context_length: 262144, supports_reasoning: true }],
      }),
    } as Response)
    const models = await discoverOpenAICompatibleModels({
      baseURL: "https://api.example/coding/v1",
      apiKey: "example-key",
      signal,
    })
    expect(proxyFetch).toHaveBeenCalledWith(
      "https://api.example/coding/v1/models",
      expect.objectContaining({
        signal,
        headers: expect.objectContaining({ Authorization: "Bearer example-key" }),
      })
    )
    expect(models[0]).toMatchObject({ contextLength: 262144, supportsReasoning: true })
  })

  it.each([
    "https://gateway.example",
    "https://gateway.example/proxy",
    "https://gateway.example/api/v3",
    "https://gateway.example/v1/",
  ])("asks the address and with the headers the connection test uses: %s", async (baseURL) => {
    const customHeaders = { "X-Tenant": "acme", Authorization: "Bearer from-header" }
    jest.mocked(proxyFetch).mockClear()
    jest.mocked(proxyFetch).mockResolvedValue({
      ok: true,
      json: async () => ({ data: [] }),
    } as Response)
    await discoverOpenAICompatibleModels({ baseURL, apiKey: "fake-key", customHeaders })
    await testCustomProviderConnectionByProtocol(baseURL, "fake-key", "openai", "m", customHeaders)
    const [discovered, tested] = jest.mocked(proxyFetch).mock.calls
    expect(discovered[0]).toBe(tested[0])
    expect(discovered[1]?.headers).toMatchObject(tested[1]!.headers as Record<string, string>)
  })

  it("keeps absent capability fields unknown", () => {
    const model = parseProviderModelWire({ id: "m" })
    expect(model.supportsTools).toBeUndefined()
    expect(model.supportsVision).toBeUndefined()
    expect(model.supportsStreaming).toBeUndefined()
    expect(model.maxOutputTokens).toBeUndefined()
  })

  it("reads the official Kimi image/video fields without inventing an output limit", () => {
    const model = parseProviderModelWire({
      id: "kimi-for-coding",
      display_name: "Kimi",
      context_length: 1048576,
      supports_reasoning: true,
      supports_image_in: false,
      supports_video_in: true,
    })
    expect(model).toMatchObject({
      name: "Kimi",
      contextLength: 1048576,
      supportsReasoning: true,
      supportsVision: false,
      supportsVideo: true,
    })
    expect(model.maxOutputTokens).toBeUndefined()
  })

  it.each(["max_output_tokens", "max_tokens", "output_token_limit", "outputTokenLimit"])(
    "reads the explicit %s output limit",
    (field) => {
      expect(parseProviderModelWire({ id: "m", [field]: 64000 })).toMatchObject({
        maxOutputTokens: 64000,
      })
      expect(parseProviderModelWire({ id: "m", [field]: 0 })).toMatchObject({ maxOutputTokens: 0 })
    }
  )

  it.each(["max_input_tokens", "input_token_limit", "inputTokenLimit"])(
    "retains independent context and %s input limits",
    (field) => {
      const model = parseProviderModelWire({
        id: "m",
        context_length: 200000,
        [field]: 150000,
        max_output_tokens: 50000,
      })
      expect(model).toMatchObject({
        contextLength: 200000,
        maxInputTokens: 150000,
        maxOutputTokens: 50000,
      })
      const snapshot = buildProviderModelDiscoverySnapshot({
        providerId: "p",
        remoteModels: [model],
      })
      expect(byId(snapshot, "m")!.knownFields).toEqual(
        expect.arrayContaining(["contextLength", "maxInputTokens", "maxOutputTokens"])
      )
    }
  )

  it("parses Kimi metadata and Anthropic documented capabilities without losing false/zero", () => {
    expect(
      parseProviderModelWire({
        id: "kimi",
        name: "Kimi",
        context_length: 0,
        max_output_tokens: 0,
        supports_reasoning: false,
        supports_video: true,
      })
    ).toMatchObject({
      name: "Kimi",
      contextLength: 0,
      maxOutputTokens: 0,
      supportsReasoning: false,
      supportsVideo: true,
    })
    expect(
      parseProviderModelWire({
        id: "claude",
        display_name: "Claude",
        max_input_tokens: 200000,
        max_tokens: 64000,
        capabilities: { image_input: { supported: false }, thinking: { supported: true } },
      })
    ).toMatchObject({
      name: "Claude",
      contextLength: 200000,
      maxOutputTokens: 64000,
      supportsVision: false,
      supportsReasoning: true,
    })
  })

  it.each([
    null,
    [],
    {},
    { id: "" },
    { id: "m", context_length: -1 },
    { id: "m", context_length: "200" },
    { id: "m", supports_vision: "false" },
  ])("rejects malformed models %j", (model) => {
    expect(() => parseProviderModelWire(model)).toThrow()
  })

  it.each([null, {}, { data: {} }, { data: [{ name: "no id" }] }])(
    "rejects malformed lists %j",
    (payload) => {
      expect(() => parseProviderModelsWire(payload)).toThrow()
    }
  )
})

describe("custom subscription metadata", () => {
  it("retains canonical capabilities and legacy aliases without default overwrites", () => {
    const snapshot = buildCustomProviderModelDiscoverySnapshot({
      providerId: "custom",
      provider: {
        customModels: ["m"],
        customModelMetadata: {
          m: {
            name: "M",
            supportsVision: false,
            supportsReasoning: true,
            supportsStructuredOutput: true,
            capabilities: { vision: true, functionCalling: false },
            pricing: { promptPer1M: 0, completionPer1M: 1, cachedInputPer1M: 0.1, currency: "USD" },
          },
        },
      },
    })
    expect(byId(snapshot, "m")).toMatchObject({
      supportsVision: false,
      supportsTools: false,
      supportsReasoning: true,
      supportsStructuredOutput: true,
      pricing: { promptPer1M: 0, cachedInputPer1M: 0.1, currency: "USD" },
    })
  })
})

describe("buildBuiltInProviderModelDiscoverySnapshot", () => {
  it("threads models.dev models into the merge", () => {
    const snap = buildBuiltInProviderModelDiscoverySnapshot({
      providerId: "anthropic",
      catalogModels: [{ id: "m1", contextLength: 8000 }],
      modelsDevModels: [{ id: "m1", contextLength: 200000 }],
      settings: { discoveredModels: [{ id: "m2" }], discoveredModelsLastFetched: 5 },
    })
    expect(byId(snap, "m1")!.contextLength).toBe(200000)
    expect(byId(snap, "m2")).toBeDefined()
  })
})

describe("remote listing freshness", () => {
  const NOW = 10 * 24 * 60 * 60 * 1000
  const freshnessAt = (remoteLastFetchedAt: number | undefined) =>
    buildProviderModelDiscoverySnapshot({
      providerId: "p",
      remoteModels: [{ id: "m" }],
      remoteLastFetchedAt,
      now: NOW,
    }).models[0].freshness

  it("is fresh only inside the freshness window", () => {
    expect(freshnessAt(NOW - 1000)).toBe("fresh")
    expect(freshnessAt(NOW - REMOTE_MODEL_FRESHNESS_TTL_MS - 1)).toBe("stale")
  })

  it("never treats a bogus or future timestamp as fresh", () => {
    expect(freshnessAt(1)).toBe("stale")
    expect(freshnessAt(undefined)).toBe("stale")
    expect(freshnessAt(NOW + 60_000)).toBe("stale")
  })
})

describe("discoverLocalProviderModels", () => {
  it("authenticates the listing with the configured key and headers", async () => {
    jest
      .mocked(proxyFetch)
      .mockResolvedValue(
        new Response(JSON.stringify({ models: [{ name: "llama" }] }), { status: 200 })
      )
    await discoverLocalProviderModels("ollama", "http://engine:11434", {
      apiKey: "local-key",
      customHeaders: { "x-tenant-id": "acme" },
    }).catch(() => undefined)
    const call = jest.mocked(proxyFetch).mock.calls.at(-1)
    const headers = new Headers((call?.[1] as RequestInit | undefined)?.headers)
    expect(headers.get("authorization")).toBe("Bearer local-key")
    expect(headers.get("x-tenant-id")).toBe("acme")
  })
})

describe("what a listing does not say stays unknown", () => {
  const answer = (body: unknown) =>
    jest
      .mocked(proxyFetch)
      .mockResolvedValueOnce(new Response(JSON.stringify(body), { status: 200 }))
  const CAPABILITIES = [
    "supportsTools",
    "supportsVision",
    "supportsAudio",
    "supportsVideo",
    "supportsStreaming",
  ] as const
  const unknownIn = (model: ProviderModelCandidate | undefined) =>
    CAPABILITIES.filter((field) => model?.[field] === undefined)

  it("for a local engine, which names a model and little else", async () => {
    answer({ models: [{ name: "llava" }, { name: "nomic-embed-text" }] })
    const [chat, embedding] = await discoverLocalProviderModels("ollama", "http://engine:11434")
    expect(unknownIn(chat)).toEqual(CAPABILITIES)
    expect(chat.supportsEmbedding).toBeUndefined()
    expect(embedding).toMatchObject({ id: "nomic-embed-text", supportsEmbedding: true })
  })

  it("for CLIProxyAPI", async () => {
    answer({ data: [{ id: "gpt-6" }] })
    const [model] = await discoverCLIProxyAPIModels({
      apiKey: "k",
      baseURL: "http://proxy:8317/v1",
    })
    expect(unknownIn(model)).toEqual(CAPABILITIES)
  })

  it("and OpenRouter's own statements are read in both of its shapes", async () => {
    const pricing = { prompt: "0.000001", completion: "0.000002" }
    answer({
      data: [
        {
          id: "a/new",
          pricing,
          architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
          supported_parameters: ["tools", "structured_outputs"],
        },
        { id: "a/draws", pricing, architecture: { modality: "text->text+image" } },
        { id: "a/silent", pricing },
      ],
    })
    const [current, older, silent] = await discoverOpenRouterModels()
    expect(current).toMatchObject({
      supportsTools: true,
      supportsReasoning: false,
      supportsStructuredOutput: true,
      supportsVision: true,
      supportsAudio: false,
      supportsImageGeneration: false,
    })
    // It draws images. It does not read them.
    expect(older).toMatchObject({ supportsVision: false, supportsImageGeneration: true })
    expect(older.supportsTools).toBeUndefined()
    expect(unknownIn(silent)).toEqual(CAPABILITIES)
  })
})

describe("isChatModelId", () => {
  it.each([
    "text-embedding-3-small",
    "nomic-embed-text:latest",
    "BAAI/bge-m3",
    "jina-reranker-v2",
    "whisper-1",
    "tts-1-hd",
    "gpt-5-mini-tts",
    "gpt-5-transcribe",
    "omni-moderation-latest",
    "gpt-realtime",
    "dall-e-3",
    "gpt-image-1",
    "black-forest-labs/flux-1.1-pro",
    "stabilityai/stable-diffusion-3.5",
    "sora-2",
    "davinci-002",
    "gpt-3.5-turbo-instruct",
  ])("rules out %s", (id) => {
    expect(isChatModelId(id)).toBe(false)
  })

  it.each([
    "gpt-5.4",
    "gpt-3.5-turbo",
    "claude-sonnet-5",
    "google/gemini-3-flash-image",
    "qwen3-vl:8b",
    "influx-chat",
    "llama3.2",
    "deepseek/deepseek-v4-flash",
    "a-model-nobody-knows",
  ])("keeps %s", (id) => {
    expect(isChatModelId(id)).toBe(true)
  })
})

describe("isEmbeddingModelId", () => {
  it.each(["text-embedding-3-small", "nomic-embed-text:latest", "BAAI/bge-m3", "all-minilm"])(
    "knows %s",
    (id) => expect(isEmbeddingModelId(id)).toBe(true)
  )
  it.each(["gpt-5.4", "BAAI/bge-reranker-v2-m3", "whisper-1", "forge-1"])("rules out %s", (id) =>
    expect(isEmbeddingModelId(id)).toBe(false)
  )
})

describe("SystemOne / decision model discovery metadata", () => {
  it("parses supported_endpoints, is_stream and multimodal and avoids false chat defaults", () => {
    const parsed = parseProviderModelsWire({
      data: [
        {
          id: "gemini-decision-2",
          owned_by: "aiden-aiproxy",
          display_name: "gemini-decision-2",
          multimodal: true,
          supported_endpoints: ["/api/v1/systemone"],
          is_stream: false,
          is_responses: false,
        },
        {
          id: "gemini-4-neon",
          owned_by: "aiden-aiproxy",
          multimodal: true,
          is_stream: true,
        },
      ],
    })
    const snapshot = buildCustomProviderModelDiscoverySnapshot({
      providerId: "aiden-8788",
      provider: { discoveredModels: parsed, discoveredModelsLastFetched: Date.now() },
    })
    const decision = snapshot.models.find((m) => m.id === "gemini-decision-2")
    const chat = snapshot.models.find((m) => m.id === "gemini-4-neon")
    expect(decision).toMatchObject({
      id: "gemini-decision-2",
      supportsDecisions: true,
      supportedEndpoints: ["/api/v1/systemone"],
      supportsStreaming: false,
      supportsTools: false,
      supportsVision: true,
    })
    expect(chat).toMatchObject({
      id: "gemini-4-neon",
      supportsStreaming: true,
      supportsTools: true,
      supportsVision: true,
    })
  })

  it("ignores non-boolean vendor is_stream / multimodal shapes without throwing", () => {
    const parsed = parseProviderModelsWire({
      data: [
        {
          id: "vendor-quirk",
          is_stream: 1,
          multimodal: ["image", "audio"],
          supported_endpoints: ["/api/v1/systemone/"],
        },
      ],
    })
    expect(parsed[0]).toMatchObject({
      id: "vendor-quirk",
      supportsDecisions: true,
      supportedEndpoints: ["/api/v1/systemone/"],
    })
    expect(parsed[0].supportsStreaming).toBeUndefined()
    expect(parsed[0].supportsVision).toBeUndefined()
  })
})
