import { DEFAULT_RETRIEVAL_SETTINGS, type RetrievalSettings } from "@/types/retrieval/settings"
import { deriveRetrievalVectorStoreConfig } from "./vector-store-config"

const embedding = { provider: "openai" as const, model: "text-embedding-3-small", apiKey: "sk" }

function settings(storage: RetrievalSettings["storage"], patch: Partial<RetrievalSettings> = {}) {
  return { ...DEFAULT_RETRIEVAL_SETTINGS, embedding, storage, ...patch }
}

describe("deriveRetrievalVectorStoreConfig", () => {
  it("is null while the embedding is not ready, unless the caller only deletes", () => {
    const keyless = settings(
      { vectorBackend: "qdrant", qdrant: { url: "http://q" } },
      { embedding: { ...embedding, apiKey: "" } }
    )
    expect(deriveRetrievalVectorStoreConfig(keyless)).toBeNull()
    expect(
      deriveRetrievalVectorStoreConfig(keyless, { requireEmbeddingCredentials: false })
    ).toMatchObject({ provider: "qdrant", qdrantUrl: "http://q" })
  })

  it("points each cloud backend at its retrieval credential id", () => {
    expect(
      deriveRetrievalVectorStoreConfig(
        settings({ vectorBackend: "qdrant", qdrant: { url: "http://q", apiKey: "qk" } })
      )
    ).toMatchObject({
      provider: "qdrant",
      configId: "retrieval-qdrant",
      qdrantApiKey: "qk",
      embeddingApiKey: "sk",
      embeddingConfig: { provider: "openai", model: "text-embedding-3-small" },
    })
    expect(
      deriveRetrievalVectorStoreConfig(
        settings({ vectorBackend: "pinecone", pinecone: { apiKey: "pk", indexName: "idx" } })
      )
    ).toMatchObject({
      provider: "pinecone",
      configId: "retrieval-pinecone",
      pineconeIndexName: "idx",
    })
    expect(
      deriveRetrievalVectorStoreConfig(
        settings({ vectorBackend: "weaviate", weaviate: { url: "https://w" } })
      )
    ).toMatchObject({ provider: "weaviate", configId: "retrieval-weaviate" })
    expect(
      deriveRetrievalVectorStoreConfig(
        settings({ vectorBackend: "milvus", milvus: { address: "m:19530", ssl: true } })
      )
    ).toMatchObject({ provider: "milvus", milvusAddress: "m:19530", milvusSsl: true })
    expect(
      deriveRetrievalVectorStoreConfig(
        settings({ vectorBackend: "chroma", chroma: { mode: "server", serverUrl: "http://c" } })
      )
    ).toMatchObject({ provider: "chroma", chromaServerUrl: "http://c" })
  })

  it("is null for an incomplete backend", () => {
    expect(deriveRetrievalVectorStoreConfig(settings({ vectorBackend: "qdrant" }))).toBeNull()
    expect(
      deriveRetrievalVectorStoreConfig(
        settings({ vectorBackend: "pinecone", pinecone: { apiKey: "pk" } } as never)
      )
    ).toBeNull()
    expect(deriveRetrievalVectorStoreConfig(settings({ vectorBackend: "milvus" }))).toBeNull()
    expect(
      deriveRetrievalVectorStoreConfig(
        settings({ vectorBackend: "chroma", chroma: { mode: "embedded" } } as never)
      )
    ).toBeNull()
  })

  it("always configures the native store", () => {
    expect(deriveRetrievalVectorStoreConfig(settings({ vectorBackend: "native" }))).toMatchObject({
      provider: "native",
      native: {},
    })
  })
})
