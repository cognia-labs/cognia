import {
  createKnowledgeBaseIngestJob,
  deleteKnowledgeBase,
  deleteKnowledgeBaseSource,
  getKnowledgeBaseReferences,
  getKnowledgeBaseSourcesByIds,
  listKnowledgeBaseChunksBySource,
  listKnowledgeBaseSources,
  listKnowledgeBaseVectorCollections,
  updateKnowledgeBaseIngestJob,
  updateKnowledgeBaseSource,
} from "@/lib/db/knowledge-bases"
import { prepareChunks } from "@/lib/retrieval/ingest/chunk"
import { embedGatedChunks, embedRedactedChunks } from "@/lib/retrieval/ingest/embed"
import { isLoopbackHostname } from "@/lib/connectivity/loopback-hostname"
import { isLocalEmbeddingProvider } from "@cognia/rag/retrieval-profile"
import { ingestStoreOf, type RetrievalIngestDeps } from "@/lib/retrieval/ingest/deps"
import { generationProfileFingerprint } from "@/lib/retrieval/fingerprint"
import { parseSource, type RawSource } from "@/lib/retrieval/ingest/parse"
import { runTwinPdfOcrWithProvenance } from "@/lib/retrieval/ingest/ocr-fallback"
import { getDb } from "@/lib/db/schema"
import {
  KnowledgeBaseSourceChangedError,
  knowledgeBaseVectorCollectionName,
  persistKnowledgeBaseChunks,
} from "./persist"
import { EmbeddingDimensionMismatchError } from "@cognia/vector/dimension-guard"
import {
  redactText,
  translateOffsetsThroughRedaction,
  restoreOffsetsThroughRedaction,
} from "@cognia/redact"
import type { KnowledgeBaseReference, KnowledgeBaseSource } from "@/types/knowledge-base"

/**
 * The retrieval ingest deps (keyword rows always; vectors when an embedding is
 * configured), plus the generation namespace a full-library rebuild writes to.
 */
export interface KnowledgeBaseIngestDeps extends RetrievalIngestDeps {
  /** Generation namespace override used by safe full-library rebuilds. */
  vectorCollection?: string
}

export interface IngestKnowledgeBaseSourceInput {
  sourceId: string
  deps: KnowledgeBaseIngestDeps
  signal?: AbortSignal
  /** Test/worker seam for alternative parsers; production uses the shared Twin parser. */
  parse?: typeof parseSource
}

export interface IngestKnowledgeBaseSourceResult {
  jobId: string
  status: "completed" | "cancelled"
  chunkCount: number
  tokensUsed: number
}

export interface RebuildKnowledgeBaseIndexResult {
  completedSourceIds: string[]
  failedSourceIds: string[]
}

export async function removeKnowledgeBaseSource(
  sourceId: string,
  deps?: RetrievalIngestDeps
): Promise<void> {
  const chunks = await listKnowledgeBaseChunksBySource(sourceId)
  const store = deps ? ingestStoreOf(deps) : undefined
  if (store?.deleteDocuments) {
    const idsByCollection = new Map<string, string[]>()
    for (const chunk of chunks) {
      const ids = idsByCollection.get(chunk.vectorCollection) ?? []
      ids.push(chunk.vectorDocId)
      idsByCollection.set(chunk.vectorCollection, ids)
    }
    for (const [collection, ids] of idsByCollection) {
      try {
        await store.deleteDocuments(collection, ids)
      } catch {
        // Derived remote vectors can be reconciled; local ownership is canonical.
      }
    }
  }
  await deleteKnowledgeBaseSource(sourceId)
}

export async function removeKnowledgeBase(
  knowledgeBaseId: string,
  options: {
    detachReferences?: boolean
    deps?: RetrievalIngestDeps
  } = {}
): Promise<{ detachedReferences: KnowledgeBaseReference[] }> {
  const references = await getKnowledgeBaseReferences(knowledgeBaseId)
  if (references.length > 0 && !options.detachReferences) {
    return deleteKnowledgeBase(knowledgeBaseId)
  }
  const store = options.deps ? ingestStoreOf(options.deps) : undefined
  if (store) {
    const collections = await listKnowledgeBaseVectorCollections(knowledgeBaseId)
    if (collections.length === 0)
      collections.push(knowledgeBaseVectorCollectionName(knowledgeBaseId))
    for (const collection of collections) {
      try {
        await store.deleteCollection(collection)
      } catch {
        // Local deletion remains authoritative if a derived remote index is unavailable.
      }
    }
  }
  return deleteKnowledgeBase(knowledgeBaseId, {
    detachReferences: options.detachReferences,
  })
}

