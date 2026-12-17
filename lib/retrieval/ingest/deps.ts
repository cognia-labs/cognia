/**
 * What every domain's ingest takes (ADR-0115 §12.4): the vector backend the
 * rows are stamped with, the vector search path when an embedding is configured, and
 * the store old vectors are retired from. Always available — without an
 * embedding, ingest writes keyword rows only.
 */

import type { IVectorStore } from "@cognia/vector/store"
import type { VectorBackend } from "@/types/retrieval/settings"
import { buildRetrievalRuntime, type RetrievalRuntime } from "../runtime"
import type { EmbeddingConfig } from "./embed"

export interface RetrievalIngestDeps {
  vectorBackend: VectorBackend
  /** Present when an embedding is configured: chunks are embedded and written as vectors. */
  vector?: { store: IVectorStore; embedding: EmbeddingConfig }
  /**
   * The configured store, reachable without embedding keys, so a keyword-only
   * re-ingest still retires the previous generation's vectors.
   */
  cleanupStore?: IVectorStore
}

/** Ingest deps from a runtime already built, or from the current settings. */
export async function buildRetrievalIngestDeps(
  runtime?: RetrievalRuntime
): Promise<RetrievalIngestDeps> {
  const built = runtime ?? (await buildRetrievalRuntime())
  return ingestDepsOf(built)
}

export function ingestDepsOf(runtime: RetrievalRuntime): RetrievalIngestDeps {
  return {
    vectorBackend: runtime.settings.storage.vectorBackend,
    ...(runtime.vector
      ? {
          vector: {
            store: runtime.vector.store,
            embedding: runtime.vector.embedding,
          },
        }
      : {}),
    ...(runtime.cleanupStore ? { cleanupStore: runtime.cleanupStore } : {}),
  }
}

/** The store vector writes and deletions go to, if any is configured. */
export function ingestStoreOf(deps: RetrievalIngestDeps): IVectorStore | undefined {
  return deps.vector?.store ?? deps.cleanupStore
}
