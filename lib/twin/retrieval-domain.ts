/**
 * The twins as a `retrieval-domain` member (ADR-0115 §12):
 *
 * - **Rebuild.** One corpus per twin. A profile change rebuilds a twin's
 *   whole index (`rebuildTwinIndex`): its old rows and vectors are dropped
 *   and one re-ingest job is queued for its sources, which the twin worker
 *   runs under the current settings — keyword rows always, vectors when an
 *   embedding is ready.
 * - **Search.** The twin's chunks, always as their redacted text (D20): the
 *   keyword index, the prompt and every consumer see the scrubbed version,
 *   never the original. The twin is not injected by the retrieval module's
 *   turn search; its identity section searches it (`./runtime/apply-twin-context.ts`).
 */

import { listTwinChunksByTwin } from "@/lib/db/twin-chunks"
import { getDb } from "@/lib/db/schema"
import { getTwinSourcesByIds } from "@/lib/db/twin-sources"
import { rowsGenerationKey, vectorCollectionResolver } from "@/lib/retrieval/search-rows"
import type {
  RetrievalDomainHit,
  RetrievalDomainPortBase,
  RetrievalSearchRow,
} from "@/types/modules/ports/retrieval-domain"
import type { RetrievedTwinChunk, TwinChunk } from "@/types/twin"
import { rebuildTwinIndex } from "./lifecycle"

/** The chunk behind each row this member handed out. */
const rowChunks = new WeakMap<RetrievalSearchRow, TwinChunk>()

/** The twin chunks behind the kept hits, in rank order, with their source titles. */
export async function retrievedTwinChunks(
  hits: readonly RetrievalDomainHit[]
): Promise<RetrievedTwinChunk[]> {
  const chunks = hits.flatMap((hit) => {
    const chunk = rowChunks.get(hit.row)
    return chunk ? [{ chunk, score: hit.score }] : []
  })
  const sources = await getTwinSourcesByIds([...new Set(chunks.map(({ chunk }) => chunk.sourceId))])
  const titleById = new Map(sources.map((source) => [source.id, source.title]))
  return chunks.map(({ chunk, score }) => ({
    chunk: {
      id: chunk.id,
      vectorDocId: chunk.vectorDocId,
      sourceId: chunk.sourceId,
      contentRedacted: chunk.contentRedacted,
    },
    score,
    ...(titleById.get(chunk.sourceId) ? { sourceTitle: titleById.get(chunk.sourceId) } : {}),
  }))
}

/** A twin's corpus; its generations are filed per source under it. */
export const TWIN_CORPUS_PREFIX = "twin:"

export function twinCorpusId(twinId: string): string {
  return `${TWIN_CORPUS_PREFIX}${twinId}`
}

/** The twin a reindex corpus names (a per-source generation id names it too). */
export function twinIdOfCorpus(corpusId: string): string | undefined {
  if (!corpusId.startsWith(TWIN_CORPUS_PREFIX)) return undefined
  const twinId = corpusId.slice(TWIN_CORPUS_PREFIX.length).split(":source:")[0]
  return twinId || undefined
}

export const port: RetrievalDomainPortBase<"twin"> = {
  domain: "twin",
  corpusPrefix: TWIN_CORPUS_PREFIX,

  async listCorpora() {
    const twinIds = await getDb().twins.toCollection().primaryKeys()
    return twinIds.map((twinId) => ({ corpusId: twinCorpusId(String(twinId)) }))
  },

  async rebuildCorpus(corpusId, signal) {
    const twinId = twinIdOfCorpus(corpusId)
    if (!twinId) return { status: "gone" }
    signal.throwIfAborted()
    const result = await rebuildTwinIndex(twinId)
    if (!result.ok) throw new Error(`Twin index rebuild failed at ${result.stage}: ${result.error}`)
    if (!result.rebuilt) return { status: "gone" }
    return { status: "queued", sources: result.value?.sourceIds.length ?? 0 }
  },

  async searchRows({ twinId }) {
    const chunks = (await listTwinChunksByTwin(twinId)).filter(
      (chunk) => chunk.twinId === twinId && chunk.vectorDocId
    )
    const collectionOf = await vectorCollectionResolver(chunks)
    return {
      rows: chunks.map((chunk) => {
        const row: RetrievalSearchRow = {
          id: chunk.vectorDocId,
          sourceId: chunk.sourceId,
          keywordText: chunk.contentRedacted,
          content: chunk.contentRedacted,
          tokenCount: Number.isFinite(chunk.tokenCount)
            ? chunk.tokenCount
            : Math.ceil(chunk.contentRedacted.length / 4),
          vectorCollection: collectionOf(chunk),
          citation: {
            sourceRevision: chunk.generationId ?? chunk.id,
            startOffset: chunk.charStart,
            endOffset: chunk.charEnd,
          },
        }
        rowChunks.set(row, chunk)
        return row
      }),
      generationKey: rowsGenerationKey(twinId, chunks),
    }
  },
}