export async function rebuildKnowledgeBaseIndex(
  knowledgeBaseId: string,
  deps: KnowledgeBaseIngestDeps
): Promise<RebuildKnowledgeBaseIndexResult> {
  const sources = await listKnowledgeBaseSources(knowledgeBaseId)
  const generationCollection = `${knowledgeBaseVectorCollectionName(knowledgeBaseId)}__rebuild_${Date.now().toString(36)}`

  const result: RebuildKnowledgeBaseIndexResult = {
    completedSourceIds: [],
    failedSourceIds: [],
  }
  for (const source of sources) {
    try {
      await ingestKnowledgeBaseSource({
        sourceId: source.id,
        deps: { ...deps, vectorCollection: generationCollection },
      })
      result.completedSourceIds.push(source.id)
    } catch {
      result.failedSourceIds.push(source.id)
    }
  }
  return result
}

type IngestPhase = "parsing" | "redacting" | "chunking" | "embedding" | "persisting"

function decodeBase64(value: string): Uint8Array {
  const decoded = globalThis.atob(value)
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0))
}

function rawSourceFromRow(source: KnowledgeBaseSource): RawSource {
  const provenance = source.originalLocation ?? source.title
  if (source.contentEncoding === "base64") {
    return {
      id: source.id,
      filename: provenance,
      format: source.format,
      binary: decodeBase64(source.content),
    }
  }
  return {
    id: source.id,
    filename: provenance,
    format: source.format,
    text: source.content,
  }
}

function failureCode(error: unknown, phase: IngestPhase): string {
  if (error instanceof KnowledgeBaseSourceChangedError) return "source_changed"
  if (error instanceof EmbeddingDimensionMismatchError) return "embedding_dimension_mismatch"
  return `${phase}_failed`
}

async function updateUnchangedSource(
  source: KnowledgeBaseSource,
  patch: Parameters<typeof updateKnowledgeBaseSource>[1],
  now = Date.now()
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.knowledgeBaseSources, async () => {
    const current = await db.knowledgeBaseSources.get(source.id)
    if (
      !current ||
      current.fingerprint !== source.fingerprint ||
      current.content !== source.content ||
      current.format !== source.format ||
      current.contentEncoding !== source.contentEncoding
    )
      return
    await updateKnowledgeBaseSource(source.id, patch, now)
  })
}

