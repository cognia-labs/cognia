jest.mock("./settings-store", () => ({ getRetrievalSettings: jest.fn() }))
jest.mock("@cognia/vector/store", () => ({ createVectorStore: jest.fn() }))
jest.mock("./models", () => ({
  buildRetrievalRerankClient: jest.fn(),
  buildRetrievalExpansionModel: jest.fn(),
}))

import { createVectorStore } from "@cognia/vector/store"
import { DEFAULT_RETRIEVAL_SETTINGS, type RetrievalSettings } from "@/types/retrieval/settings"
import { buildRetrievalExpansionModel, buildRetrievalRerankClient } from "./models"
import {
  buildRetrievalRuntime,
  tryBuildRetrievalReranker,
  tryBuildRetrievalVectorDeps,
} from "./runtime"
import { getRetrievalSettings } from "./settings-store"

const embedding = { provider: "openai" as const, model: "text-embedding-3-small", apiKey: "sk" }
const qdrant: RetrievalSettings["storage"] = {
  vectorBackend: "qdrant",
  qdrant: { url: "http://q" },
}

function settings(patch: Partial<RetrievalSettings> = {}): RetrievalSettings {
  return { ...DEFAULT_RETRIEVAL_SETTINGS, embedding, storage: qdrant, ...patch }
}

const store = { provider: "qdrant", addDocuments: jest.fn() }

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(createVectorStore).mockReturnValue(store as never)
  jest.mocked(buildRetrievalRerankClient).mockReturnValue(undefined)
  jest.mocked(buildRetrievalExpansionModel).mockReturnValue(undefined)
})

describe("buildRetrievalRuntime", () => {
  it("is keyword-only without an embedding, but keeps the cleanup store", async () => {
    const runtime = await buildRetrievalRuntime({
      settings: settings({ embedding: { ...embedding, apiKey: "" } }),
      appSettings: null,
    })
    expect(runtime.vector).toBeUndefined()
    expect(runtime.vectorUnavailable).toEqual({ reason: "embedding-not-configured" })
    expect(runtime.cleanupStore).toBe(store)
  })

  it("reports an incomplete backend", async () => {
    const runtime = await buildRetrievalRuntime({
      settings: settings({ storage: { vectorBackend: "qdrant" } }),
      appSettings: null,
    })
    expect(runtime.vectorUnavailable).toEqual({ reason: "incomplete-storage" })
    expect(runtime.cleanupStore).toBeUndefined()
  })

  it("reports a store client that cannot be built", async () => {
    jest.mocked(createVectorStore).mockImplementation(() => {
      throw new Error("native bridge missing")
    })
    const runtime = await buildRetrievalRuntime({ settings: settings(), appSettings: null })
    expect(runtime.vectorUnavailable).toEqual({
      reason: "adapter-unavailable",
      error: "native bridge missing",
    })
    expect(runtime.cleanupStore).toBeUndefined()
  })

  it("builds the vector leg from the retrieval settings alone", async () => {
    const runtime = await buildRetrievalRuntime({ settings: settings(), appSettings: null })
    expect(runtime.vector).toEqual({ store, embedding, vectorBackend: "qdrant" })
    expect(createVectorStore).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "qdrant", configId: "retrieval-qdrant" })
    )
  })

  it("reads the settings row when none is passed", async () => {
    jest.mocked(getRetrievalSettings).mockResolvedValue(settings())
    await buildRetrievalRuntime({ appSettings: null })
    expect(getRetrievalSettings).toHaveBeenCalledTimes(1)
  })

  it("falls back to the lexical reranker when no model is picked", async () => {
    const runtime = await buildRetrievalRuntime({
      settings: settings({ reranker: { enabled: true } }),
      appSettings: null,
    })
    expect(runtime.reranker).toMatchObject({ model: "lexical", overFetch: 3 })
    expect(typeof runtime.reranker?.scorer).toBe("function")
    expect(runtime.vector?.reranker).toBe(runtime.reranker)
  })

  it("keeps the reranker on a keyword-only runtime", async () => {
    const runtime = await buildRetrievalRuntime({
      settings: settings({ reranker: { enabled: true }, embedding: { ...embedding, apiKey: "" } }),
      appSettings: null,
    })
    expect(runtime.reranker?.model).toBe("lexical")
  })

  it("batches a picked rerank model over a wider pool", async () => {
    jest.mocked(buildRetrievalRerankClient).mockReturnValue({
      client: { complete: jest.fn() } as never,
      providerId: "openai",
    })
    const runtime = await buildRetrievalRuntime({
      settings: settings({
        reranker: { enabled: true, model: { providerOverride: "openai", model: "gpt-4o-mini" } },
      }),
      appSettings: null,
    })
    expect(runtime.reranker).toMatchObject({ model: "gpt-4o-mini", overFetch: 5, timeoutMs: 8000 })
    expect(typeof runtime.reranker?.batchScorer).toBe("function")
  })

  it("adds the expansion leg, billed to its provider, only with a picked model", async () => {
    const off = await buildRetrievalRuntime({
      settings: settings({ queryExpansion: { enabled: true, strategy: "hyde" } }),
      appSettings: null,
    })
    expect(off.vector?.expansion).toBeUndefined()

    jest.mocked(buildRetrievalExpansionModel).mockReturnValue({
      model: { __model: true } as never,
      providerId: "deepseek",
    })
    const on = await buildRetrievalRuntime({
      settings: settings({
        queryExpansion: {
          enabled: true,
          strategy: "stepback",
          model: { providerOverride: "deepseek" },
        },
      }),
      appSettings: null,
    })
    expect(on.vector?.expansion).toEqual({
      model: { __model: true },
      providerId: "deepseek",
      strategy: "stepback",
    })
  })
})

