/**
 * What a run may read of the agent's knowledge bases: the bound bases narrowed
 * by the capability grant and the caller's ceiling, the reading settings, and
 * document-level authorization. The `reader` contribution builds the
 * progressive reader over it; the retrieval domain member searches it.
 */

import { applyCapabilityIdDelta } from "@cognia/agent-config-types/agent-capability-grant"
import type { ContextTurnContext } from "@/lib/modules/manifest-types"
import { authorizeKnowledgeSource } from "@/lib/workflow/knowledge/access"
import type { KnowledgeBaseSource } from "@/types/knowledge-base"
import type { KnowledgeReadingAccess } from "./progressive-reading"
import { resolveKnowledgeReadingSettings } from "./reading-settings"

// The caller's knowledge ceiling: allowed bases, revisions, entrypoint.
declare module "@/lib/modules/manifest-types" {
  interface ContextHostDepsMap {
    knowledgeAccess: KnowledgeReadingAccess
  }
}

export function resolveKnowledgeScope(ctx: ContextTurnContext) {
  const access = ctx.hostDeps.knowledgeAccess
  const knowledgeBaseIds = applyCapabilityIdDelta(
    ctx.agent?.knowledgeBaseIds ?? [],
    ctx.grant?.knowledgeBases
  ).filter((id) => !access?.allowedKnowledgeBaseIds || access.allowedKnowledgeBaseIds.includes(id))
  const settings = resolveKnowledgeReadingSettings(
    ctx.settings?.knowledgeReading,
    ctx.agent?.knowledgeReading,
    ctx.session?.knowledgeReading
  )
  /** Document-level authorization, applied before any content reaches the run. */
  const authorize = (source: KnowledgeBaseSource | undefined): boolean =>
    Boolean(
      source &&
      knowledgeBaseIds.includes(source.knowledgeBaseId) &&
      authorizeKnowledgeSource({
        source,
        entrypoint: access?.entrypoint,
        triggeredBy: access?.triggeredBy,
      }).allowed
    )
  return { access, knowledgeBaseIds, settings, authorize }
}

export type KnowledgeScope = ReturnType<typeof resolveKnowledgeScope>
