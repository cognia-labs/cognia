/**
 * The knowledge bases as a `retrieval-domain` member (ADR-0115 §12):
 *
 * - **Rebuild.** One corpus per source, rebuilt from the source's stored
 *   original when the retrieval profile changes. Each rebuild is a new
 *   immutable revision written under the current settings: keyword rows
 *   always, vectors when an embedding is ready.
 * - **Search.** The chunks of each bound base at its active (or pinned)
 *   revision, of sources the scope authorizes.
 * - **Turn injection.** A turn reads the agent's bound bases (narrowed by the
 *   capability grant and the caller's ceiling). Its hits are labelled
 *   `library / document` and reported with their citations as
 *   `contextSources["retrieval.search"].kb`.
 */

import { hasNoLeakingPii } from "@cognia/redact"
import {
  getKnowledgeBasesByIds,
  getKnowledgeBaseSourcesByIds,
  listKnowledgeBaseRevisionChunks,
} from "@/lib/db/knowledge-bases"
import { getDb } from "@/lib/db/schema"
import { buildRetrievalIngestDeps } from "@/lib/retrieval/ingest/deps"
import { rowsGenerationKey, vectorCollectionResolver } from "@/lib/retrieval/search-rows"
import type {
  RetrievalDomainHit,
  RetrievalInjectedDomainPort,
  RetrievalScopeMap,
  RetrievalSearchRow,
} from "@/types/modules/ports/retrieval-domain"
import type {
  AgentKnowledgeCitation,
  AgentKnowledgeFailure,
  AgentKnowledgeRetrievalSources,
  KnowledgeBase,
  KnowledgeBaseChunk,
  KnowledgeBaseSource,
} from "@/types/knowledge-base"
import { ingestKnowledgeBaseSource } from "../ingest/ingest-source"
import {
  KNOWLEDGE_BASE_CORPUS_PREFIX,
  knowledgeBaseCorpusId,
  parseKnowledgeBaseCorpusId,
} from "../ingest/persist"
import { resolveKnowledgeScope } from "../runtime/knowledge-scope"

/** The chunk and source behind each row this member handed out. */
const rowOrigins = new WeakMap<
  RetrievalSearchRow,
  { chunk: KnowledgeBaseChunk; source: KnowledgeBaseSource }
>()
/** Which base each vector collection belongs to, for reporting a failed one. */
const collectionOwners = new Map<string, string>()

function citationFor(
  chunk: KnowledgeBaseChunk,
  library: KnowledgeBase | undefined,
  source: KnowledgeBaseSource,
  score: number
): AgentKnowledgeCitation {
  const metadata = chunk.metadata as Record<string, unknown>
  const text = (key: string) => (typeof metadata[key] === "string" ? metadata[key] : undefined)
  const number = (key: string) => (typeof metadata[key] === "number" ? metadata[key] : undefined)
  return {
    scope: "agent-knowledge-base",
    knowledgeBaseId: chunk.knowledgeBaseId,
    knowledgeBaseName: library?.name ?? chunk.knowledgeBaseId,
    sourceId: chunk.sourceId,
    sourceTitle: source.title ?? chunk.sourceId,
    chunkId: chunk.id,
    generationId: chunk.generationId,
    documentVersion: text("documentVersion"),
    sectionId: text("sectionId"),
    pageEnd: number("pageEnd"),
    lineStart: number("lineStart"),
    lineEnd: number("lineEnd"),
    charStart: chunk.charStart,
    charEnd: chunk.charEnd,
    pageNumber: number("pageNumber"),
    filePath: text("filePath"),
    score,
  }
}

/** Label, cite and report the kept hits; shared by turn injection and the workflow node. */
export async function presentKnowledgeHits(
  hits: readonly RetrievalDomainHit[],
  context: {
    failures: readonly { collection: string; reason: string }[]
    degraded: boolean
    budget: AgentKnowledgeRetrievalSources["budget"]
  }
): Promise<{ labels: Map<string, string>; sources: AgentKnowledgeRetrievalSources }> {
  const origins = hits.flatMap((hit) => {
    const origin = rowOrigins.get(hit.row)
    return origin ? [{ ...origin, hit }] : []
  })
  const libraries = await getKnowledgeBasesByIds([
    ...new Set(origins.map(({ chunk }) => chunk.knowledgeBaseId)),
  ])
  const libraryById = new Map(libraries.map((library) => [library.id, library]))
  const labels = new Map<string, string>()
  const retrievedChunks: AgentKnowledgeRetrievalSources["retrievedChunks"] = []
  const citations: AgentKnowledgeCitation[] = []
  for (const { chunk, source, hit } of origins) {
    const citation = citationFor(chunk, libraryById.get(chunk.knowledgeBaseId), source, hit.score)
    const label = `${citation.knowledgeBaseName} / ${citation.sourceTitle}`
    // A title that leaks PII would leak through the label.
    if (!hasNoLeakingPii(label)) continue
    labels.set(hit.row.id, label)
    retrievedChunks.push({ chunk, score: hit.score })
    citations.push(citation)
  }
  const failures: AgentKnowledgeFailure[] = context.failures.map((failure) => ({
    knowledgeBaseId: collectionOwners.get(failure.collection) ?? failure.collection,
    reason: failure.reason,
    rebuildRequired: failure.reason === "dimension-mismatch",
  }))
  return {
    labels,
    sources: {
      retrievedChunks,
      citations,
      failures,
      budget: context.budget,
      degraded: context.degraded,
    },
  }
}

