/**
 * Embedding stage of the shared ingest pipeline (ADR-0115 §12.4), used by
 * every retrieval domain once an embedding model is configured.
 *
 * Wraps `lib/ai/embedding/embedding.ts:generateEmbeddings` so callers don't
 * have to manage batching / API-key plumbing. Input is the redacted chunk
 * text (PII-free); output is one vector per chunk in input order.
 *
 * The pipeline always feeds *redacted* text to embedders so cloud APIs
 * never see originals. The persist step rebinds the resulting vector to
 * the un-redacted chunk row in Dexie.
 */

import type { RagEmbeddingProvider } from "@cognia/provider-embedding/embedding-catalog"
import { createEmbeddingCache } from "@cognia/rag/embedding-cache"
import type { BedrockConnectionSettings } from "@cognia/provider-types"
import { providerNameFromId } from "@cognia/agent-trace"
import { hasNoLeakingPii } from "@cognia/redact"
import { instrumentSpan } from "@/lib/agent-trace/instrument"
import { documentEmbeddingSpace } from "../fingerprint"

export interface EmbeddingConfig {
  provider: RagEmbeddingProvider
  model: string
  dimensions?: number
  apiKey: string
  baseURL?: string
  bedrock?: BedrockConnectionSettings
  /** Maximum chunks per upstream batch. Defaults to 64 (OpenAI cap is 2048
   *  but smaller batches give friendlier rate-limit behaviour). */
  batchSize?: number
}

export interface EmbeddingResult {
  embeddings: number[][]
  /** Approximate cumulative input tokens; bookkept on the caller's job. */
  tokensUsed?: number
}

const DEFAULT_BATCH_SIZE = 64

/**
 * Module-local LRU embedding cache. Reuses the shared RAG toolkit's
 * `EmbeddingCache` but keeps its OWN instance rather than the global singleton:
 * the cache keys by content hash only, so sharing one cache across embedding
 * models (which produce different vectors — and dimensions — for the same text)
 * could hand back a wrong-dimension vector. We scope every key by
 * the same deployment and task as the index generation.
 */
const embeddingCache = createEmbeddingCache({ maxEntries: 5000 })

export async function embedRedactedChunks(
  redactedTexts: string[],
  config: EmbeddingConfig,
  signal?: AbortSignal
): Promise<EmbeddingResult> {
  signal?.throwIfAborted()
  if (redactedTexts.length === 0) return { embeddings: [], tokensUsed: 0 }

  const batchSize = Math.max(1, config.batchSize ?? DEFAULT_BATCH_SIZE)
  const space = JSON.stringify([documentEmbeddingSpace(config), config.dimensions])
  const cacheKey = (text: string) => space + text

  // 1. Resolve cache hits and collect the DISTINCT cache-miss texts to embed.
  //    Identical texts within this call are embedded once (intra-call dedup),
  //    and texts cached from an earlier run (e.g. re-import of the same source)
  //    are skipped entirely — no upstream call, no token spend.
  const resolved = new Map<string, number[]>() // text -> vector
  const toEmbed: string[] = [] // distinct miss texts, first-seen order
  const pending = new Set<string>()
  for (const text of redactedTexts) {
    if (resolved.has(text) || pending.has(text)) continue
    const cached = embeddingCache.get(cacheKey(text))
    if (cached) {
      resolved.set(text, cached)
    } else {
      pending.add(text)
      toEmbed.push(text)
    }
  }

  // 2. Embed the cache-miss texts in batches; populate cache + resolved map.
  const inInputOrder = () => redactedTexts.map((text) => resolved.get(text) as number[])
  if (!toEmbed.length) return { embeddings: inInputOrder(), tokensUsed: 0 }
  const { generateEmbeddings } = await import("@cognia/vector/embedding")
  let tokensUsed = 0
  for (let i = 0; i < toEmbed.length; i += batchSize) {
    signal?.throwIfAborted()
    const batch = toEmbed.slice(i, i + batchSize)
    const result = await generateEmbeddings(
      batch,
      {
        provider: config.provider,
        model: config.model,
        baseURL: config.baseURL,
        bedrock: config.bedrock,
        dimensions: config.dimensions,
        abortSignal: signal,
        purpose: "document",
      },
      config.apiKey
    )
    signal?.throwIfAborted()
    // Guard against a provider returning fewer vectors than inputs: without this
    // `result.embeddings[j]` is `undefined`, which would be cached and persisted
    // as a broken vector (and upserted to the remote store). Fail the source
    // instead — the per-source try/catch in the job runner isolates it.
    if (result.embeddings.length !== batch.length) {
      throw new Error(
        `embedRedactedChunks: provider returned ${result.embeddings.length} vectors ` +
          `for a batch of ${batch.length} — refusing to persist undefined embeddings.`
      )
    }
    for (let j = 0; j < batch.length; j++) {
      const vector = result.embeddings[j]
      resolved.set(batch[j], vector)
      embeddingCache.set(cacheKey(batch[j]), vector)
    }
    if (result.usage?.tokens) tokensUsed += result.usage.tokens
  }

  // 3. Reassemble exactly one vector per input, in original order.
  return { embeddings: inInputOrder(), tokensUsed }
}

/** A chunk handed to {@link embedGatedChunks} still leaks PII. */
export class EmbeddingPiiLeakError extends Error {
  readonly code = "embedding_pii_leak"
  constructor(readonly chunkIndex: number) {
    super(`Chunk ${chunkIndex} still contains PII after redaction; refusing to embed it`)
    this.name = "EmbeddingPiiLeakError"
  }
}

export interface EmbedGatedChunksOptions {
  /** The corpus the chunks belong to (span attribute and trace session). */
  profileId: string
  vectorBackend: string
  signal?: AbortSignal
  /** Nest the embedding span under the caller's trace. */
  traceId?: string
}

/**
 * {@link embedRedactedChunks} for callers whose text was redacted by an earlier
 * step: refuses the whole batch, fail-closed, when any chunk still leaks PII,
 * and records one `embeddings` span for the batch (shape only, never vectors).
 */
export async function embedGatedChunks(
  redactedTexts: string[],
  config: EmbeddingConfig,
  options: EmbedGatedChunksOptions
): Promise<EmbeddingResult> {
  const leaking = redactedTexts.findIndex((text) => !hasNoLeakingPii(text))
  if (leaking >= 0) throw new EmbeddingPiiLeakError(leaking)
  return instrumentSpan(
    {
      operationName: "embeddings",
      providerName: providerNameFromId(config.provider),
      sessionId: options.profileId,
      surface: "embedding",
      requestModel: config.model,
      ...(options.traceId ? { traceId: options.traceId } : {}),
      metadata: {
        purpose: "document",
        profileId: options.profileId,
        vectorBackend: options.vectorBackend,
        chunkCount: redactedTexts.length,
      },
    },
    () => embedRedactedChunks(redactedTexts, config, options.signal),
    (result) => ({
      metadata: {
        dimensions: result.embeddings[0]?.length,
        tokensUsed: result.tokensUsed ?? 0,
      },
    })
  )
}

/** Test hook — clears the module-local embedding cache between cases. */
export function __resetIngestEmbeddingCache(): void {
  embeddingCache.clear()
}
