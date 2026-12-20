/**
 * The twins as a `retrieval-domain` member (ADR-0115 §12):
 *
 * - **Rebuild.** One corpus per twin. A profile change rebuilds a twin's
 *   whole index (`rebuildTwinIndex`): its old rows and vectors are dropped
 *   and one re-ingest job is queued for its sources, which the twin worker
 *   runs under the current settings — keyword rows always, vectors when an
 *   embedding is ready.
 * - **Search.** The twin's chunks, always as their redacted text: the
 *   keyword index, the prompt and every consumer see the scrubbed version,
 *   never the original. The twin is not injected by the retrieval module's
 *   turn search; its identity section searches it (`./runtime/apply-twin-context.ts`).
 * - **Tools.** The `retrieval_*` tools search the agent's twin while the run
 *   may read personal history (the send resolver hands over the reranker
 *   guard only then), with that guard on the reranker. A hit names its
 *   source; reading it returns the redacted fragment and its neighbours
 *   (`./reading.ts`), never an outline or the original.
 */

import { hasNoLeakingPii } from "@cognia/redact"
import { listTwinChunksByTwin } from "@/lib/db/twin-chunks"
import { getDb } from "@/lib/db/schema"
import { getTwinSourcesByIds } from "@/lib/db/twin-sources"
import { rowsGenerationKey, vectorCollectionResolver } from "@/lib/retrieval/search-rows"
import type {
  RetrievalDomainHit,
  RetrievalDomainPortBase,
  RetrievalDomainTools,
  RetrievalRerankerGuard,
  RetrievalSearchRow,
  RetrievalToolHitSource,
} from "@/types/modules/ports/retrieval-domain"
import type { RetrievedTwinChunk, TwinChunk } from "@cognia/plugin-contract/types/twin/index"
import { rebuildTwinIndex } from "./lifecycle"
import { createTwinFragmentReader } from "./reading"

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

const twinTools: RetrievalDomainTools<"twin"> = {
  // The guard is handed over only while the run may read personal history.
  scope: (ctx) =>
    ctx.agent?.twinId && ctx.hostDeps.twinRerankerGuard ? { twinId: ctx.agent.twinId } : null,
  async describe(hits) {
    const chunks = hits.flatMap((hit) => {
      const chunk = rowChunks.get(hit.row)
      return chunk ? [{ chunk, hit }] : []
    })
    const sources = await getTwinSourcesByIds([
      ...new Set(chunks.map(({ chunk }) => chunk.sourceId)),
    ])
    const titleById = new Map(sources.map((source) => [source.id, source.title]))
    const described = new Map<string, RetrievalToolHitSource>()
    for (const { chunk, hit } of chunks) {
      const title = titleById.get(chunk.sourceId)
      described.set(hit.row.id, {
        source: chunk.sourceId,
        // A title that leaks PII is left out; the hit still cites its source id.
        ...(title && hasNoLeakingPii(title) ? { title } : {}),
        details: {
          redacted: true,
          ...(chunk.generationId ? { generationId: chunk.generationId } : {}),
        },
      })
    }
    return described
  },
  reader: (scope, _ctx, budget) => createTwinFragmentReader(scope, budget),
  // The guard keeps whatever reranker shape it is given.
  rerankerGuard: (ctx) => ctx.hostDeps.twinRerankerGuard as RetrievalRerankerGuard | undefined,
  guidance:
    'Twin hits are redacted personal material: retrieval_read({ domain: "twin", source, hit }) returns that fragment and its neighbours, nothing more.',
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

  tools: twinTools,
}