describe("tryBuildRetrievalVectorDeps", () => {
  it("returns the vector leg, or undefined when the settings cannot be read", async () => {
    jest.mocked(getRetrievalSettings).mockResolvedValueOnce(settings())
    await expect(tryBuildRetrievalVectorDeps()).resolves.toMatchObject({ vectorBackend: "qdrant" })
    jest.mocked(getRetrievalSettings).mockRejectedValueOnce(new Error("db closed"))
    await expect(tryBuildRetrievalVectorDeps()).resolves.toBeUndefined()
  })
})

describe("tryBuildRetrievalReranker", () => {
  it("keeps the optional reranker disabled if lazy client construction rejects", async () => {
    jest.mocked(getRetrievalSettings).mockResolvedValueOnce(
      settings({
        reranker: { enabled: true, model: { providerOverride: "openai", model: "gpt-4o-mini" } },
      })
    )
    jest.mocked(buildRetrievalRerankClient).mockImplementationOnce(() => {
      throw new Error("client unavailable")
    })
    await expect(tryBuildRetrievalReranker()).resolves.toBeUndefined()
  })

  it("is the settings' rerank pass, even without a vector leg", async () => {
    jest
      .mocked(getRetrievalSettings)
      .mockResolvedValueOnce(
        settings({ reranker: { enabled: true }, embedding: { ...embedding, apiKey: "" } })
      )
    const reranker = await tryBuildRetrievalReranker()
    expect(reranker?.model).toBe("lexical")
    expect(createVectorStore).not.toHaveBeenCalled()
  })

  it("is undefined while reranking is off or the settings cannot be read", async () => {
    jest.mocked(getRetrievalSettings).mockResolvedValueOnce(settings())
    await expect(tryBuildRetrievalReranker()).resolves.toBeUndefined()
    jest.mocked(getRetrievalSettings).mockRejectedValueOnce(new Error("db closed"))
    await expect(tryBuildRetrievalReranker()).resolves.toBeUndefined()
  })
})
