/**
 * Retrieval settings (ADR-0115 §12.2): the one embedding model, vector backend,
 * reranker and query expansion every retrieval domain (workspace knowledge,
 * knowledge bases, the Digital Twin, memory) shares. Stored as one row of the
 * `settings` table under the id `retrieval-runtime`, with every key in the
 * keyring; see `lib/retrieval/settings-store.ts`.
 *
 * Embedding is optional. Without a ready embedding model every corpus is
 * indexed and searched by keyword only, and the vector search path reports that it is
 * not configured.
 */

import type { UtilityModelConfig } from "@cognia/agent-config-types"
import type { RagEmbeddingProvider } from "@cognia/provider-embedding/embedding-catalog"
import type { BedrockConnectionSettings } from "@cognia/provider-types"
import type { VectorBackend } from "@cognia/plugin-contract/types/twin/index"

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

/**
 * How much the turn's automatic retrieval may add to the prompt. Workspace
 * knowledge and the agent's knowledge bases share it: one ranking, one
 * budget (ADR-0115 §12, D7).
 */
export interface RetrievalBudgetSettings {
  /** The most excerpts a turn injects. */
  topK: number
  /** The most tokens the excerpts may take together. */
  tokenBudget: number
}

/** The range each budget field is clamped to on read and save. */
export const RETRIEVAL_BUDGET_BOUNDS = {
  topK: [1, 50],
  tokenBudget: [200, 32_000],
} as const satisfies Record<keyof RetrievalBudgetSettings, readonly [number, number]>

export interface RetrievalSettings {
  storage: RetrievalStorageConfig
  embedding: RetrievalEmbeddingSettings
  reranker: RetrievalRerankSettings
  queryExpansion: RetrievalQueryExpansionSettings
  budget: RetrievalBudgetSettings
}

export const DEFAULT_RETRIEVAL_SETTINGS: RetrievalSettings = {
  storage: { vectorBackend: "qdrant" },
  embedding: { provider: "openai", model: "text-embedding-3-small", apiKey: "" },
  reranker: { enabled: false },
  queryExpansion: { enabled: false, strategy: "hyde" },
  budget: { topK: 8, tokenBudget: 4_000 },
}

/** A budget with every field a whole number inside its bounds; the default fills a gap. */
export function normalizeRetrievalBudget(
  budget: Partial<RetrievalBudgetSettings> | undefined
): RetrievalBudgetSettings {
  const normalized = { ...DEFAULT_RETRIEVAL_SETTINGS.budget }
  for (const key of Object.keys(RETRIEVAL_BUDGET_BOUNDS) as Array<keyof RetrievalBudgetSettings>) {
    const value = budget?.[key]
    if (typeof value !== "number" || !Number.isFinite(value)) continue
    const [min, max] = RETRIEVAL_BUDGET_BOUNDS[key]
    normalized[key] = Math.min(max, Math.max(min, Math.floor(value)))
  }
  return normalized
}
