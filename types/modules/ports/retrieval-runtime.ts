// The `retrieval-runtime` capability port (ADR-0115 §12, ADR-0250 §14): how
// the kernel reaches the retrieval module's shared adapters without importing
// a module. The send paths (the agent executor, chat rooms, plugin context
// providers) ask it for the vector search path a turn injects and embed queries
// through it. The `retrieval` module provides it.

import type { RagEmbeddingProvider } from "@cognia/provider-embedding/embedding-catalog"
import type { BedrockConnectionSettings } from "@cognia/provider-types"
import type { IVectorStore } from "@cognia/vector/store"

/**
 * The vector adapters a turn injects (`vectorDeps()`, and `twinDeps` in
 * `lib/claude/build-options.ts`). Structural mirror of
 * `lib/twin/runtime/apply-twin-context:ApplyTwinContextDeps`, declared with the
 * port so neither the send path nor this contract imports the twin or the
 * retrieval module.
 */
export interface TwinRuntimeDepsForBuild {
  store: IVectorStore
  embedding: {
    provider: RagEmbeddingProvider
    model: string
    apiKey: string
    baseURL?: string
    /**
     * Amazon Bedrock connection settings. Unlike the other providers, Bedrock
     * is not configured by `apiKey` + `baseURL` alone — the auth mode decides
     * whether credentials come from a key, explicit IAM, or the ambient AWS
     * chain, and the endpoint derives from the region. `buildRetrievalRuntime`
     * already forwards this; the type just never carried it.
     */
    bedrock?: BedrockConnectionSettings
  }
  vectorBackend?: "qdrant" | "pinecone" | "milvus" | "weaviate" | "chroma" | "native"
  vectorCollection?: string
  /**
   * Optional RAG reranker. When present, applyTwinContext over-fetches a wider
   * candidate pool and re-scores it with `scorer` before keeping top-K. Shape
   * mirrors `apply-twin-context:ApplyTwinContextDeps.reranker` structurally
   * (kept inline so build-options stays decoupled from the twin module).
   */
  reranker?: {
    model?: string
    overFetch?: number
    timeoutMs?: number
    scorer?: (
      query: string,
      candidate: { id: string; content: string; score: number; sourceTitle?: string }
    ) => number | Promise<number>
    /** Whole-pool scorer (LLM reranker). See `lib/retrieval/rerank.ts`. */
    batchScorer?: (
      query: string,
      candidates: readonly { id: string; content: string; score: number; sourceTitle?: string }[]
    ) => number[] | Promise<number[]>
  }
  /**
   * Optional LLM query-expansion (HyDE / step-back). Structural mirror of
   * `apply-twin-context:ApplyTwinContextDeps.expansion`; the ai-sdk model handle
   * is typed as `unknown` here so build-options stays decoupled from the twin
   * module (the `applyTwinContext` cast bridges it).
   */
  expansion?: {
    model: unknown
    /** The picked provider; the ledgered expansion call is billed to it. */
    providerId: string
    strategy: "hyde" | "stepback"
  }
}

export interface RetrievalQueryEmbeddingInput {
  /** The profile the embedding cache and PII gate key on, e.g. `project:<id>`. */
  profileId: string
  purpose: "query"
  embedding: TwinRuntimeDepsForBuild["embedding"]
  vectorBackend: NonNullable<TwinRuntimeDepsForBuild["vectorBackend"]>
}

export interface RetrievalRuntimePort {
  /**
   * The vector adapters a turn injects, or `undefined` while no embedding
   * model and vector backend are configured. Never throws.
   */
  vectorDeps(): Promise<TwinRuntimeDepsForBuild | undefined>
  /** Embed a query through the PII gate and the embedding cache. */
  embedQuery(text: string, input: RetrievalQueryEmbeddingInput): Promise<{ embedding: number[] }>
  /** Clear the reranker and query expansion models that `lost` names. */
  clearModels(lost: (choice: { providerId?: string; model?: string }) => boolean): Promise<void>
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    "retrieval-runtime": RetrievalRuntimePort
  }
}
