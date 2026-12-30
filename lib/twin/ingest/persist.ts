/**
 * Persist stage of the twin ingest pipeline.
 *
 * Writes chunks to Dexie (full text + provenance: the keyword index) and,
 * when an embedding is configured, to the vector store (vector + lightweight
 * payload), atomically enough that a crash mid-flight leaves the two stores
 * reconcilable via `vectorDocId`. A keyword-only generation (no embeddings)
 * writes no vectors; its rows still get a `vectorDocId`, the id every
 * retrieval leg keys chunks by.
 *
 * The `vectorBackend` + `vectorCollection` ids are stamped on every
 * `twinChunks` row so a future migration / re-host can iterate the table
 * and replay vectors without re-embedding.
 */

import { documentContentHash } from "@cognia/document/document-structure"
import type { TwinDocumentSnapshot, TwinSource } from "@cognia/plugin-contract/types/twin/index"
import { bulkCreateTwinChunks, listTwinChunksBySource } from "@/lib/db/twin-chunks"
import { captureDatabaseScope, getDb } from "@/lib/db/schema"
import { updateTwinSource } from "@/lib/db/twin-sources"
import { runGenerationSwap } from "@/lib/retrieval/ingest/generation-ingest"
import type { IVectorStore } from "@cognia/vector/store"
import { ensureCollectionDimensionCompatible } from "@cognia/vector/dimension-guard"
import type {
  ChunkingStrategyId,
  TwinChunk,
  TwinChunkMetadata,
  VectorBackend,
} from "@cognia/plugin-contract/types/twin/index"

const COLLECTION_PREFIX = "cognia_twin_"

export function vectorCollectionName(twinId: string): string {
  return `${COLLECTION_PREFIX}${twinId}`
}

/**
 * Drop the twin's vector collection from the configured store. Needs no
 * embedding credentials, and is a no-op while no vector store is configured.
 */
export async function dropTwinVectorCollection(twinId: string): Promise<void> {
  const scope = captureDatabaseScope()
  const { buildRetrievalIngestDeps, ingestStoreOf } = await import("@/lib/retrieval/ingest/deps")
  scope.assertActive()
  const store = ingestStoreOf(await buildRetrievalIngestDeps())
  scope.assertActive()
  await store?.deleteCollection(vectorCollectionName(twinId))
}

export interface PersistInput {
  twinId: string
  sourceId: string
  vectorBackend: VectorBackend
  /** Default `cognia_twin_{twinId}` — overridable for sharded deployments. */
  vectorCollection?: string
  /** Absent for keyword-only ingest; needed to write vectors or retire old ones. */
  store?: IVectorStore
  /**
   * Per-chunk rows and, when the chunks were embedded, one vector each.
   * `embeddings` is empty for keyword-only ingest.
   */
  chunks: Array<{
    content: string
    contentRedacted: string
    charStart: number
    charEnd: number
    strategy: ChunkingStrategyId
    tokenCount: number
    metadata: TwinChunkMetadata
  }>
  embeddings: number[][]
  profileFingerprint?: string
  /** Source revision hash used to validate and reconcile the generation. */
  contentHash?: string
  /** Canonical snapshot from parse; published only with a successful activation. */
  documentSnapshot?: Omit<TwinDocumentSnapshot, "generationId" | "createdAt" | "contentHash">
  /** The source version observed before parsing/remote work began. */
  sourceRevision?: { fingerprint: string; source: string }
  /** Parsed source metadata and redaction map move with the same active pointer. */
  sourceMetadata?: Pick<TwinSource, "kind" | "title" | "bytes" | "redacted" | "redactionMapEnc">
}

export interface PersistResult {
  rows: TwinChunk[]
  vectorDocIds: string[]
  generationId?: string
  cleanupPending?: boolean
}

function newVectorDocId(
  twinId: string,
  sourceId: string,
  generationId: string,
  idx: number
): string {
  return `${twinId}__${sourceId}__${generationId}__${idx.toString(36)}`
}

/**
 * Double-write strategy:
 *   1. Build TwinChunk rows in memory + assign vectorDocId.
 *   2. Upsert to remote vector store first (failure → throw, nothing in Dexie).
 *   3. bulkAdd to Dexie (failure → out of sync; persist.test asserts callers
 *      compensate by re-issuing the upsert idempotently next run).
 *
 * Step 2 before step 1 keeps Dexie eventually consistent even if a remote
 * upsert silently dedupes — the row is the canonical record locally.
 */
