/**
 * What built a twin's vector index — pure functions only.
 *
 * Every twin embeds with the retrieval embedding (`lib/retrieval/`), and
 * ingest records which model built a twin's vectors in `Twin.embeddingIndex`,
 * because two models with the same output dimension (cohere / mistral /
 * voyage / bedrock are all 1024) would otherwise return wrong neighbours.
 * A change of the retrieval embedding rebuilds every twin
 * (`lib/retrieval/reindex.ts`); until a twin is rebuilt its stale index is
 * not searched.
 *
 * Index fingerprint format: `${provider}::${model}::${dimensions}` (dimensions
 * `unknown` when not observed). Match checks compare provider + model only;
 * dimensions stay the job of the existing dimension guard.
 */

import {
  expectedEmbeddingDimension,
  type RagEmbeddingProvider,
} from "@cognia/provider-embedding/embedding-catalog"
import type { TwinEmbeddingIndexRecord } from "@cognia/plugin-contract/types/twin/index"

/** Machine-readable degradation / failure code for a stale twin index. */
export const TWIN_EMBEDDING_REBUILD_REQUIRED = "rebuild-required"

export interface TwinEmbeddingModelRef {
  provider: RagEmbeddingProvider
  model: string
}

/** `${provider}::${model}::${dimensions}` — the recorded index fingerprint. */
export function twinEmbeddingFingerprint(input: {
  provider: RagEmbeddingProvider
  model: string
  dimensions?: number
}): string {
  return `${input.provider}::${input.model}::${input.dimensions ?? "unknown"}`
}

/** Provider + model equality — the part of the fingerprint retrieval enforces. */
export function sameEmbeddingModel(a: TwinEmbeddingModelRef, b: TwinEmbeddingModelRef): boolean {
  return a.provider === b.provider && a.model === b.model
}

/**
 * True when the twin has a recorded index AND it was built with a different
 * provider/model than the effective config. A twin without a record (legacy
 * index, or nothing ingested yet) never reports rebuild-required.
 */
export function twinIndexRebuildRequired(
  effective: TwinEmbeddingModelRef,
  index: TwinEmbeddingIndexRecord | undefined
): boolean {
  return Boolean(index) && !sameEmbeddingModel(effective, index!)
}

/** `rebuild-required: …` reason string surfaced by retrieval and ingest. */
export function describeTwinIndexMismatch(
  effective: TwinEmbeddingModelRef,
  index: TwinEmbeddingIndexRecord
): string {
  return (
    `${TWIN_EMBEDDING_REBUILD_REQUIRED}: the twin index was built with ${index.fingerprint} ` +
    `but the twin now embeds with ${effective.provider}::${effective.model}; rebuild the twin index`
  )
}

/** Catalog-expected dimension for the effective model (UI hint only). */
export function expectedTwinEmbeddingDimensions(ref: TwinEmbeddingModelRef): number | undefined {
  return expectedEmbeddingDimension(ref.provider, ref.model)
}

/** Build the index record ingest persists on the twin row. */
export function buildTwinEmbeddingIndexRecord(input: {
  provider: RagEmbeddingProvider
  model: string
  dimensions?: number
  builtAt: number
}): TwinEmbeddingIndexRecord {
  return {
    provider: input.provider,
    model: input.model,
    ...(input.dimensions !== undefined ? { dimensions: input.dimensions } : {}),
    fingerprint: twinEmbeddingFingerprint(input),
    builtAt: input.builtAt,
  }
}
