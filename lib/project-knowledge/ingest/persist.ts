/**
 * Persist stage of the project-knowledge ingest pipeline.
 *
 * Writes chunks to Dexie (`projectChunks`, full text + provenance) and, when an
 * embedding is configured, to the vector store (vector + lightweight payload),
 * reconcilable via the deterministic `vectorDocId`. A keyword-only generation
 * (no embeddings) writes the rows alone. Mirrors `lib/twin/ingest/persist.ts`
 * but keyed by `projectId` / `fileId` and writing the project-scoped
 * `cognia_project_{id}` collection.
 */

import { bulkCreateProjectChunks, listProjectChunksByFile } from "@/lib/db/project-chunks"
import { captureDatabaseScope, getDb } from "@/lib/db/schema"
import { runGenerationSwap } from "@/lib/retrieval/ingest/generation-ingest"
import type { IVectorStore } from "@cognia/vector/store"
import { ensureCollectionDimensionCompatible } from "@cognia/vector/dimension-guard"
import type { ProjectChunk } from "@/types/project-knowledge"
import type {
  ChunkingStrategyId,
  TwinChunkMetadata,
  VectorBackend,
} from "@cognia/plugin-contract/types/twin/index"
import type { KnowledgeFile } from "@cognia/plugin-contract/types/plugin/_compat"

const COLLECTION_PREFIX = "cognia_project_"

export function projectVectorCollectionName(projectId: string): string {
  return `${COLLECTION_PREFIX}${projectId}`
}

/**
 * Drop the workspace's vector collection from the configured store. Needs no
 * embedding credentials, and is a no-op while no vector store is configured.
 */
export async function dropProjectVectorCollection(
  projectId: string,
  scope = captureDatabaseScope()
): Promise<void> {
  const { buildRetrievalIngestDeps, ingestStoreOf } = await import("@/lib/retrieval/ingest/deps")
  scope.assertActive()
  const store = ingestStoreOf(await buildRetrievalIngestDeps())
  scope.assertActive()
  await store?.deleteCollection(projectVectorCollectionName(projectId))
}

/** The retrieval corpus one knowledge file indexes into. */
export const PROJECT_CORPUS_PREFIX = "project:"
const FILE_SEPARATOR = ":file:"

export function projectCorpusId(projectId: string, fileId: string): string {
  return `${PROJECT_CORPUS_PREFIX}${projectId}${FILE_SEPARATOR}${fileId}`
}

export function parseProjectCorpusId(
  corpusId: string
): { projectId: string; fileId: string } | undefined {
  if (!corpusId.startsWith(PROJECT_CORPUS_PREFIX)) return undefined
  const rest = corpusId.slice(PROJECT_CORPUS_PREFIX.length)
  const at = rest.lastIndexOf(FILE_SEPARATOR)
  if (at <= 0 || at + FILE_SEPARATOR.length >= rest.length) return undefined
  return { projectId: rest.slice(0, at), fileId: rest.slice(at + FILE_SEPARATOR.length) }
}

function newVectorDocId(
  projectId: string,
  fileId: string,
  generationId: string,
  idx: number
): string {
  return `${projectId}__${fileId}__${generationId}__${idx.toString(36)}`
}

