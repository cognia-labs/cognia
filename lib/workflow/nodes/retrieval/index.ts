/**
 * `retrieval.search` — one ranked search over the run's sources (ADR-0115
 * §12, D15, D30–D35). It replaces `knowledge.retrieve`, `action.twin.rag`
 * and `action.memory.recall`.
 *
 * The run has no conversation, so the node's params and the run itself say
 * what each domain reaches:
 *
 * - **project**: the knowledge files of the workspace the run belongs to
 *   (`ctx.projectId`);
 * - **code**: that workspace's folder, through its Code Graph index (`rootId`
 *   picks one when it has several); a host without Code Graph reports why
 *   under `degraded`;
 * - **kb**: the knowledge bases `knowledgeBaseIds` names, each source checked
 *   by the run's entrypoint and trigger, reading only the revisions the node
 *   pins or the run's dependency lock froze. A pinned search that fails
 *   fails the step: a frozen run never goes on without its knowledge;
 * - **twin**: the twin `twinId` names; hits are always its redacted text;
 * - **memory**: long-term memory as the run may read it, governed by
 *   its trigger binding: personal memories and the run workspace's project
 *   records, optionally narrowed to one character (`memoryCharacterId`) and
 *   to some memory types (`memoryTypes`). Memory ranks its own hits (recency,
 *   source trust, belief); searched with other domains, the rankings are
 *   fused. Memory switched off, or a policy that denies recall, is reported
 *   under `degraded` and the step still answers from the other domains.
 *
 * It answers through the retrieval module's own search
 * (`searchSelectedRetrieval`), so a step ranks exactly as an agent's
 * `retrieval_search` does, and keeps each hit's whole text plus a `context`
 * block an LLM step can take as is. It sends the query to the embedding and
 * expansion models, so the step executor runs it as a workflow egress
 * operation.
 */

import { toolSurfaceHost } from "@/lib/ai/agent/execution/contributions/tool-contributions"
import { getKnowledgeBasesByIds } from "@/lib/db/knowledge-bases"
import { getAllProjects } from "@/lib/db/projects"
import { getDb } from "@/lib/db/schema"
import { getTwin } from "@/lib/db/twins"
import { workflowExecutionRunId } from "@/lib/execution/workflow-bridge"
import {
  searchSelectedRetrieval,
  type CapturedSearchHit,
  type ExternalRetrievalSelection,
} from "@/lib/retrieval/external"
import type {
  StepExecutionContext,
  StepExecutionResult,
} from "@cognia/plugin-contract/types/workflow/visual"
import type { MemoryType } from "@cognia/plugin-contract/types/memory/memory"
import type { RetrievalDomainId } from "@/types/retrieval/domain"
import { registerNodeExecutor } from "../registry"
import { nonRetryable } from "../shared/executor-support"

export const RETRIEVAL_SEARCH_DOMAINS = ["project", "kb", "twin", "code", "memory"] as const
const MEMORY_TYPES: readonly MemoryType[] = ["semantic", "episodic", "procedural"]
export const DEFAULT_RETRIEVAL_SEARCH_TOP_K = 8
export const DEFAULT_RETRIEVAL_SEARCH_TOKEN_BUDGET = 4_000

export interface RetrievalSearchParams {
  query?: string
  domains?: RetrievalDomainId[]
  knowledgeBaseIds?: string[]
  twinId?: string
  rootId?: string
  memoryCharacterId?: string
  memoryTypes?: MemoryType[]
  topK?: number
  tokenBudget?: number
  revisionBindings?: Record<string, string | string[]>
}

const trimmed = (value: unknown) => (typeof value === "string" ? value.trim() : "")

/** The revisions each named base is read at: the node's own pins, else what the run's lock froze. */
function revisionBindingsFor(
  knowledgeBaseIds: readonly string[],
  authoredBindings: RetrievalSearchParams["revisionBindings"],
  lockedIndexes: Readonly<Record<string, string>>
): Record<string, string[]> {
  return Object.fromEntries(
    knowledgeBaseIds.flatMap((knowledgeBaseId) => {
      const authored = authoredBindings?.[knowledgeBaseId]
      const locked = authored
        ? []
        : Object.entries(lockedIndexes)
            .filter(
              ([key]) =>
                key === knowledgeBaseId ||
                key === `knowledge:${knowledgeBaseId}` ||
                key.startsWith(`knowledge:${knowledgeBaseId}:`)
            )
            .map(([, generationId]) => generationId)
      const values = [
        ...new Set([
          ...(Array.isArray(authored) ? authored : authored ? [authored] : []),
          ...locked,
        ]),
      ]
      return values.length > 0 ? [[knowledgeBaseId, values] as const] : []
    })
  )
}

