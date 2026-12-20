/**
 * IO half of the twin index record: loads the twin row and answers "does this
 * twin's index still match the retrieval embedding?".
 *
 * Every twin embeds with the retrieval embedding (`lib/retrieval/`). The pure
 * rules live in `./twin-embedding`; this module is the single place that reads
 * them against Dexie, so ingest (`lib/twin/job-worker.ts`), retrieval
 * (`applyTwinContext`) and the agent editor all see the same answer.
 *
 * Legacy behaviour: a twin indexed before `Twin.embeddingIndex` existed has no
 * record. It never reports `rebuildRequired`; retrieval keeps relying on the
 * dimension guard alone, and ingest records the fingerprint only once every
 * chunk of the twin was written under one model (a full re-ingest or a
 * rebuild). `legacyIndex` tells the UI to recommend a rebuild.
 */

import { getTwin, setTwinEmbeddingIndex } from "@/lib/db/twins"
import { getDb } from "@/lib/db/schema"
import type { Twin, TwinEmbeddingIndexRecord } from "@cognia/plugin-contract/types/twin/index"
import type { RagEmbeddingProvider } from "@cognia/provider-embedding/embedding-catalog"
import {
  buildTwinEmbeddingIndexRecord,
  describeTwinIndexMismatch,
  expectedTwinEmbeddingDimensions,
  sameEmbeddingModel,
  twinIndexRebuildRequired,
  type TwinEmbeddingModelRef,
} from "./twin-embedding"

export interface TwinEmbeddingPlan {
  twinId: string
  /** The retrieval embedding the twin embeds with; absent when none is configured. */
  embedding?: TwinEmbeddingModelRef
  /** Undefined when the twin row does not exist. */
  twin?: Twin
  index?: TwinEmbeddingIndexRecord
  /** A recorded index names another model than `embedding`. */
  rebuildRequired: boolean
}

export interface TwinEmbeddingIoDeps {
  getTwin: (twinId: string) => Promise<Twin | undefined>
}

const defaultIoDeps: TwinEmbeddingIoDeps = { getTwin }

/**
 * The twin's recorded index state against `embedding`, the retrieval
 * embedding a turn or a job embeds with (`undefined` when no embedding is
 * configured: keyword-only ingest never conflicts with a recorded index).
 */
export async function loadTwinEmbeddingPlan(
  twinId: string,
  embedding: TwinEmbeddingModelRef | undefined,
  deps: TwinEmbeddingIoDeps = defaultIoDeps
): Promise<TwinEmbeddingPlan> {
  const twin = await deps.getTwin(twinId)
  const index = twin?.embeddingIndex
  return {
    twinId,
    ...(embedding ? { embedding } : {}),
    ...(twin ? { twin } : {}),
    ...(index ? { index } : {}),
    rebuildRequired: embedding ? twinIndexRebuildRequired(embedding, index) : false,
  }
}

/** Thrown by ingest when writing would mix two embedding models in one index. */
export class TwinEmbeddingRebuildRequiredError extends Error {
  readonly code = "rebuild-required"
  constructor(message: string) {
    super(message)
    this.name = "TwinEmbeddingRebuildRequiredError"
  }
}

/**
 * Chunks of the twin that belong to sources OUTSIDE `sourceIds`. Index-only
 * counts (no chunk bodies are loaded).
 */
export async function countTwinChunksOutsideSources(
  twinId: string,
  sourceIds: Iterable<string>
): Promise<number> {
  const db = getDb()
  const total = await db.twinChunks.where("twinId").equals(twinId).count()
  if (total === 0) return 0
  let inside = 0
  for (const sourceId of new Set(sourceIds)) {
    inside += await db.twinChunks
      .where("sourceId")
      .equals(sourceId)
      .filter((chunk) => chunk.twinId === twinId)
      .count()
  }
  return Math.max(0, total - inside)
}

/**
 * Ingest pre-flight. Refuses (throws) when the recorded index was built with
 * another model AND chunks from that model would survive this job (sources
 * outside it). A job that replaces every chunk of the twin may proceed: it
 * rebuilds the index. Keyword-only ingest never refuses.
 */
export async function assertTwinIngestCompatible(
  plan: TwinEmbeddingPlan,
  jobSourceIds: string[]
): Promise<void> {
  if (!plan.embedding || !plan.rebuildRequired || !plan.index) return
  const outside = await countTwinChunksOutsideSources(plan.twinId, jobSourceIds)
  if (outside > 0) {
    throw new TwinEmbeddingRebuildRequiredError(
      describeTwinIndexMismatch(plan.embedding, plan.index)
    )
  }
}

