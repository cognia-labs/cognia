/** @jest-environment jsdom */
/**
 * Tests for Embedding utilities
 */

jest.mock("@cognia/provider-embedding/embedding", () => ({
  generateEmbedding: jest.fn(),
  generateEmbeddings: jest.fn(),
  cosineSimilarity: jest.fn((a: number[], b: number[]) => {
    const dot = a.reduce((sum, value, index) => sum + value * (b[index] ?? 0), 0)
    const magA = Math.sqrt(a.reduce((sum, value) => sum + value * value, 0))
    const magB = Math.sqrt(b.reduce((sum, value) => sum + value * value, 0))
    return dot / (magA * magB)
  }),
}))

jest.mock("@cognia/transformers-runtime", () => ({
  getTransformersManager: jest.fn(),
}))

const createBedrockSidecarEmbeddingModel = jest.fn((..._args: unknown[]) => ({
  modelId: "bedrock-sidecar",
}))

import {
  DEFAULT_EMBEDDING_MODELS,
  EmbeddingProviderRuntimeError,
  TRANSFORMERS_RUNTIME_ERROR_CODE,
  TRANSFORMERS_RUNTIME_ERROR_MESSAGE,
  assertEmbeddingProviderRuntimeAvailable,
  calculateSimilarity,
  embeddingProviderRequiresApiKey,
  embeddingConnection,
  generateEmbedding,
  generateEmbeddings,
  isTransformersRuntimeAvailable,
  isTransformersRuntimeUnavailableError,
  normalizeTextForEmbedding,
  type EmbeddingProvider,
} from "./embedding"

import {
  setVectorRuntimeAdapters,
  resetVectorRuntimeAdaptersForTesting,
  type VectorRuntimeAdapters,
} from "./runtime-adapters"

beforeEach(() => {
  setVectorRuntimeAdapters({
    isTauri: () => false,
    createBedrockEmbeddingModel:
      createBedrockSidecarEmbeddingModel as unknown as VectorRuntimeAdapters["createBedrockEmbeddingModel"],
    dispatchDocumentsIndexed: jest.fn(),
    dispatchVectorSearch: jest.fn(),
  })
})

import * as providerEmbedding from "@cognia/provider-embedding/embedding"

const mockGenerateAiEmbedding = jest.mocked(providerEmbedding.generateEmbedding)
const mockGenerateAiEmbeddings = jest.mocked(providerEmbedding.generateEmbeddings)
const mockGetTransformersManager = jest.requireMock("@cognia/transformers-runtime")
  .getTransformersManager as jest.Mock

