/**
 * The progressive reader over what one run may read of the agent's knowledge
 * bases (`./knowledge-scope.ts`). Built by the `reader` contribution for the
 * plugin project API and nested dispatch, and by this module's
 * `retrieval-domain` member for the `retrieval_*` tools, which pass the run's
 * shared reading budget. Documents are ranked by their best chunk on the
 * shared retrieval kernel.
 */

import type { ContextTurnContext } from "@/lib/modules/manifest-types"
import {
  getKnowledgeBaseChunkById,
  getKnowledgeBaseDocumentSnapshot,
  getKnowledgeBaseSourcesByIds,
  listKnowledgeBaseSources,
} from "@/lib/db/knowledge-bases"
import { searchRetrieval } from "@/lib/retrieval/search"
import type { RetrievalReadingBudget } from "@/types/modules/ports/retrieval-domain"
import { RETRIEVAL_BUDGET_BOUNDS } from "@/types/retrieval/settings"
import type { KnowledgeScope } from "./knowledge-scope"
import { createKnowledgeReader, type KnowledgeReader } from "./progressive-reading"

export function createRunKnowledgeReader(
  ctx: Pick<ContextTurnContext, "agent">,
  scope: KnowledgeScope,
  budget?: RetrievalReadingBudget
): KnowledgeReader {
  const { access, knowledgeBaseIds, settings, authorize } = scope
  return createKnowledgeReader({
    knowledgeBaseIds,
    ...access,
    settings,
    ...(budget ? { budget } : {}),
    deps: {
      listSources: listKnowledgeBaseSources,
      getSources: getKnowledgeBaseSourcesByIds,
      getSnapshot: getKnowledgeBaseDocumentSnapshot,
      getChunk: getKnowledgeBaseChunkById,
      retrieveCandidates: async (query, signal) => {
        const result = await searchRetrieval({
          query,
          ...(signal ? { signal } : {}),
          scopes: {
            kb: {
              knowledgeBaseIds,
              ...(access?.revisionBindings ? { revisionBindings: access.revisionBindings } : {}),
              authorizeSource: authorize,
            },
          },
          topK: RETRIEVAL_BUDGET_BOUNDS.topK[1],
          ...(ctx.agent?.id ? { promptScope: { agentId: ctx.agent.id } } : {}),
        })
        signal?.throwIfAborted()
        const sources = await getKnowledgeBaseSourcesByIds([
          ...new Set(result.hits.map((hit) => hit.row.sourceId)),
        ])
        const baseBySourceId = new Map(sources.map((source) => [source.id, source.knowledgeBaseId]))
        return result.hits.flatMap((hit) => {
          const knowledgeBaseId = baseBySourceId.get(hit.row.sourceId)
          return knowledgeBaseId
            ? [{ knowledgeBaseId, sourceId: hit.row.sourceId, score: hit.score }]
            : []
        })
      },
    },
  })
}
