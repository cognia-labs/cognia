/**
 * What the `retrieval_*` tools may search and read in one conversation
 * (ADR-0115 §12, D12), as the retrieval module's `reader` context
 * contribution leaves it at each send resolution: for every domain in the
 * run's scope, its scope, its reader (when its sources can be read) and the
 * guard its rows put on the reranker; the reason for each domain that would
 * answer but cannot here; one reading budget for the whole run.
 *
 * The kernel keeps it as the conversation's session state; the tools read it
 * back by contribution id (`ToolCallContext.sessionState("reader")`). Nothing
 * here is rebuilt from tool arguments, so a tool call can only narrow it. A
 * capture unused for an hour reads as absent, so the tools fail closed.
 */

import type { ContextTurnContext } from "@/lib/modules/manifest-types"
import { loadPortCollection } from "@/lib/modules/ports"
import type {
  RetrievalDomainId,
  RetrievalDomainPort,
  RetrievalDomainReader,
  RetrievalDomainTools,
  RetrievalReadingBudget,
  RetrievalRerankerGuard,
  RetrievalScopeMap,
} from "@/types/modules/ports/retrieval-domain"
import { createReadingBudget } from "./reading/budget"
import { resolveReadingSettings } from "./reading/settings"

const MAX_IDLE_MS = 60 * 60 * 1_000

export interface RetrievalToolDomain {
  domain: RetrievalDomainId
  scope: RetrievalScopeMap[RetrievalDomainId]
  tools: RetrievalDomainTools<RetrievalDomainId>
  reader: RetrievalDomainReader | null
  rerankerGuard?: RetrievalRerankerGuard
}

export interface RetrievalToolsState {
  domains: readonly RetrievalToolDomain[]
  /** Domains that would answer this run but cannot here, with why. */
  unavailable: Readonly<Partial<Record<RetrievalDomainId, string>>>
  budget: RetrievalReadingBudget
  /** Whose Prompt Center wording query expansion follows, and which workspace it bills. */
  promptScope: { workspaceId?: string; agentId?: string }
  lastUsedAt: number
}

/** Ask every `retrieval-domain` member what this run's tools may reach. */
export async function captureRetrievalToolsState(
  ctx: ContextTurnContext
): Promise<RetrievalToolsState> {
  const { members } = await loadPortCollection("retrieval-domain")
  const settings = resolveReadingSettings(
    ctx.settings?.knowledgeReading,
    ctx.agent?.knowledgeReading,
    ctx.session?.knowledgeReading
  )
  const budget = createReadingBudget(settings)
  const domains: RetrievalToolDomain[] = []
  const unavailable: Partial<Record<RetrievalDomainId, string>> = {}
  const sorted = [...members]
    .map(({ port }) => port as RetrievalDomainPort)
    .sort((a, b) => a.domain.localeCompare(b.domain))
  for (const port of sorted) {
    // Each member's tools are typed by its own domain; here they are handled alike.
    const tools = port.tools as RetrievalDomainTools<RetrievalDomainId> | undefined
    if (!tools) continue
    const scope = tools.scope(ctx)
    if (!scope) continue
    if ("unavailable" in scope && typeof scope.unavailable === "string") {
      unavailable[port.domain] = scope.unavailable
      continue
    }
    const runScope = scope as RetrievalScopeMap[RetrievalDomainId]
    const guard = tools.rerankerGuard?.(ctx)
    domains.push({
      domain: port.domain,
      scope: runScope,
      tools,
      reader: tools.reader?.(runScope as never, ctx, budget) ?? null,
      ...(guard ? { rerankerGuard: guard } : {}),
    })
  }
  return {
    domains,
    unavailable,
    budget,
    promptScope: {
      ...(ctx.activeProject?.id ? { workspaceId: ctx.activeProject.id } : {}),
      ...(ctx.agent?.id ? { agentId: ctx.agent.id } : {}),
    },
    lastUsedAt: Date.now(),
  }
}

/** The capture, while it is fresh; reading it counts as use. */
export function liveRetrievalToolsState(state: unknown): RetrievalToolsState | undefined {
  const capture = state as RetrievalToolsState | undefined
  if (!capture || typeof capture.lastUsedAt !== "number" || !Array.isArray(capture.domains))
    return undefined
  const now = Date.now()
  if (now - capture.lastUsedAt > MAX_IDLE_MS) return undefined
  capture.lastUsedAt = now
  return capture
}
