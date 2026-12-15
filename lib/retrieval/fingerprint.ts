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
import type { BedrockConnectionSettings } from "@cognia/provider-types"
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"
import type { RetrievalSettings, VectorBackend } from "@/types/retrieval/settings"
import { isRetrievalEmbeddingReady } from "./embedding-readiness"

export const KEYWORD_PROFILE_FINGERPRINT = "keyword"

interface EmbeddingSpace {
  provider: RagEmbeddingProvider
  model: string
  baseURL?: string
  bedrock?: BedrockConnectionSettings
}

/** Never persist URLs or account details verbatim in index metadata. */
export function documentEmbeddingSpace(input: EmbeddingSpace) {
  const { provider, model, bedrock } = input
  const base = `${provider}::${model}`
  const endpoint = input.baseURL || bedrock?.baseURL
  const task = provider === "cohere" ? "search_document" : undefined
  if (!endpoint && !bedrock && !task) return base
  const identity = JSON.stringify([
    endpoint,
    bedrock?.region,
    bedrock?.profile,
    bedrock?.roleArn,
    task,
  ])
  return `${base}@${bytesToHex(sha256(new TextEncoder().encode(identity)))}`
}

/** The profile the current settings index with, before any vector was written. */
export function retrievalProfileFingerprint(settings: RetrievalSettings): string {
  if (!isRetrievalEmbeddingReady(settings.embedding)) return KEYWORD_PROFILE_FINGERPRINT
  return vectorProfileFingerprint({
    vectorBackend: settings.storage.vectorBackend,
    ...settings.embedding,
  })
}

/** `${backend}:${provider}::${model}`, plus `::${dimensions}` once vectors exist. */
export function vectorProfileFingerprint(
  input: EmbeddingSpace & {
    vectorBackend: VectorBackend
    dimensions?: number
  }
): string {
  const base = `${input.vectorBackend}:${documentEmbeddingSpace(input)}`
  return input.dimensions === undefined ? base : `${base}::${input.dimensions}`
}

/**
 * The fingerprint a generation records: `keyword` when it holds no vectors,
 * the vector profile with its length otherwise.
 */
export function generationProfileFingerprint(input: {
  vectorBackend: VectorBackend
  embedding?: EmbeddingSpace
  dimensions?: number
}): string {
  if (!input.embedding || input.dimensions === undefined) return KEYWORD_PROFILE_FINGERPRINT
  return vectorProfileFingerprint({
    vectorBackend: input.vectorBackend,
    ...input.embedding,
    dimensions: input.dimensions,
  })
}