describe("DEFAULT_EMBEDDING_MODELS", () => {
  it("has a native Amazon Bedrock model config", () => {
    expect(DEFAULT_EMBEDDING_MODELS["amazon-bedrock"]).toMatchObject({
      provider: "amazon-bedrock",
      model: "amazon.titan-embed-text-v2:0",
      dimensions: 1024,
    })
  })
  it("has OpenAI model config", () => {
    expect(DEFAULT_EMBEDDING_MODELS.openai).toBeDefined()
    expect(DEFAULT_EMBEDDING_MODELS.openai.provider).toBe("openai")
    expect(DEFAULT_EMBEDDING_MODELS.openai.model).toBe("text-embedding-3-small")
    expect(DEFAULT_EMBEDDING_MODELS.openai.dimensions).toBe(1536)
  })

  it("has Google model config", () => {
    expect(DEFAULT_EMBEDDING_MODELS.google).toBeDefined()
    expect(DEFAULT_EMBEDDING_MODELS.google.provider).toBe("google")
    expect(DEFAULT_EMBEDDING_MODELS.google.model).toBe("text-embedding-004")
    expect(DEFAULT_EMBEDDING_MODELS.google.dimensions).toBe(768)
  })

  it("has Cohere model config", () => {
    expect(DEFAULT_EMBEDDING_MODELS.cohere).toBeDefined()
    expect(DEFAULT_EMBEDDING_MODELS.cohere.provider).toBe("cohere")
    expect(DEFAULT_EMBEDDING_MODELS.cohere.model).toBe("embed-english-v3.0")
    expect(DEFAULT_EMBEDDING_MODELS.cohere.dimensions).toBe(1024)
  })

  it("has Mistral model config", () => {
    expect(DEFAULT_EMBEDDING_MODELS.mistral).toBeDefined()
    expect(DEFAULT_EMBEDDING_MODELS.mistral.provider).toBe("mistral")
    expect(DEFAULT_EMBEDDING_MODELS.mistral.model).toBe("mistral-embed")
    expect(DEFAULT_EMBEDDING_MODELS.mistral.dimensions).toBe(1024)
  })

  it("has Transformers.js model config", () => {
    expect(DEFAULT_EMBEDDING_MODELS.transformersjs).toBeDefined()
    expect(DEFAULT_EMBEDDING_MODELS.transformersjs.provider).toBe("transformersjs")
    expect(DEFAULT_EMBEDDING_MODELS.transformersjs.model).toBe("Xenova/all-MiniLM-L6-v2")
    expect(DEFAULT_EMBEDDING_MODELS.transformersjs.dimensions).toBe(384)
  })

  it("all configs have required properties", () => {
    const providers: EmbeddingProvider[] = [
      "openai",
      "google",
      "cohere",
      "mistral",
      "transformersjs",
    ]

    providers.forEach((provider) => {
      const config = DEFAULT_EMBEDDING_MODELS[provider]
      expect(config.provider).toBeDefined()
      expect(config.model).toBeDefined()
      expect(typeof config.dimensions).toBe("number")
      expect(config.dimensions).toBeGreaterThan(0)
    })
  })
})

describe("Amazon Bedrock embedding wiring", () => {
  it("uses the same host model for default-chain batch embeddings", async () => {
    mockGenerateAiEmbeddings.mockResolvedValueOnce({ embeddings: [[0.1], [0.2]] })
    await generateEmbeddings(
      ["first", "second"],
      {
        provider: "amazon-bedrock",
        model: "titan",
        bedrock: { authMode: "default-chain", region: "us-east-1" },
      },
      ""
    )
    expect(mockGenerateAiEmbeddings).toHaveBeenCalledWith(
      ["first", "second"],
      expect.objectContaining({ bedrockModel: { modelId: "bedrock-sidecar" } })
    )
  })

  it("fails before model execution when default-chain capabilities are missing", async () => {
    resetVectorRuntimeAdaptersForTesting()
    mockGenerateAiEmbedding.mockClear()
    await expect(
      generateEmbedding(
        "text",
        {
          provider: "amazon-bedrock",
          model: "titan",
          bedrock: { authMode: "default-chain", region: "us-east-1" },
        },
        ""
      )
    ).rejects.toThrow("Vector runtime adapters have not been installed")
    expect(mockGenerateAiEmbedding).not.toHaveBeenCalled()
  })

  it("uses the sidecar proxy for a default-chain embedding", async () => {
    mockGenerateAiEmbedding.mockResolvedValueOnce({ embedding: [0.1, 0.2] })
    await generateEmbedding(
      "safe text",
      {
        provider: "amazon-bedrock",
        model: "amazon.titan-embed-text-v2:0",
        bedrock: { authMode: "default-chain", region: "us-east-1" },
      },
      ""
    )
    expect(createBedrockSidecarEmbeddingModel).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: "amazon.titan-embed-text-v2:0" })
    )
    expect(mockGenerateAiEmbedding).toHaveBeenCalledWith(
      "safe text",
      expect.objectContaining({
        provider: "amazon-bedrock",
        bedrockModel: { modelId: "bedrock-sidecar" },
      })
    )
  })
})

