/**
 * What an agent's bound knowledge bases add to a run, as the knowledge-base
 * module's context contribution (ADR-0250 §14 `context` amendment).
 *
 * `reader` adds no text. It captures what the conversation may read this run
 * (the agent's bases narrowed by the capability grant and the caller's
 * ceiling) and, while progressive reading is on, the reader over them. The
 * kernel keeps that as the conversation's session state, which nested
 * dispatch and the plugin project API read (`./runtime/session-reader.ts`).
 * It always answers, so a run without bases still replaces a wider capture a
 * previous run left. The agent's own reads are the retrieval module's
 * `retrieval_*` tools, which reach the bases through this module's
 * `retrieval-domain` member.
 *
 * The turn's retrieved excerpts are not here: the retrieval module injects
 * them with the workspace knowledge under one budget, through this module's
 * `retrieval-domain` member (`./ports/retrieval-domain.ts`).
 */

import type { ContextContribution } from "@/lib/modules/manifest-types"
import { resolveKnowledgeScope } from "./runtime/knowledge-scope"
import { createRunKnowledgeReader } from "./runtime/run-reader"
import { captureKnowledgeSessionState } from "./runtime/session-reader"

export const contributions: readonly ContextContribution[] = [
  {
    id: "reader",
    cache: "turn",
    produce: (ctx) => {
      const scope = resolveKnowledgeScope(ctx)
      const reader =
        scope.settings.enabled && scope.knowledgeBaseIds.length > 0
          ? createRunKnowledgeReader(ctx, scope)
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
