/**
 * Retrieval settings (ADR-0115 §12.2): the one embedding model, vector backend,
 * reranker and query expansion every retrieval domain (workspace knowledge,
 * knowledge bases, the Digital Twin, memory) shares. Stored as one row of the
 * `settings` table under the id `retrieval-runtime`, with every key in the
 * keyring; see `lib/retrieval/settings-store.ts`.
 *
 * Embedding is optional. Without a ready embedding model every corpus is
 * indexed and searched by keyword only, and the vector leg reports that it is
 * not configured.
 */

import type { UtilityModelConfig } from "@cognia/agent-config-types"
import type { RagEmbeddingProvider } from "@cognia/provider-embedding/embedding-catalog"
import type { BedrockConnectionSettings } from "@cognia/provider-types"
import type { VectorBackend } from "@/types/twin"

export type { VectorBackend }

/** Where vectors are written. Credentials are hydrated from the keyring on read. */
export interface RetrievalStorageConfig {
  vectorBackend: VectorBackend
  qdrant?: { url: string; apiKey?: string }
  pinecone?: { apiKey: string; indexName: string; namespace?: string }
  weaviate?: { url: string; apiKey?: string }
  milvus?: { address: string; token?: string; ssl?: boolean }
  chroma?: { mode: "embedded" | "server"; serverUrl?: string }
}

/** The embedding model every domain embeds with. */
export interface RetrievalEmbeddingSettings {
  provider: RagEmbeddingProvider
  model: string
  apiKey: string
  baseURL?: string
  bedrock?: BedrockConnectionSettings
}

/** A chat model picked from the configured providers (the utility-model shape). */
export type RetrievalModelChoice = Pick<UtilityModelConfig, "providerOverride" | "model">

export interface RetrievalRerankSettings {
  /**
   * When true, retrieval over-fetches a wider candidate pool and re-scores it
   * before keeping the top-K. When false it keeps the first-stage order.
   */
  enabled: boolean
  /**
   * The model that scores the pool. Absent means the built-in, key-free
   * lexical scorer (cosine score blended with query-term coverage).
   */
  model?: RetrievalModelChoice
}

export interface RetrievalQueryExpansionSettings {
  /**
   * When true (and the domain opts in), retrieval writes a hypothetical answer
   * (HyDE) or a broader step-back query with `model`, embeds it and fuses the
   * second vector ranking with the first. Heuristic synonym expansion runs
   * without a model.
   */
  enabled: boolean
  /** `"hyde"` = hypothetical-answer embedding; `"stepback"` = broader step-back query. */
  strategy: "hyde" | "stepback"
  /** The model that writes the expansion. Absent means heuristic expansion only. */
  model?: RetrievalModelChoice
}

export interface RetrievalSettings {
  storage: RetrievalStorageConfig
  embedding: RetrievalEmbeddingSettings
  reranker: RetrievalRerankSettings
  queryExpansion: RetrievalQueryExpansionSettings
}

export const DEFAULT_RETRIEVAL_SETTINGS: RetrievalSettings = {
  storage: { vectorBackend: "qdrant" },
  embedding: { provider: "openai", model: "text-embedding-3-small", apiKey: "" },
  reranker: { enabled: false },
  queryExpansion: { enabled: false, strategy: "hyde" },
}