describe("calculateSimilarity", () => {
  it("returns 1 for identical vectors", () => {
    const vector = [1, 0, 0]
    const result = calculateSimilarity(vector, vector)

    expect(result).toBeCloseTo(1, 5)
  })

  it("returns -1 for opposite vectors", () => {
    const a = [1, 0, 0]
    const b = [-1, 0, 0]
    const result = calculateSimilarity(a, b)

    expect(result).toBeCloseTo(-1, 5)
  })

  it("returns 0 for orthogonal vectors", () => {
    const a = [1, 0, 0]
    const b = [0, 1, 0]
    const result = calculateSimilarity(a, b)

    expect(result).toBeCloseTo(0, 5)
  })

  it("handles normalized vectors", () => {
    const a = [0.6, 0.8, 0]
    const b = [0.6, 0.8, 0]
    const result = calculateSimilarity(a, b)

    expect(result).toBeCloseTo(1, 5)
  })

  it("handles high-dimensional vectors", () => {
    const dim = 1536
    const a = new Array(dim).fill(1 / Math.sqrt(dim))
    const b = new Array(dim).fill(1 / Math.sqrt(dim))
    const result = calculateSimilarity(a, b)

    expect(result).toBeCloseTo(1, 2)
  })

  it("returns value between -1 and 1", () => {
    const a = [0.5, 0.3, 0.8, 0.1]
    const b = [0.2, 0.9, 0.4, 0.6]
    const result = calculateSimilarity(a, b)

    expect(result).toBeGreaterThanOrEqual(-1)
    expect(result).toBeLessThanOrEqual(1)
  })
})

describe("embeddingConnection", () => {
  it("takes key, address and headers from the provider's own row", () => {
    const rows = {
      openai: {
        apiKey: "relay-key",
        baseURL: "https://relay.example/v1",
        customHeaders: { "X-Tenant": "a" },
      },
      google: { apiKey: "google-key" },
    }
    expect(embeddingConnection("openai", rows)).toEqual({
      apiKey: "relay-key",
      baseURL: "https://relay.example/v1",
      headers: { "X-Tenant": "a" },
      bedrock: undefined,
    })
    // An unset address is left to the embedding SDK.
    expect(embeddingConnection("google", rows)).toMatchObject({
      apiKey: "google-key",
      baseURL: undefined,
    })
  })

  it.each([
    ["cohere", "https://api.cohere.com/compatibility/v1"],
    ["cohere", "https://api.cohere.com/compatibility/v1/"],
    ["ollama", "http://localhost:11434/v1"],
    ["ollama", "http://localhost:11434"],
  ] as const)("leaves %s's shipped chat address %s to the embedding SDK", (provider, baseURL) => {
    expect(
      embeddingConnection(provider, { [provider]: { apiKey: "FAKE", baseURL } }).baseURL
    ).toBeUndefined()
  })

  it("keeps another path on the vendor's server", () => {
    const row = { apiKey: "FAKE", baseURL: "https://api.cohere.com/v2" }
    expect(embeddingConnection("cohere", { cohere: row }).baseURL).toBe("https://api.cohere.com/v2")
  })

  it("uses the active key of a row that only has a key pool", () => {
    const row = { apiKeys: ["first", "second"], currentKeyIndex: 1 }
    expect(embeddingConnection("mistral", { mistral: row }).apiKey).toBe("second")
  })

  it("has no key without a row, and never borrows another provider's", () => {
    const rows = { openai: { apiKey: "sk-openai-key" } }
    expect(embeddingConnection("google", rows).apiKey).toBe("")
    expect(embeddingConnection("voyage", rows).apiKey).toBe("")
    expect(embeddingConnection("transformersjs", rows).apiKey).toBe("")
  })

  it("reads Bedrock from its nested connection", () => {
    const bedrock = { authMode: "api-key" as const, region: "us-east-1", apiKey: "bedrock-key" }
    expect(embeddingConnection("amazon-bedrock", { bedrock: { bedrock } })).toMatchObject({
      apiKey: "bedrock-key",
      bedrock,
    })
  })
})