export async function ingestKnowledgeBaseSource(
  input: IngestKnowledgeBaseSourceInput
): Promise<IngestKnowledgeBaseSourceResult> {
  const [source] = await getKnowledgeBaseSourcesByIds([input.sourceId])
  if (!source) throw new Error("Knowledge Base source not found")

  const job = await createKnowledgeBaseIngestJob({
    knowledgeBaseId: source.knowledgeBaseId,
    sourceId: source.id,
  })
  const cancelled = async (): Promise<IngestKnowledgeBaseSourceResult> => {
    await updateKnowledgeBaseIngestJob(job.id, {
      status: "cancelled",
      phase: "cancelled",
      completedAt: Date.now(),
    })
    if (source.status !== "processing") {
      await updateUnchangedSource(source, {
        status: source.status,
        chunkCount: source.chunkCount,
        errorCode: source.errorCode,
      })
    }
    return { jobId: job.id, status: "cancelled", chunkCount: 0, tokensUsed: 0 }
  }

  if (input.signal?.aborted) return cancelled()

  await updateKnowledgeBaseIngestJob(job.id, {
    status: "running",
    phase: "parsing",
    progress: 10,
    attempts: 1,
    startedAt: Date.now(),
    errorCode: undefined,
  })
  await updateUnchangedSource(source, {
    status: "processing",
    errorCode: undefined,
  })

  let phase: IngestPhase = "parsing"
  try {
    const raw = rawSourceFromRow(source)
    const parsed = await (input.parse ?? parseSource)(raw, { signal: input.signal })
    const ocr = await runTwinPdfOcrWithProvenance(raw, parsed, { signal: input.signal })
    if (ocr) Object.assign(parsed, ocr)
    if (input.signal?.aborted) return cancelled()

    phase = "redacting"
    await updateKnowledgeBaseIngestJob(job.id, { phase, progress: 25 })
    // The embedding endpoint and the vector store are independent destinations.
    const embedding = input.deps.vector?.embedding
    const redactForCloud =
      embedding !== undefined &&
      (input.deps.vectorBackend !== "native" ||
        !isLocalEmbeddingProvider(embedding.provider) ||
        (embedding.baseURL && !isLoopbackHostname(new URL(embedding.baseURL).hostname)))
    const redaction = redactForCloud
      ? redactText(parsed.embeddableText, parsed.baseMetadata.speakers ?? [])
      : null
    const redactedText = redaction?.redacted ?? parsed.embeddableText
    if (input.signal?.aborted) return cancelled()

    phase = "chunking"
    await updateKnowledgeBaseIngestJob(job.id, { phase, progress: 45 })
    const pageMap =
      redaction && parsed.pageMap
        ? translateOffsetsThroughRedaction(parsed.pageMap, redactedText, redaction.map)
        : parsed.pageMap
    const prepared = prepareChunks({
      redactedText,
      originalText: parsed.originalText,
      format: parsed.format,
      baseMetadata: parsed.baseMetadata,
      ...(pageMap ? { pageMap } : {}),
    })
    const chunks = restoreOffsetsThroughRedaction(prepared, redactedText, redaction?.map ?? {}).map(
      (chunk) => ({
        ...chunk,
        contentRedacted: chunk.content,
        content: parsed.originalText.slice(chunk.charStart, chunk.charEnd),
      })
    )
    if (input.signal?.aborted) return cancelled()

    phase = "embedding"
    await updateKnowledgeBaseIngestJob(job.id, { phase, progress: 65 })
    const texts = chunks.map((chunk) => chunk.contentRedacted)
    const embeddingResult = !embedding
      ? { embeddings: [] as number[][], tokensUsed: 0 }
      : redactForCloud
        ? await embedGatedChunks(texts, embedding, {
            profileId: source.knowledgeBaseId,
            vectorBackend: input.deps.vectorBackend,
            signal: input.signal,
          })
        : await embedRedactedChunks(texts, embedding, input.signal)
    if (input.signal?.aborted) return cancelled()

    phase = "persisting"
    await updateKnowledgeBaseIngestJob(job.id, { phase, progress: 85 })
    const persisted = await persistKnowledgeBaseChunks({
      knowledgeBaseId: source.knowledgeBaseId,
      sourceId: source.id,
      vectorBackend: input.deps.vectorBackend,
      store: ingestStoreOf(input.deps),
      vectorCollection: input.deps.vectorCollection,
      contentHash: source.fingerprint,
      profileFingerprint: generationProfileFingerprint({
        vectorBackend: input.deps.vectorBackend,
        embedding,
        dimensions: embeddingResult.embeddings[0]?.length,
      }),
      expectedSource: source,
      signal: input.signal,
      documentSnapshot: {
        originalText: parsed.originalText,
        structure: parsed.structure,
        title: parsed.title,
        format: parsed.format,
      },
      chunks,
      embeddings: embeddingResult.embeddings,
    })

    const completedAt = Date.now()
    await updateKnowledgeBaseIngestJob(
      job.id,
      {
        status: "completed",
        phase: "completed",
        progress: 100,
        completedAt,
        errorCode: undefined,
      },
      completedAt
    )
    return {
      jobId: job.id,
      status: "completed",
      chunkCount: persisted.rows.length,
      tokensUsed: embeddingResult.tokensUsed ?? 0,
    }
  } catch (error) {
    // Once the job is cancelled, whatever the cancelled work threw (the
    // signal's reason, an AbortError, a PDF engine torn down mid-load) is
    // that cancellation, not a failure of the source.
    if (input.signal?.aborted) return cancelled()
    const errorCode = failureCode(error, phase)
    const failedAt = Date.now()
    await Promise.all([
      updateUnchangedSource(source, { status: "failed", errorCode }, failedAt),
      updateKnowledgeBaseIngestJob(
        job.id,
        {
          status: "failed",
          phase: "failed",
          completedAt: failedAt,
          errorCode,
        },
        failedAt
      ),
    ])
    throw error
  }
}
