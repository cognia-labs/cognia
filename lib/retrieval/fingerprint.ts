/**
 * What a corpus is indexed with (ADR-0115 §12.4). Every domain stamps its
 * index generations with it, and the retrieval settings compare it on save:
 * a change rebuilds every corpus from its stored originals.
 *
 * Keyword rows do not depend on the embedding, so a profile without a ready
 * embedding model is just `keyword`. A vector profile names the backend the
 * vectors live in and the model that produced them; the vector length joins
 * it once a generation has been written.
 */

import type { RagEmbeddingProvider } from "@cognia/provider-embedding/embedding-catalog"
import type { RetrievalSettings, VectorBackend } from "@/types/retrieval/settings"
import { isRetrievalEmbeddingReady } from "./embedding-readiness"

export const KEYWORD_PROFILE_FINGERPRINT = "keyword"

/** The profile the current settings index with, before any vector was written. */
export function retrievalProfileFingerprint(settings: RetrievalSettings): string {
  if (!isRetrievalEmbeddingReady(settings.embedding)) return KEYWORD_PROFILE_FINGERPRINT
  return vectorProfileFingerprint({
    vectorBackend: settings.storage.vectorBackend,
    provider: settings.embedding.provider,
    model: settings.embedding.model,
  })
}

/** `${backend}:${provider}::${model}`, plus `::${dimensions}` once vectors exist. */
export function vectorProfileFingerprint(input: {
  vectorBackend: VectorBackend
  provider: RagEmbeddingProvider
  model: string
  dimensions?: number
}): string {
  const base = `${input.vectorBackend}:${input.provider}::${input.model}`
  return input.dimensions === undefined ? base : `${base}::${input.dimensions}`
}

/**
 * The fingerprint a generation records: `keyword` when it holds no vectors,
 * the vector profile with its length otherwise.
 */
export function generationProfileFingerprint(input: {
  vectorBackend: VectorBackend
  embedding?: { provider: RagEmbeddingProvider; model: string }
  dimensions?: number
}): string {
  if (!input.embedding || input.dimensions === undefined) return KEYWORD_PROFILE_FINGERPRINT
  return vectorProfileFingerprint({
    vectorBackend: input.vectorBackend,
    provider: input.embedding.provider,
    model: input.embedding.model,
    dimensions: input.dimensions,
  })
}