describe("embedding provider configuration and runtime guards", () => {
  const originalWorker = global.Worker

  afterEach(() => {
    if (originalWorker === undefined) {
      Reflect.deleteProperty(global, "Worker")
    } else {
      global.Worker = originalWorker
    }
  })

  it("detects Transformers runtime availability and throws typed runtime errors", () => {
    Reflect.deleteProperty(global, "Worker")

    expect(isTransformersRuntimeAvailable()).toBe(false)
    expect(() => assertEmbeddingProviderRuntimeAvailable("transformersjs")).toThrow(
      EmbeddingProviderRuntimeError
    )
    expect(() => assertEmbeddingProviderRuntimeAvailable("openai")).not.toThrow()

    const error = new EmbeddingProviderRuntimeError("custom message", "runtime_unavailable")
    expect(error.name).toBe("EmbeddingProviderRuntimeError")
    expect(error.code).toBe(TRANSFORMERS_RUNTIME_ERROR_CODE)

    global.Worker = function MockWorker() {} as unknown as typeof Worker
    expect(isTransformersRuntimeAvailable()).toBe(true)
    expect(() => assertEmbeddingProviderRuntimeAvailable("transformersjs")).not.toThrow()
  })

  it("identifies runtime-unavailable errors by code or message", () => {
    expect(isTransformersRuntimeUnavailableError(null)).toBe(false)
    expect(isTransformersRuntimeUnavailableError("plain string")).toBe(false)
    expect(isTransformersRuntimeUnavailableError({ code: TRANSFORMERS_RUNTIME_ERROR_CODE })).toBe(
      true
    )
    expect(
      isTransformersRuntimeUnavailableError({ message: TRANSFORMERS_RUNTIME_ERROR_MESSAGE })
    ).toBe(true)
    expect(isTransformersRuntimeUnavailableError(new Error("other"))).toBe(false)
  })
})

describe("embedding execution adapters", () => {
  const originalWorker = global.Worker

  beforeEach(() => {
    mockGenerateAiEmbedding.mockReset()
    mockGenerateAiEmbeddings.mockReset()
    mockGetTransformersManager.mockReset()
    global.Worker = function MockWorker() {} as unknown as typeof Worker
  })

  afterEach(() => {
    if (originalWorker === undefined) {
      Reflect.deleteProperty(global, "Worker")
    } else {
      global.Worker = originalWorker
    }
  })

  it("forwards abort and differentiates Cohere document and query inputs", async () => {
    mockGenerateAiEmbedding.mockResolvedValue({ embedding: [0.1] })
    mockGenerateAiEmbeddings.mockResolvedValue({ embeddings: [[0.1]] })
    const abortSignal = new AbortController().signal
    const config = { provider: "cohere" as const, model: "e", abortSignal }
    await generateEmbedding("query", config, "key")
    await generateEmbeddings(["doc"], { ...config, purpose: "document" }, "key")
    expect(mockGenerateAiEmbedding).toHaveBeenCalledWith(
      "query",
      expect.objectContaining({
        abortSignal,
        providerOptions: { cohere: { inputType: "search_query" } },
      })
    )
    expect(mockGenerateAiEmbeddings).toHaveBeenCalledWith(
      ["doc"],
      expect.objectContaining({
        abortSignal,
        providerOptions: { cohere: { inputType: "search_document" } },
      })
    )
  })

  it("delegates single and batch embeddings to the provider-embedding adapter", async () => {
    mockGenerateAiEmbedding.mockResolvedValue({ embedding: [0.1, 0.2] })
    mockGenerateAiEmbeddings.mockResolvedValue({ embeddings: [[0.1], [0.2]] })

    await expect(
      generateEmbedding(
        "hello",
        {
          provider: "openai",
          model: "text-embedding-3-small",
          dimensions: 2,
          baseURL: "https://p",
        },
        "sk"
      )
    ).resolves.toEqual({
      embedding: [0.1, 0.2],
      model: "text-embedding-3-small",
      provider: "openai",
    })
    await expect(
      generateEmbeddings(
        ["a", "b"],
        {
          provider: "openai",
          model: "text-embedding-3-small",
          dimensions: 2,
          baseURL: "https://p",
        },
        "sk"
      )
    ).resolves.toEqual({
      embeddings: [[0.1], [0.2]],
      model: "text-embedding-3-small",
      provider: "openai",
    })

    expect(mockGenerateAiEmbedding).toHaveBeenCalledWith("hello", {
      provider: "openai",
      model: "text-embedding-3-small",
      apiKey: "sk",
      dimensions: 2,
      baseURL: "https://p",
    })
    expect(mockGenerateAiEmbeddings).toHaveBeenCalledWith(["a", "b"], {
      provider: "openai",
      model: "text-embedding-3-small",
      apiKey: "sk",
      dimensions: 2,
      baseURL: "https://p",
    })
  })

  it("rejects missing API keys before invoking keyed providers", async () => {
    await expect(
      generateEmbedding("hello", { provider: "openai", model: "text-embedding-3-small" }, "")
    ).rejects.toThrow("requires an API key")
    expect(mockGenerateAiEmbedding).not.toHaveBeenCalled()
  })

  it("uses the Transformers manager for browser-local single and batch embeddings", async () => {
    const abortSignal = new AbortController().signal
    const manager = {
      generateEmbedding: jest.fn().mockResolvedValue({ embedding: [0.3, 0.4] }),
      generateEmbeddings: jest.fn().mockResolvedValue({ embeddings: [[0.3], [0.4]] }),
    }
    mockGetTransformersManager.mockReturnValue(manager)

    await expect(
      generateEmbedding(
        "hello",
        { provider: "transformersjs", model: "Xenova/model", abortSignal },
        ""
      )
    ).resolves.toEqual({
      embedding: [0.3, 0.4],
      model: "Xenova/model",
      provider: "transformersjs",
    })
    await expect(
      generateEmbeddings(
        ["a", "b"],
        { provider: "transformersjs", model: "Xenova/model", abortSignal },
        ""
      )
    ).resolves.toEqual({
      embeddings: [[0.3], [0.4]],
      model: "Xenova/model",
      provider: "transformersjs",
    })

    expect(manager.generateEmbedding).toHaveBeenCalledWith("hello", "Xenova/model", {
      signal: abortSignal,
    })
    expect(manager.generateEmbeddings).toHaveBeenCalledWith(["a", "b"], "Xenova/model", {
      signal: abortSignal,
    })
    await expect(
      generateEmbedding(
        "x",
        { provider: "transformersjs", model: "Xenova/model", dimensions: 1 },
        ""
      )
    ).rejects.toThrow(/dimensions/)
  })
})

