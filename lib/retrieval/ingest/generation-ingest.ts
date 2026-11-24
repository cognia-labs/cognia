/**
 * One index generation of one corpus (ADR-0115 §1, §12.4): stage it, write
 * its vectors when it has any, validate, and activate it in the same durable
 * transaction as the domain's own rows; then retire the previous
 * generation's vectors.
 *
 * Keyword-first: a generation built without an embedding holds no vectors
 * and needs no store. Its rows still carry a `vectorDocId` (the key every
 * retrieval leg uses); retiring an id that never had a vector is a no-op.
 */

import {
  activateRetrievalGeneration,
  assertRetrievalOperationAllowed,
  failRetrievalGeneration,
  markRetrievalGenerationValidating,
  stageRetrievalGeneration,
} from "@/lib/db/retrieval-control"
import type { RetrievalDomain } from "@cognia/rag"
import type { IVectorStore, VectorDocument } from "@cognia/vector/store"

export interface GenerationStage<T> {
  value: T
  documents: VectorDocument[]
  count: number
}

export interface RunGenerationSwapInput<T> {
  idPrefix: string
  corpusId: string
  domain: RetrievalDomain
  profileFingerprint: string
  collection: string | ((generationId: string) => string)
  /**
   * Where the vectors go. Absent for a keyword-only generation (no embedding
   * configured), which must then build no documents.
   */
  store?: IVectorStore
  contentHash: string
  expectedCount: number
  expectedDimension?: number
  /** The previous generation's vectors; entries with an empty id had none. */
  oldVectors: Array<{ collection: string; id: string }>
  /** Prepare a generation-specific collection after the immutable id exists. */
  prepare?: (collection: string, generationId: string) => Promise<void>
  now?: number
  build: (generationId: string) => GenerationStage<T>
  /** Must mutate domain rows and call `activate` in the same durable transaction. */
  commit: (value: T, activate: () => Promise<void>) => Promise<void>
}

export interface RunGenerationSwapResult<T> {
  value: T
  generationId: string
  vectorDocIds: string[]
  cleanupPending: boolean
}

export async function runGenerationSwap<T>(
  input: RunGenerationSwapInput<T>
): Promise<RunGenerationSwapResult<T>> {
  await assertRetrievalOperationAllowed("ingest")
  const now = input.now ?? Date.now()
  const generationId = `${input.idPrefix}_${now.toString(36)}_${crypto.randomUUID()}`
  await stageRetrievalGeneration({
    id: generationId,
    corpusId: input.corpusId,
    domain: input.domain,
    profileFingerprint: input.profileFingerprint,
    createdAt: now,
  })
  const collection =
    typeof input.collection === "function" ? input.collection(generationId) : input.collection
  let vectorDocIds: string[] = []
  let value!: T
  let activated = false
  try {
    await input.prepare?.(collection, generationId)
    const stage = input.build(generationId)
    value = stage.value
    vectorDocIds = stage.documents.map((document) => document.id)
    if (stage.documents.length > 0) {
      if (!input.store) throw new Error("Retrieval generation has vectors but no vector store")
      await input.store.addDocuments(collection, stage.documents)
    }
    const dimensions = new Set(
      stage.documents
        .map((document) => document.embedding?.length)
        .filter((dimension): dimension is number => dimension !== undefined)
    )
    const actualDimension = dimensions.size === 1 ? [...dimensions][0] : undefined
    const valid =
      stage.count === input.expectedCount &&
      dimensions.size <= 1 &&
      (input.expectedDimension === undefined || actualDimension === input.expectedDimension)
    await markRetrievalGenerationValidating(generationId, {
      count: stage.count,
      contentHash: input.contentHash,
      dimensions: actualDimension,
      valid,
      ...(valid ? {} : { failureCode: "generation_validation_failed" }),
    })
    if (!valid) throw new Error("Retrieval generation validation failed")

    await input.commit(stage.value, async () => {
      await activateRetrievalGeneration(generationId, now)
    })
    activated = true
  } catch (error) {
    if (!activated) {
      await failRetrievalGeneration(generationId, "generation_write_failed", Date.now()).catch(
        () => undefined
      )
      if (vectorDocIds.length > 0 && typeof input.store?.deleteDocuments === "function") {
        await input.store.deleteDocuments(collection, vectorDocIds).catch(() => undefined)
      }
    }
    throw error
  }

  let cleanupPending = false
  const oldVectors = input.oldVectors.filter((vector) => vector.id)
  // Without a reachable store the old vectors stay behind; report it so a
  // reconcile pass can drop them once the backend is configured again.
  if (oldVectors.length > 0 && !input.store) cleanupPending = true
  if (oldVectors.length > 0 && typeof input.store?.deleteDocuments === "function") {
    const idsByCollection = new Map<string, string[]>()
    for (const vector of oldVectors) {
      const ids = idsByCollection.get(vector.collection) ?? []
      ids.push(vector.id)
      idsByCollection.set(vector.collection, ids)
    }
    for (const [collection, ids] of idsByCollection) {
      try {
        await input.store.deleteDocuments(collection, ids)
      } catch {
        cleanupPending = true
      }
    }
  }

  return { value, generationId, vectorDocIds, cleanupPending }
}
