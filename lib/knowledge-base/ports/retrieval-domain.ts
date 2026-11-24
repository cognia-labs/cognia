/**
 * The knowledge bases as a `retrieval-domain` member (ADR-0115 §12.4): one
 * corpus per source, rebuilt from the source's stored original when the
 * retrieval profile changes. Each rebuild is a new immutable revision written
 * under the current settings: keyword rows always, vectors when an embedding
 * is ready.
 */

import { getDb } from "@/lib/db/schema"
import { getKnowledgeBaseSourcesByIds } from "@/lib/db/knowledge-bases"
import { buildRetrievalIngestDeps } from "@/lib/retrieval/ingest/deps"
import type { RetrievalDomainPort } from "@/types/modules/ports/retrieval-domain"
import { ingestKnowledgeBaseSource } from "../ingest/ingest-source"
import {
  KNOWLEDGE_BASE_CORPUS_PREFIX,
  knowledgeBaseCorpusId,
  parseKnowledgeBaseCorpusId,
} from "../ingest/persist"

export const port: RetrievalDomainPort = {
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
}