describe("embeddingProviderRequiresApiKey", () => {
  it("requires a key for cloud providers, not for local/browser ones", () => {
    expect(embeddingProviderRequiresApiKey("openai")).toBe(true)
    expect(embeddingProviderRequiresApiKey("voyage")).toBe(true)
    expect(embeddingProviderRequiresApiKey("ollama")).toBe(false)
    expect(embeddingProviderRequiresApiKey("lmstudio")).toBe(false)
    expect(embeddingProviderRequiresApiKey("transformersjs")).toBe(false)
  })
})

describe("normalizeTextForEmbedding", () => {
  it("trims whitespace", () => {
    const result = normalizeTextForEmbedding("  text  ")

    expect(result).toBe("text")
  })

  it("normalizes multiple spaces to single space", () => {
    const result = normalizeTextForEmbedding("hello    world")

    expect(result).toBe("hello world")
  })

  it("converts newlines to spaces", () => {
    const result = normalizeTextForEmbedding("line1\nline2\nline3")

    expect(result).toBe("line1 line2 line3")
  })

  it("handles multiple newlines", () => {
    const result = normalizeTextForEmbedding("para1\n\n\npara2")

    expect(result).toBe("para1 para2")
  })

  it("handles tabs", () => {
    const result = normalizeTextForEmbedding("col1\tcol2\tcol3")

    expect(result).toBe("col1 col2 col3")
  })

  it("handles mixed whitespace", () => {
    const result = normalizeTextForEmbedding("  hello \n\n world  \t test  ")

    expect(result).toBe("hello world test")
  })

  it("returns empty string for whitespace-only input", () => {
    const result = normalizeTextForEmbedding("   \n\n   ")

    expect(result).toBe("")
  })

  it("preserves single words", () => {
    const result = normalizeTextForEmbedding("word")

    expect(result).toBe("word")
  })

  it("handles empty string", () => {
    const result = normalizeTextForEmbedding("")

    expect(result).toBe("")
  })
})