export interface PersistProjectChunksInput {
  projectId: string
  fileId: string
  vectorBackend: VectorBackend
  /** Default `cognia_project_{projectId}`. */
  vectorCollection?: string
  /**
   * Where vectors are written, and where the previous generation's vectors are
   * retired from. Absent when no vector store is configured.
   */
  store?: IVectorStore
  /** Change-detection hash of the source file content — stamped on every row. */
  contentHash: string
  /** Stable profile fingerprint; legacy callers derive a backend/dimension fingerprint. */
  profileFingerprint?: string
  /** Canonical file captured by ingestion before embedding; validates source ownership at commit. */
  expectedSource?: Pick<KnowledgeFile, "content" | "structure" | "embeddableContent" | "type">
  /**
   * Per-chunk arrays. `embeddings` is empty for keyword-only ingest; otherwise
   * it MUST share the length of `chunks`.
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
}

export class ProjectKnowledgeSourceChangedError extends Error {
  readonly code = "source_changed"
  constructor() {
    super("Project Knowledge source changed or was removed during ingestion")
    this.name = "ProjectKnowledgeSourceChangedError"
  }
}

function sourceIdentity(file: NonNullable<PersistProjectChunksInput["expectedSource"]>): string {
  return JSON.stringify([
    file.content ?? "",
    file.structure ?? null,
    file.embeddableContent ?? null,
    file.type,
  ])
}

export interface PersistProjectChunksResult {
  rows: ProjectChunk[]
  vectorDocIds: string[]
  generationId?: string
  cleanupPending?: boolean
}

export async function persistProjectChunks(
  input: PersistProjectChunksInput
): Promise<PersistProjectChunksResult> {
  const withVectors = input.embeddings.length > 0
  if (withVectors && input.chunks.length !== input.embeddings.length) {
    throw new Error(
      `persistProjectChunks: chunks (${input.chunks.length}) and embeddings (${input.embeddings.length}) length mismatch`
    )
  }
  const initialProject = await getDb().projects.get(input.projectId)
  const initialSource = initialProject?.knowledgeBase?.find((file) => file.id === input.fileId)
  const expectedSource = input.expectedSource ?? initialSource
  const expectedIdentity = expectedSource ? sourceIdentity(expectedSource) : undefined
  if (
    input.expectedSource &&
    (!initialSource || sourceIdentity(initialSource) !== sourceIdentity(input.expectedSource))
  ) {
    throw new ProjectKnowledgeSourceChangedError()
  }

  const collection = input.vectorCollection ?? projectVectorCollectionName(input.projectId)
  const now = Date.now()
  const corpusId = projectCorpusId(input.projectId, input.fileId)
  const dimension = input.embeddings[0]?.length
  const profileFingerprint =
    input.profileFingerprint ?? `legacy:${input.vectorBackend}:${dimension ?? "none"}`
  if (withVectors && !input.store) {
    throw new Error("persistProjectChunks: embeddings were given without a vector store")
  }
  // 0. Dimension guard — block before writing vectors of a different dimension
  //    than an existing collection (e.g. the embedding model was changed).
  if (withVectors && input.store) {
    await ensureCollectionDimensionCompatible(input.store, collection, dimension)
  }

  // 0a. Ensure the collection exists (idempotent; clients short-circuit when
  //     already present). Non-fatal — the upsert below may auto-create.
  if (withVectors && input.store && dimension !== undefined) {
    try {
      await input.store.createCollection(collection, { dimension })
    } catch {
      // ignore — most clients throw "already exists" which we treat as success
    }
  }

  // Keep the old active rows and vectors until the new generation is fully
  // written and validated. Generation-specific vector ids make a failed local
  // commit recoverable without overwriting the active remote vectors.
  const existing = await listProjectChunksByFile(input.projectId, input.fileId)
  const oldVectors = existing.map((row) => ({
    collection: row.vectorCollection,
    id: row.vectorDocId,
  }))

  const result = await runGenerationSwap({
    idPrefix: "pgen",
    corpusId,
    domain: "project",
    profileFingerprint,
    collection,
    store: input.store,
    contentHash: input.contentHash,
    expectedCount: input.chunks.length,
    expectedDimension: dimension,
    oldVectors,
    now,
    build: (generationId) => {
      const rows: ProjectChunk[] = input.chunks.map((chunk, index) => ({
        id: `pkc_${now.toString(36)}_${index}_${Math.random().toString(36).slice(2, 6)}`,
        projectId: input.projectId,
        fileId: input.fileId,
        content: chunk.content,
        contentRedacted: chunk.contentRedacted,
        charStart: chunk.charStart,
        charEnd: chunk.charEnd,
        vectorBackend: input.vectorBackend,
        vectorCollection: collection,
        vectorDocId: newVectorDocId(input.projectId, input.fileId, generationId, index),
        generationId,
        strategy: chunk.strategy,
        tokenCount: chunk.tokenCount,
        metadata: chunk.metadata,
        contentHash: input.contentHash,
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
                projectId: row.projectId,
                chunkId: row.id,
                fileId: row.fileId,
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
        [db.projects, db.projectChunks, db.retrievalGenerations, db.retrievalActivePointers],
        async () => {
          if (expectedIdentity !== undefined) {
            const project = await db.projects.get(input.projectId)
            const source = project?.knowledgeBase?.find((file) => file.id === input.fileId)
            if (!source || sourceIdentity(source) !== expectedIdentity) {
              throw new ProjectKnowledgeSourceChangedError()
            }
          }
          await db.projectChunks
            .where("[projectId+fileId]")
            .equals([input.projectId, input.fileId])
            .delete()
          await bulkCreateProjectChunks(rows)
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