async function searchRows(scope: RetrievalScopeMap["kb"]) {
  const knowledgeBaseIds = [...new Set(scope.knowledgeBaseIds.filter(Boolean))]
  const perBase = await Promise.all(
    knowledgeBaseIds.map(async (knowledgeBaseId) => ({
      knowledgeBaseId,
      chunks: await listKnowledgeBaseRevisionChunks(
        knowledgeBaseId,
        scope.revisionBindings?.[knowledgeBaseId]
      ),
    }))
  )
  const sources = await getKnowledgeBaseSourcesByIds([
    ...new Set(perBase.flatMap(({ chunks }) => chunks.map((chunk) => chunk.sourceId))),
  ])
  const sourceById = new Map(sources.map((source) => [source.id, source]))
  const kept: Array<{ chunk: KnowledgeBaseChunk; source: KnowledgeBaseSource }> = []
  for (const { knowledgeBaseId, chunks } of perBase) {
    for (const chunk of chunks) {
      const source = sourceById.get(chunk.sourceId)
      if (!source || chunk.knowledgeBaseId !== knowledgeBaseId) continue
      if (source.knowledgeBaseId !== knowledgeBaseId) continue
      if (scope.authorizeSource && !scope.authorizeSource(source)) continue
      kept.push({ chunk, source })
    }
  }
  const collectionOf = await vectorCollectionResolver(kept.map(({ chunk }) => chunk))
  const rows = kept.map(({ chunk, source }) => {
    const row: RetrievalSearchRow = {
      id: chunk.vectorDocId,
      sourceId: chunk.sourceId,
      keywordText: chunk.contentRedacted || chunk.content,
      content: chunk.content,
      tokenCount: Number.isFinite(chunk.tokenCount)
        ? chunk.tokenCount
        : Math.ceil(chunk.content.length / 4),
      vectorCollection: collectionOf(chunk),
      citation: {
        sourceRevision: chunk.generationId ?? chunk.contentHash,
        startOffset: chunk.charStart,
        endOffset: chunk.charEnd,
      },
    }
    rowOrigins.set(row, { chunk, source })
    if (row.vectorCollection) collectionOwners.set(row.vectorCollection, chunk.knowledgeBaseId)
    return row
  })
  // Authorization narrows the rows, so the keyword index is keyed by what it let through.
  const sourceKey = [...new Set(kept.map(({ source }) => source.id))].sort().join(",")
  return {
    rows,
    generationKey: rowsGenerationKey(
      `${knowledgeBaseIds.join(",")}:${JSON.stringify(scope.revisionBindings ?? {})}:${sourceKey}`,
      kept.map(({ chunk }) => chunk)
    ),
  }
}

export const port: RetrievalInjectedDomainPort<"kb"> = {
  domain: "kb",
  corpusPrefix: KNOWLEDGE_BASE_CORPUS_PREFIX,

  async listCorpora() {
    // Keys only: a source row carries its whole original.
    const db = getDb()
    const [libraryIds, sourceIds] = await db.transaction("r", db.knowledgeBaseSources, () =>
      Promise.all([
        db.knowledgeBaseSources.orderBy("knowledgeBaseId").keys(),
        db.knowledgeBaseSources.orderBy("knowledgeBaseId").primaryKeys(),
      ])
    )
    return sourceIds.map((sourceId, index) => ({
      corpusId: knowledgeBaseCorpusId(String(libraryIds[index]), String(sourceId)),
    }))
  },

  async rebuildCorpus(corpusId, signal) {
    const ids = parseKnowledgeBaseCorpusId(corpusId)
    if (!ids) return { status: "gone" }
    const [source] = await getKnowledgeBaseSourcesByIds([ids.sourceId])
    if (!source || source.knowledgeBaseId !== ids.knowledgeBaseId) return { status: "gone" }
    const deps = await buildRetrievalIngestDeps()
    const result = await ingestKnowledgeBaseSource({ sourceId: source.id, deps, signal })
    // A cancelled ingest is the worker stopping: leave the job to be reclaimed.
    signal.throwIfAborted()
    if (result.status === "cancelled") throw new Error("Knowledge Base rebuild was cancelled")
    return { status: "rebuilt", sources: 1, failed: 0 }
  },

  searchRows,

  turnScope(ctx) {
    const scope = resolveKnowledgeScope(ctx)
    if (scope.knowledgeBaseIds.length === 0) return null
    return {
      knowledgeBaseIds: scope.knowledgeBaseIds,
      ...(scope.access?.revisionBindings ? { revisionBindings: scope.access.revisionBindings } : {}),
      authorizeSource: scope.authorize,
    }
  },

  present: (hits, _scope, context) => presentKnowledgeHits(hits, context),
}