/**
 * After a successful ingest, record what built the index — but only when the
 * record would be TRUE for every chunk of the twin: either the existing record
 * already names this model, or no chunk from outside the written sources
 * remains. Returns the record written, or `undefined` when nothing was stamped.
 */
export async function recordTwinEmbeddingIndexAfterIngest(input: {
  twinId: string
  embedding: { provider: RagEmbeddingProvider; model: string }
  dimensions: number | undefined
  writtenSourceIds: string[]
  now?: number
}): Promise<TwinEmbeddingIndexRecord | undefined> {
  if (input.dimensions === undefined || input.writtenSourceIds.length === 0) return undefined
  const twin = await getTwin(input.twinId)
  if (!twin) return undefined
  const current = twin.embeddingIndex
  const sameAsRecord = current ? sameEmbeddingModel(input.embedding, current) : false
  if (!sameAsRecord) {
    const outside = await countTwinChunksOutsideSources(input.twinId, input.writtenSourceIds)
    if (outside > 0) return undefined
  }
  const record = buildTwinEmbeddingIndexRecord({
    provider: input.embedding.provider,
    model: input.embedding.model,
    dimensions: input.dimensions,
    builtAt: input.now ?? Date.now(),
  })
  await setTwinEmbeddingIndex(input.twinId, record)
  return record
}

// ─── Read API for the agent editor ──────────────────────────────────────────

export interface TwinEmbeddingStatus {
  twinId: string
  /** False when no twin row exists for `twinId`. */
  exists: boolean
  /** The retrieval embedding, as configured on the retrieval page. */
  effective: { provider: RagEmbeddingProvider; model: string; expectedDimensions?: number }
  /** False when the retrieval embedding is not ready: the twin is searched by keyword only. */
  vectorReady: boolean
  /** What built the current index, when recorded. */
  index?: TwinEmbeddingIndexRecord
  chunkCount: number
  /** Chunks exist but nothing recorded which model built them. */
  legacyIndex: boolean
  /** Recorded index model differs from the retrieval embedding: its vectors are not searched. */
  rebuildRequired: boolean
}

/** Pure status assembly. */
export function computeTwinEmbeddingStatus(input: {
  twinId: string
  twin: Twin | undefined
  embedding: TwinEmbeddingModelRef
  vectorReady: boolean
  chunkCount: number
}): TwinEmbeddingStatus {
  const index = input.twin?.embeddingIndex
  const expectedDimensions = expectedTwinEmbeddingDimensions(input.embedding)
  return {
    twinId: input.twinId,
    exists: Boolean(input.twin),
    effective: {
      provider: input.embedding.provider,
      model: input.embedding.model,
      ...(expectedDimensions !== undefined ? { expectedDimensions } : {}),
    },
    vectorReady: input.vectorReady,
    ...(index ? { index } : {}),
    chunkCount: input.chunkCount,
    legacyIndex: !index && input.chunkCount > 0,
    rebuildRequired: input.vectorReady && twinIndexRebuildRequired(input.embedding, index),
  }
}

export interface TwinEmbeddingStatusDeps extends TwinEmbeddingIoDeps {
  getRetrievalEmbedding: () => Promise<{ embedding: TwinEmbeddingModelRef; vectorReady: boolean }>
  countChunks: (twinId: string) => Promise<number>
}

const defaultStatusDeps: TwinEmbeddingStatusDeps = {
  ...defaultIoDeps,
  // Lazy: the settings row pulls in the keyring, and this file is also
  // imported by the retrieval path, which never needs it.
  getRetrievalEmbedding: async () => {
    const [{ getRetrievalSettings }, { isRetrievalEmbeddingReady }] = await Promise.all([
      import("@/lib/retrieval/settings-store"),
      import("@/lib/retrieval/embedding-readiness"),
    ])
    const { embedding } = await getRetrievalSettings()
    return { embedding, vectorReady: isRetrievalEmbeddingReady(embedding) }
  },
  countChunks: (twinId) => getDb().twinChunks.where("twinId").equals(twinId).count(),
}

/**
 * The bound twin's index status against the retrieval embedding.
 * Intended for surfaces outside the twin workbench (e.g. the agent editor).
 */
export async function getTwinEmbeddingStatus(
  twinId: string,
  deps: TwinEmbeddingStatusDeps = defaultStatusDeps
): Promise<TwinEmbeddingStatus> {
  const [twin, retrieval, chunkCount] = await Promise.all([
    deps.getTwin(twinId),
    deps.getRetrievalEmbedding(),
    deps.countChunks(twinId),
  ])
  return computeTwinEmbeddingStatus({
    twinId,
    twin,
    embedding: retrieval.embedding,
    vectorReady: retrieval.vectorReady,
    chunkCount,
  })
}
