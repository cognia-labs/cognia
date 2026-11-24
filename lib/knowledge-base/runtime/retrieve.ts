/**
 * Knowledge-base retrieval outside the turn's automatic injection: the
 * workflow `knowledge.retrieve` node (and the structured-reading evaluation)
 * name a set of bases explicitly. It runs the shared kernel search
 * (`@/lib/retrieval/search`) over the knowledge-base domain alone, then
 * labels, cites and formats the hits the way the turn injection does.
 */

import type {
  AgentKnowledgeCitation,
  AgentKnowledgeFailure,
  KnowledgeBaseChunk,
  KnowledgeBaseSource,
} from "@/types/knowledge-base"
import type { RetrievalRuntime } from "@/lib/retrieval/runtime"
import { searchRetrieval } from "@/lib/retrieval/search"
import { presentKnowledgeHits } from "../ports/retrieval-domain"

export type { AgentKnowledgeCitation, AgentKnowledgeFailure } from "@/types/knowledge-base"

export interface RetrieveAgentKnowledgeInput {
  knowledgeBaseIds: readonly string[]
  userMessage: string
  /** The most excerpts kept, across every base. */
  topK: number
  tokenBudget: number
  /** Hits scoring below it are dropped. */
  minScore?: number
  /** Pinned revisions per base; the active revision when absent. */
  revisionBindings?: Readonly<Record<string, readonly string[]>>
  /** Document-level authorization; a refused source is never scored. */
  authorizeSource?: (source: KnowledgeBaseSource) => boolean
  precomputedQueryEmbedding?: readonly number[]
  /** The runtime to search with; built from the retrieval settings when absent. */
  runtime?: RetrievalRuntime
}

export interface AgentKnowledgeRetrieval {
  systemPromptSection: string | null
  retrievedChunks: Array<{ chunk: KnowledgeBaseChunk; score: number }>
  citations: AgentKnowledgeCitation[]
  failures: AgentKnowledgeFailure[]
  degraded: boolean
  budget: { limit: number; used: number; truncated: boolean }
}

const HEADING = "## Agent knowledge bases"
const PREAMBLE =
  "Use the following retrieved excerpts when relevant and cite the library and source names."

export async function retrieveAgentKnowledge(
  input: RetrieveAgentKnowledgeInput
): Promise<AgentKnowledgeRetrieval> {
  const knowledgeBaseIds = [...new Set(input.knowledgeBaseIds.filter(Boolean))]
  const result = await searchRetrieval({
    query: input.userMessage,
    scopes: {
      kb: {
        knowledgeBaseIds,
        ...(input.revisionBindings ? { revisionBindings: input.revisionBindings } : {}),
        ...(input.authorizeSource ? { authorizeSource: input.authorizeSource } : {}),
      },
    },
    topK: input.topK,
    tokenBudget: input.tokenBudget,
    ...(input.precomputedQueryEmbedding
      ? { precomputedEmbedding: input.precomputedQueryEmbedding }
      : {}),
    ...(input.runtime ? { runtime: input.runtime } : {}),
  })
  const hits = result.hits
    .filter((hit) => input.minScore === undefined || hit.score >= input.minScore)
    .map(({ row, score }) => ({ row, score }))
  const used =
    hits.length === result.hits.length
      ? result.budget.used
      : hits.reduce((sum, { row }) => sum + Math.max(1, Math.ceil(row.tokenCount)), 0)
  const { labels, sources } = await presentKnowledgeHits(hits, {
    failures: result.vectorFailures,
    degraded: result.degraded,
    budget: { ...result.budget, used },
  })
  const body = hits
    .flatMap(({ row }) => {
      const label = labels.get(row.id)
      return label ? [`[${label}]\n${row.content}`] : []
    })
    .join("\n\n")
  return {
    systemPromptSection: body ? `${HEADING}\n${PREAMBLE}\n\n${body}` : null,
    ...sources,
  }
}
