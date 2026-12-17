/**
 * The vector store client config the retrieval settings describe (ADR-0115
 * §12.2). `null` while the chosen backend is incomplete (no URL, index or
 * address), and by default also while the embedding is not ready: a store
 * that cannot embed cannot serve the vector search path.
 *
 * Deleting a corpus's vectors needs no embedding, so cleanup paths pass
 * `requireEmbeddingCredentials: false` and still reach the store.
 */

import type { createVectorStore } from "@cognia/vector/store"
import type { RetrievalSettings } from "@/types/retrieval/settings"
import { isRetrievalEmbeddingReady } from "./embedding-readiness"
import { getRetrievalVectorConfigId } from "./vector-credentials"

export type RetrievalVectorStoreConfig = Parameters<typeof createVectorStore>[0]

export function deriveRetrievalVectorStoreConfig(
  settings: RetrievalSettings,
  options: { requireEmbeddingCredentials?: boolean } = {}
): RetrievalVectorStoreConfig | null {
  if (
    (options.requireEmbeddingCredentials ?? true) &&
    !isRetrievalEmbeddingReady(settings.embedding)
  ) {
    return null
  }
  const storage = settings.storage
  const embedding = {
    provider: settings.embedding.provider,
    model: settings.embedding.model,
    dimensions: undefined as number | undefined,
    baseURL: settings.embedding.baseURL,
    bedrock: settings.embedding.bedrock,
  }
  const embeddingApiKey = settings.embedding.apiKey
  switch (storage.vectorBackend) {
    case "qdrant":
      return storage.qdrant?.url
        ? {
            provider: "qdrant",
            configId: getRetrievalVectorConfigId("qdrant"),
            embeddingConfig: embedding,
            embeddingApiKey,
            qdrantUrl: storage.qdrant.url,
            qdrantApiKey: storage.qdrant.apiKey,
          }
        : null
    case "pinecone":
      return storage.pinecone?.apiKey && storage.pinecone.indexName
        ? {
            provider: "pinecone",
            configId: getRetrievalVectorConfigId("pinecone"),
            embeddingConfig: embedding,
            embeddingApiKey,
            pineconeApiKey: storage.pinecone.apiKey,
            pineconeIndexName: storage.pinecone.indexName,
            pineconeNamespace: storage.pinecone.namespace,
          }
        : null
    case "weaviate":
      return storage.weaviate?.url
        ? {
            provider: "weaviate",
            configId: getRetrievalVectorConfigId("weaviate"),
            embeddingConfig: embedding,
            embeddingApiKey,
            weaviateUrl: storage.weaviate.url,
            weaviateApiKey: storage.weaviate.apiKey,
          }
        : null
    case "milvus":
      return storage.milvus?.address
        ? {
            provider: "milvus",
            configId: getRetrievalVectorConfigId("milvus"),
            embeddingConfig: embedding,
            embeddingApiKey,
            milvusAddress: storage.milvus.address,
            milvusToken: storage.milvus.token,
            milvusSsl: storage.milvus.ssl,
          }
        : null
    case "chroma":
      return storage.chroma?.mode === "server" && storage.chroma.serverUrl
        ? {
            provider: "chroma",
            configId: getRetrievalVectorConfigId("chroma"),
            embeddingConfig: embedding,
            embeddingApiKey,
            chromaMode: storage.chroma?.mode,
            chromaServerUrl: storage.chroma?.serverUrl,
          }
        : null
    case "native":
      return {
        provider: "native",
        embeddingConfig: embedding,
        embeddingApiKey,
        native: {},
      }
  }
}
