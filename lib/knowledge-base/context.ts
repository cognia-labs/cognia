/**
 * What an agent's bound knowledge bases add to a run, as the knowledge-base
 * module's context contribution (ADR-0250 §14 `context` amendment).
 *
 * `reader` adds no text. It captures what the conversation may read this run
 * (the agent's bases narrowed by the capability grant and the caller's
 * ceiling) and, while progressive reading is on, the reader over them. The
 * kernel keeps that as the conversation's session state, which the module's
 * `knowledge_*` tools (`./agent-tools.ts`), nested dispatch and the plugin
 * project API read (`./runtime/session-reader.ts`). It always answers, so a
 * run without bases still replaces a wider capture a previous run left.
 *
 * The turn's retrieved excerpts are not here: the retrieval module injects
 * them with the workspace knowledge under one budget, through this module's
 * `retrieval-domain` member (`./ports/retrieval-domain.ts`).
 */

import type { ContextContribution, ContextTurnContext } from "@/lib/modules/manifest-types"
import {
  getKnowledgeBaseDocumentSnapshot,
  getKnowledgeBaseSourcesByIds,
  listKnowledgeBaseSources,
} from "@/lib/db/knowledge-bases"
import { searchRetrieval } from "@/lib/retrieval/search"
import { RETRIEVAL_BUDGET_BOUNDS } from "@/types/retrieval/settings"
import { resolveKnowledgeScope, type KnowledgeScope } from "./runtime/knowledge-scope"
import { createKnowledgeReader, type KnowledgeReader } from "./runtime/progressive-reading"
import { captureKnowledgeSessionState } from "./runtime/session-reader"

function createReader(ctx: ContextTurnContext, scope: KnowledgeScope): KnowledgeReader {
  const { access, knowledgeBaseIds, settings, authorize } = scope
  return createKnowledgeReader({
    knowledgeBaseIds,
    ...access,
    settings,
    deps: {
      listSources: listKnowledgeBaseSources,
      getSources: getKnowledgeBaseSourcesByIds,
      getSnapshot: getKnowledgeBaseDocumentSnapshot,
      // Documents are ranked by their best chunk on the shared retrieval kernel.
      retrieveCandidates: async (query) => {
        const result = await searchRetrieval({
          query,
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

export const contributions: readonly ContextContribution[] = [
  {
    id: "reader",
    cache: "turn",
    produce: (ctx) => {
      const scope = resolveKnowledgeScope(ctx)
      const reader =
        scope.settings.enabled && scope.knowledgeBaseIds.length > 0
          ? createReader(ctx, scope)
          : undefined
      return {
        text: "",
        sessionState: captureKnowledgeSessionState({
          knowledgeBaseIds: scope.knowledgeBaseIds,
          knowledgeAccess: scope.access,
          reader,
        }),
      }
    },
  },
]
