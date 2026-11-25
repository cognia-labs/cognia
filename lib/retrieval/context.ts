/**
 * The turn's automatic retrieval, as the retrieval module's context
 * contribution (ADR-0115 §12, D7; ADR-0250 §14 `context` amendment).
 *
 * `search` is a turn section in the `retrieval` slot. Every injected domain
 * (the run's workspace knowledge, the agent's knowledge bases) says which
 * scope this turn reads; all of them are searched in one kernel pass, ranked
 * together and cut to the one budget the retrieval settings set. Each domain
 * labels its own hits and reports them for the UI under
 * `contextSources["retrieval.search"]`. A row whose text leaks PII is left
 * out before it is scored, so the other rows still reach the prompt; the
 * kernel's PII gate then checks the section as a whole.
 *
 * `reader` adds no text. It captures what this run's `retrieval_*` tools may
 * search and read (`./tools-state.ts`): every domain in the run's scope, code
 * included, with its reader and the run's one reading budget. The kernel
 * keeps it as the conversation's session state, which the tools
 * (`./agent-tools.ts`) read back. It always answers, so a run that reaches
 * nothing still replaces a wider capture a previous run left.
 */

import { hasNoLeakingPii } from "@cognia/redact"
import type { ContextContribution, ContextTurnContext } from "@/lib/modules/manifest-types"
import { loadPortCollection } from "@/lib/modules/ports"
import type {
  RetrievalDomainHit,
  RetrievalDomainPort,
  RetrievalInjectedDomainId,
  RetrievalInjectedDomainPort,
  RetrievalScopeMap,
} from "@/types/modules/ports/retrieval-domain"
import type { RetrievalSearchSources } from "@/types/retrieval/context-sources"
import { buildRetrievalRuntime } from "./runtime"
import { searchRetrieval, type RetrievalSearchScopes } from "./search"
import { captureRetrievalToolsState } from "./tools-state"

const HEADING = "## Retrieved knowledge"
const PREAMBLE =
  "The following excerpts are retrieved from this workspace's knowledge files and the " +
  "agent's knowledge bases. Use them when they are relevant to the user's request, and cite " +
  "each one by the source named in its brackets."

type InjectedPort = {
  [D in RetrievalInjectedDomainId]: RetrievalInjectedDomainPort<D>
}[RetrievalInjectedDomainId]

function isInjected(port: RetrievalDomainPort): port is InjectedPort {
  return "turnScope" in port
}

interface TurnDomain {
  port: InjectedPort
  scope: RetrievalScopeMap[RetrievalInjectedDomainId]
}

/** The injected domains this turn reads, each with its scope. */
async function turnDomains(ctx: ContextTurnContext): Promise<TurnDomain[]> {
  const { members } = await loadPortCollection("retrieval-domain")
  const domains: TurnDomain[] = []
  for (const { port } of members) {
    if (!isInjected(port)) continue
    const scope = port.turnScope(ctx)
    if (scope) domains.push({ port, scope })
  }
  return domains
}

export const contributions: readonly ContextContribution[] = [
  {
    id: "reader",
    cache: "turn",
    produce: async (ctx) => ({ text: "", sessionState: await captureRetrievalToolsState(ctx) }),
  },
  {
    id: "search",
    cache: "turn",
    slot: "retrieval",
    // The query may be embedded and expanded before the collections are searched.
    deadlineMs: 15_000,
    produce: async (ctx) => {
      const query = ctx.query.text?.trim()
      if (!query) return null
      const domains = await turnDomains(ctx)
      if (domains.length === 0) return null
      const runtime = await buildRetrievalRuntime()
      const { budget } = runtime.settings
      const scopes = Object.fromEntries(
        domains.map(({ port, scope }) => [port.domain, scope])
      ) as RetrievalSearchScopes
      const result = await searchRetrieval({
        query,
        scopes,
        topK: budget.topK,
        tokenBudget: budget.tokenBudget,
        ...(ctx.query.embedding ? { precomputedEmbedding: ctx.query.embedding } : {}),
        corrective: { minKeep: 1 },
        keepRow: (_domain, row) => hasNoLeakingPii(row.content),
        promptScope: {
          ...(ctx.activeProject?.id ? { workspaceId: ctx.activeProject.id } : {}),
          ...(ctx.agent?.id ? { agentId: ctx.agent.id } : {}),
        },
        runtime,
      })

      const labels = new Map<string, string>()
      const sources: RetrievalSearchSources = {
        budget: result.budget,
        degraded: result.degraded,
        reasons: result.reasons,
      }
      for (const { port, scope } of domains) {
        const hits: RetrievalDomainHit[] = result.hits
          .filter((hit) => hit.domain === port.domain)
          .map(({ row, score }) => ({ row, score }))
        const failures = result.vectorFailures.filter((failure) => failure.domain === port.domain)
        if (hits.length === 0 && failures.length === 0) continue
        const presentation = await port.present(hits, scope as never, {
          failures,
          degraded: result.degraded,
          budget: result.budget,
        })
        for (const [id, label] of presentation.labels) labels.set(`${port.domain}:${id}`, label)
        Object.assign(sources, { [port.domain]: presentation.sources })
      }

      const body = result.hits
        .flatMap((hit) => {
          const label = labels.get(`${hit.domain}:${hit.row.id}`)
          return label ? [`[${label}]\n${hit.row.content}`] : []
        })
        .join("\n\n")
      const reported = body.length > 0 || result.degraded
      return {
        text: body ? `${HEADING}\n${PREAMBLE}\n\n${body}` : "",
        ...(reported ? { sources } : {}),
      }
    },
  },
]