async function selectProjectAndCode(
  ctx: StepExecutionContext,
  wanted: ReadonlySet<RetrievalDomainId>,
  rootId: string,
  selection: ExternalRetrievalSelection
): Promise<void> {
  if (!wanted.has("project") && !wanted.has("code")) return
  const unavailable = (reason: string) => {
    if (wanted.has("project")) selection.project = { unavailable: reason }
    if (wanted.has("code")) selection.code = { unavailable: reason }
  }
  if (!ctx.projectId) return unavailable("the run belongs to no workspace")
  const project = (await getAllProjects()).find((candidate) => candidate.id === ctx.projectId)
  if (!project) return unavailable("the run's workspace no longer exists")
  if (wanted.has("project")) selection.project = { project }
  if (!wanted.has("code")) return
  const roots = project.roots ?? []
  if (rootId) {
    const root = roots.find((candidate) => candidate.id === rootId)
    if (!root) throw nonRetryable(`rootId '${rootId}' is not a folder of the run's workspace`)
    selection.code = { cwd: root.path }
  } else if (roots.length === 1) {
    selection.code = { cwd: roots[0]!.path }
  } else {
    selection.code = {
      unavailable:
        roots.length === 0
          ? "the run's workspace has no folder"
          : `the run's workspace has several folders; set rootId, one of: ${roots
              .map((root) => root.id)
              .join(", ")}`,
    }
  }
}

/** The prompt-ready block: each hit under its source, in rank order. */
function contextOf(hits: readonly CapturedSearchHit[]): string {
  return hits
    .map((hit, index) => `[${index + 1}] ${hit.title ?? hit.source}\n${hit.content}`)
    .join("\n\n")
}

export async function runRetrievalSearch(ctx: StepExecutionContext): Promise<StepExecutionResult> {
  const params = ctx.params as RetrievalSearchParams
  const query = trimmed(params.query)
  if (!query) throw nonRetryable("retrieval.search requires a non-empty 'query'")
  const domains = [...new Set(params.domains ?? [])].filter((domain) =>
    (RETRIEVAL_SEARCH_DOMAINS as readonly string[]).includes(domain)
  )
  if (domains.length === 0) throw nonRetryable("retrieval.search requires at least one domain")
  const wanted = new Set<RetrievalDomainId>(domains)
  const selection: ExternalRetrievalSelection = {}

  await selectProjectAndCode(ctx, wanted, trimmed(params.rootId), selection)

  let pinnedKnowledge = false
  if (wanted.has("kb")) {
    const knowledgeBaseIds = [
      ...new Set((params.knowledgeBaseIds ?? []).map((id) => trimmed(id)).filter(Boolean)),
    ]
    if (knowledgeBaseIds.length === 0)
      throw nonRetryable("the kb domain needs at least one Knowledge Base ID")
    const found = new Set((await getKnowledgeBasesByIds(knowledgeBaseIds)).map((base) => base.id))
    const missing = knowledgeBaseIds.filter((id) => !found.has(id))
    if (missing.length > 0)
      throw nonRetryable(`Knowledge Bases were not found: ${missing.join(", ")}`)
    const revisionBindings = revisionBindingsFor(
      knowledgeBaseIds,
      params.revisionBindings,
      ctx.executionBinding?.dependencyLock?.indexes ?? {}
    )
    pinnedKnowledge = Object.keys(revisionBindings).length > 0
    const run = await getDb().workflowRuns.get(ctx.runId)
    selection.kb = {
      knowledgeBaseIds,
      entrypoint: ctx.executionBinding?.entrypoint,
      ...(run?.triggeredBy ? { triggeredBy: run.triggeredBy } : {}),
      ...(pinnedKnowledge ? { revisionBindings } : {}),
    }
  }

  if (wanted.has("twin")) {
    const twinId = trimmed(params.twinId)
    if (!twinId) throw nonRetryable("the twin domain needs 'twinId'")
    const twin = await getTwin(twinId)
    if (!twin || twin.archived) throw nonRetryable(`twin '${twinId}' was not found`)
    selection.twin = { twinId }
  }

  if (wanted.has("memory")) {
    // The run's trigger binding governs the read; the node only narrows it.
    const binding = ctx.trigger.binding
    const characterId = trimmed(params.memoryCharacterId)
    const types = [...new Set(params.memoryTypes ?? [])].filter((type) =>
      MEMORY_TYPES.includes(type)
    )
    selection.memory = {
      workflowRunId: ctx.runId,
      executionRunId: workflowExecutionRunId(ctx.runId),
      ...(binding?.sessionId ? { sessionId: binding.sessionId } : {}),
      ...(binding?.characterId ? { policyCharacterId: binding.characterId } : {}),
      ...(characterId ? { characterId } : {}),
      ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
      ...(types.length > 0 ? { types } : {}),
    }
  }

  const topK = Math.max(1, Math.min(50, Math.floor(params.topK ?? DEFAULT_RETRIEVAL_SEARCH_TOP_K)))
  const tokenBudget = Math.max(
    1,
    Math.floor(params.tokenBudget ?? DEFAULT_RETRIEVAL_SEARCH_TOKEN_BUDGET)
  )
  const result = await searchSelectedRetrieval(
    {
      selection,
      host: toolSurfaceHost(),
      ...(ctx.projectId ? { workspaceId: ctx.projectId } : {}),
    },
    { query, domains, topK, tokenBudget, signal: ctx.signal }
  )
  if (pinnedKnowledge && result.failedDomains.includes("kb")) {
    const reason = result.degraded.find((entry) => entry.domain === "kb")?.reason
    throw nonRetryable(`the pinned Knowledge Base search failed${reason ? `: ${reason}` : ""}`)
  }
  return {
    output: {
      context: contextOf(result.hits),
      hits: result.hits,
      count: result.hits.length,
      degraded: result.degraded,
      ...(result.budget ? { budget: result.budget } : {}),
    },
  }
}

registerNodeExecutor({
  kind: "retrieval.search",
  typeVersion: 1,
  retryable: true,
  execute: runRetrievalSearch,
})