export async function persistChunks(input: PersistInput): Promise<PersistResult> {
  const withVectors = input.embeddings.length > 0
  if (withVectors && input.chunks.length !== input.embeddings.length) {
    throw new Error(
      `persistChunks: chunks (${input.chunks.length}) and embeddings (${input.embeddings.length}) length mismatch`
    )
  }

  const snapshot = input.documentSnapshot
  if (
    snapshot?.structure &&
    (snapshot.structure.version !== 1 ||
      snapshot.structure.textLength !== snapshot.originalText.length ||
      snapshot.structure.contentHash !== documentContentHash(snapshot.originalText))
  ) {
    throw new Error("Twin source structure no longer matches original text; parse again")
  }
  const canonicalHash = snapshot ? documentContentHash(snapshot.originalText) : undefined
  const generationHash = snapshot
    ? documentContentHash(
        JSON.stringify([
          input.contentHash ?? null,
          canonicalHash,
          snapshot.title,
          snapshot.format,
          snapshot.structure ?? null,
        ])
      )
    : (input.contentHash ?? `legacy-source:${input.sourceId}`)
  let builtGenerationId: string | undefined
  const collection = input.vectorCollection ?? vectorCollectionName(input.twinId)
  const now = Date.now()

  // 0. Dimension guard. If this collection already exists with a different
  //    dimension (e.g. the embedding model was changed after the first
  //    ingest), block before writing mismatched vectors instead of silently
  //    corrupting the index.
  if (withVectors && !input.store) {
    throw new Error("persistChunks: embeddings were given without a vector store")
  }
  if (withVectors && input.store && input.chunks.length > 0) {
    await ensureCollectionDimensionCompatible(input.store, collection, input.embeddings[0]?.length)

    // 0a. Ensure the collection exists. Most vector backends raise on
    //     addDocuments-before-create; calling this once per persist call is
    //     cheap (clients short-circuit when the collection is already there).
    //     Failures here are non-fatal — if the upsert below works anyway, the
    //     backend already had the collection or auto-created it.
    try {
      await input.store.createCollection(collection, {
        dimension: input.embeddings[0]?.length,
      })
    } catch {
      // ignore — most clients throw "already exists" which we treat as success
    }
  }

  // Keep the active generation intact until the replacement has passed
  // vector write, shape validation, and the atomic local pointer switch.
  const existing = await listTwinChunksBySource(input.sourceId)
  const oldVectors = existing.map((row) => ({
    collection: row.vectorCollection,
    id: row.vectorDocId,
  }))
  const dimension = input.embeddings[0]?.length
  const result = await runGenerationSwap({
    idPrefix: "twgen",
    corpusId: `twin:${input.twinId}:source:${input.sourceId}`,
    domain: "twin",
    profileFingerprint:
      input.profileFingerprint ?? `legacy:${input.vectorBackend}:${dimension ?? "none"}`,
    collection,
    store: input.store,
    contentHash: generationHash,
    expectedCount: input.chunks.length,
    expectedDimension: dimension,
    oldVectors,
    now,
    build: (generationId) => {
      builtGenerationId = generationId
      const rows: TwinChunk[] = input.chunks.map((chunk, index) => ({
        id: `twc_${now.toString(36)}_${index}_${Math.random().toString(36).slice(2, 6)}`,
        twinId: input.twinId,
        sourceId: input.sourceId,
        content: chunk.content,
        contentRedacted: chunk.contentRedacted,
        charStart: chunk.charStart,
        charEnd: chunk.charEnd,
        vectorBackend: input.vectorBackend,
        vectorCollection: collection,
        vectorDocId: newVectorDocId(input.twinId, input.sourceId, generationId, index),
        generationId,
        strategy: chunk.strategy,
        tokenCount: chunk.tokenCount,
        metadata: chunk.metadata,
        createdAt: now,
      }))
      return {
        value: rows,
        count: rows.length,
        documents: withVectors
          ? rows.map((row, index) => ({
              id: row.vectorDocId,
              content: row.contentRedacted,
              metadata: {
                twinId: row.twinId,
                chunkId: row.id,
                sourceId: row.sourceId,
                generationId: row.generationId,
                contentPreview: row.contentRedacted.slice(0, 200),
              },
              embedding: input.embeddings[index],
            }))
          : [],
      }
    },
    commit: async (rows, activate) => {
      const db = getDb()
      await db.transaction(
        "rw",
        [db.twinChunks, db.twinSources, db.retrievalGenerations, db.retrievalActivePointers],
        async () => {
          const current = await db.twinSources.get(input.sourceId)
          if (
            !current ||
            current.twinId !== input.twinId ||
            current.status === "deleted" ||
            (input.sourceRevision &&
              (current.fingerprint !== input.sourceRevision.fingerprint ||
                current.source !== input.sourceRevision.source))
          ) {
            throw new Error("Twin source changed or was deleted while indexing")
          }
          await db.twinChunks.where("sourceId").equals(input.sourceId).delete()
          await bulkCreateTwinChunks(rows)
          await updateTwinSource(input.sourceId, {
            ...input.sourceMetadata,
            chunkCount: rows.length,
            status: "parsed",
            parsedAt: now,
            errorMessage: undefined,
            ...(snapshot && builtGenerationId
              ? {
                  documentSnapshot: {
                    ...snapshot,
                    generationId: builtGenerationId,
                    contentHash: canonicalHash!,
                    createdAt: now,
                  },
                }
              : { documentSnapshot: undefined }),
          })
          await activate()
        }
      )
    },
  })

  return {
    rows: result.value,
    vectorDocIds: result.vectorDocIds,
    generationId: result.generationId,
    cleanupPending: result.cleanupPending,
  }
}
