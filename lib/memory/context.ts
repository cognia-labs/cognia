/**
 * What long-term memory adds to a run, as the memory module's context
 * contributions (ADR-0250 §14 `context` amendment).
 *
 * - `recall` is the personal memories relevant to the turn plus the learned
 *   procedural block, a turn section in the `memory` slot. It leaves out
 *   what the identity section already retrieved (`ctx.kernelRetrieval.identityTexts`)
 *   and hands its recall budget over to `continuity`.
 * - `continuity` is the claims mined from this workspace's own history, a
 *   turn section in the `continuity` slot. It runs `after` `recall` and
 *   borrows whatever the personal section left unspent; without a handoff
 *   (recall did not run, failed or missed its deadline) it borrows nothing.
 *
 * Both run only when the caller passed memory deps and a memory query
 * (`hostDeps.memory`, `hostDeps.memoryQuery`), and both narrow what they read
 * to the agent's memory policy. Before either reads anything, the caller's
 * deps are wrapped once per turn in the personal visibility check for the
 * turn's Host identity (`hostDeps.memoryVisibility`), so every candidate leg
 * and every injected memory's marks follow the run that consumes them. Every
 * recalled item is PII-checked by the memory runtime; the kernel gate checks
 * the section again.
 */

import type { ContextContribution, ContextTurnContext } from "@/lib/modules/manifest-types"
import {
  resolveMemoryConfig,
  type Memory,
  type MemoryReaderContext,
} from "@cognia/plugin-contract/types/memory/memory"
import type { MemoryRecallSources, ProjectContinuitySources } from "@/types/memory/context-sources"
import { readProjectMemoryPolicy, resolveAgentMemoryPolicy } from "./agent-policy"
import { noteMemoriesUsed } from "./runtime/note-memories-used"
import { resolveMemoryAgentNamespace } from "./twin-namespace"
import type { ApplyMemoryContextDeps } from "@cognia/memory/retrieve"
import type { PersonalMemoryContextDeps } from "./runtime/build-deps"

declare module "@/lib/modules/manifest-types" {
  interface ContextHostDepsMap {
    /**
     * The memory store and retriever the caller resolved for this turn, before
     * personal visibility: the contributions apply it themselves.
     */
    memory: ApplyMemoryContextDeps
    /**
     * The Host identity the turn reads personal memory as: the consuming
     * session and execution run whose readers each candidate must admit, and
     * whose run receives the injected memories' personal marks.
     */
    memoryVisibility: { sessionId?: string; executionRunId?: string }
    /**
     * The turn's text for memory recall. The caller leaves it out when the
     * text may not be embedded, and recall then does not run.
     */
    memoryQuery: string
    /** Which agent namespace, branch and path the turn's memory is read for. */
    memoryScope: { targetAgentId?: string; branch?: string; path?: string }
  }
}

/** What `recall` hands `continuity`: the personal section's budget. */
export interface RecallHandoff {
  limit: number
  used: number
}

const RECALL_DEADLINE_MS = 15_000

/**
 * One visibility-wrapped deps per turn, keyed by the turn's `hostDeps` (a new
 * object for every collection), so `recall`, `continuity` and the reranker
 * share the source marks the first candidate read collected.
 */
const personalDepsByTurn = new WeakMap<object, Promise<PersonalMemoryContextDeps>>()

function personalMemoryDeps(
  hostDeps: ContextTurnContext["hostDeps"],
  deps: ApplyMemoryContextDeps
): Promise<PersonalMemoryContextDeps> {
  let wrapped = personalDepsByTurn.get(hostDeps)
  if (!wrapped) {
    const visibility = hostDeps.memoryVisibility ?? {}
    wrapped = import("./runtime/build-deps").then(({ withPersonalMemoryVisibility }) =>
      withPersonalMemoryVisibility(deps, visibility.sessionId, visibility.executionRunId)
    )
    personalDepsByTurn.set(hostDeps, wrapped)
  }
  return wrapped
}

/** The run's memory inputs, or `null` when the caller did not ask for memory. */
async function memoryInputs(ctx: ContextTurnContext) {
  const rawDeps = ctx.hostDeps.memory
  const query = ctx.hostDeps.memoryQuery
  if (!rawDeps || !query?.trim()) return null
  const deps = await personalMemoryDeps(ctx.hostDeps, rawDeps)
  const config = resolveMemoryConfig(ctx.settings?.memory)
  const scope = ctx.hostDeps.memoryScope ?? {}
  const projectId = ctx.session?.projectId ?? ctx.activeProject?.id
  const project =
    projectId && ctx.activeProject?.id === projectId
      ? ctx.activeProject
      : projectId
        ? await import("@/lib/db/schema")
            .then(({ getDb }) => getDb().projects.get(projectId))
            .catch(() => undefined)
        : undefined
  const policy = resolveAgentMemoryPolicy({
    config,
    session: ctx.session ?? undefined,
    agentPolicy: ctx.agent?.memoryPolicy,
    projectPolicy: readProjectMemoryPolicy(project),
  })
  const readableScopes = new Set(policy.readableScopes)
  const readable = (memories: Memory[]) =>
    memories.filter((memory) => readableScopes.has(memory.scope))
  // One reader for both sections: whichever row wins a key wins it for the
  // whole prompt, so the personal section and the project section can never
  // give the model two current answers to one question.
  const reader: MemoryReaderContext = {
    characterId: ctx.agent?.id,
    projectId,
    agentId: resolveMemoryAgentNamespace({
      targetAgentId: scope.targetAgentId,
      twinId: ctx.agent?.twinId,
      characterId: ctx.agent?.id,
    }),
    branch: scope.branch,
    path: scope.path,
  }
  const scopedDeps: PersonalMemoryContextDeps = {
    ...deps,
    loadCandidates: async (candidateReader) => readable(await deps.loadCandidates(candidateReader)),
    loadProcedural: async (candidateReader) => readable(await deps.loadProcedural(candidateReader)),
  }
  // Every retrieval domain embeds with the one retrieval model, so the query
  // vector the turn already computed is memory's too.
  const shareQueryEmbedding = Boolean(ctx.query.embedding)
  return { deps: scopedDeps, query, config, policy, reader, projectId, shareQueryEmbedding }
}

export const contributions: readonly ContextContribution[] = [
  {
    id: "recall",
    cache: "turn",
    slot: "memory",
    deadlineMs: RECALL_DEADLINE_MS,
    produce: async (ctx) => {
      const inputs = await memoryInputs(ctx)
      if (!inputs) return null
      const { deps, query, config, policy, reader, shareQueryEmbedding } = inputs
      await import("@/lib/db/memory-governance")
        .then(({ appendMemoryAuditEvent }) =>
          appendMemoryAuditEvent({
            action: policy.canRecall ? "recall-allowed" : "recall-denied",
            sessionId: ctx.session?.id,
            reason: policy.recallReason,
          })
        )
        .catch(() => undefined)
      if (!policy.canRecall) return null
      const { memoryEngine } = await import("./runtime/engine")
      const result = await memoryEngine.applyContext({
        userMessage: query,
        reader,
        topK: config.retrievalTopK,
        relevanceFloor: config.relevanceFloor,
        maxTokens: config.recallTokenBudget,
        twinChunkTexts: [...ctx.kernelRetrieval.identityTexts],
        enableQueryExpansion: config.enableQueryExpansion,
        recencyHalfLifeDays: config.decayHalfLifeDays,
        // Reuse the turn's query embedding only when memory shares Twin's
        // embedding model; dedicated custom memory embedders compute their own.
        ...(shareQueryEmbedding ? { precomputedQueryEmbedding: [...ctx.query.embedding!] } : {}),
        deps,
      })
      if (result.systemPromptSection?.trim()) {
        const ids = result.snapshot.memoryRefs.map((ref) => ref.id)
        await deps.markInjectedMemories?.(ids)
        noteMemoriesUsed(ids)
      }
      const handoff: RecallHandoff = { limit: result.budget.limit, used: result.budget.used }
      const reported =
        result.retrievedMemories.length > 0 || result.proceduralCount > 0 || result.degraded
      const sources: MemoryRecallSources = {
        retrievedMemories: result.retrievedMemories.map((m) => ({
          id: m.id,
          type: m.type,
          text: m.text,
          score: m.score,
          evidenceState: m.evidenceState,
          reviewStatus: m.reviewStatus,
        })),
        proceduralCount: result.proceduralCount,
        withheldCount: result.withheldCount,
        budget: result.budget,
        degraded: result.degraded,
        // Delivery receipt: the chat hook's sources merge upgrades it to
        // `delivered` as it lands on the assistant message.
        snapshot: result.snapshot,
      }
      return {
        text: result.systemPromptSection ?? "",
        handoff,
        ...(reported ? { sources } : {}),
      }
    },
  },
  {
    id: "continuity",
    cache: "turn",
    slot: "continuity",
    after: "recall",
    deadlineMs: RECALL_DEADLINE_MS,
    produce: async (ctx) => {
      const inputs = await memoryInputs(ctx)
      if (!inputs) return null
      const { deps, query, config, policy, reader, projectId, shareQueryEmbedding } = inputs
      const [{ evaluateProjectRecallGate, resolveProjectRecallBudget }, { memoryEngine }] =
        await Promise.all([import("@cognia/memory/retrieve"), import("./runtime/engine")])
      const gate = evaluateProjectRecallGate({
        userMessage: query,
        projectId,
        enableProjectContinuity: config.enableProjectContinuity,
        temporary: config.temporary,
      })
      // Claims live at workspace scope, so an agent that may not read that
      // scope may not read them: the same narrowing recall applies.
      if (!gate.allowed || !policy.canRecall || !policy.readableScopes.includes("workspace"))
        return null
      const personal = ctx.prior as RecallHandoff | undefined
      const { limit } = resolveProjectRecallBudget({
        personalLimit: personal?.limit ?? config.recallTokenBudget,
        personalUsed: personal?.used ?? config.recallTokenBudget,
        projectBudget: config.projectRecallTokenBudget,
      })
      const result = await memoryEngine.applyProjectContinuity({
        userMessage: query,
        reader,
        topK: config.projectRecallTopK,
        relevanceFloor: config.relevanceFloor,
        maxTokens: limit,
        enableQueryExpansion: config.enableQueryExpansion,
        recencyHalfLifeDays: config.decayHalfLifeDays,
        ...(shareQueryEmbedding ? { precomputedQueryEmbedding: [...ctx.query.embedding!] } : {}),
        deps,
      })
      if (result.systemPromptSection?.trim()) {
        const ids = result.claims.map((claim) => claim.id)
        await deps.markInjectedMemories?.(ids)
        noteMemoriesUsed(ids)
      }
      const reported = result.claims.length > 0 || result.degraded
      const sources: ProjectContinuitySources = {
        claims: result.claims,
        withheldCount: result.withheldCount,
        budget: result.budget,
        weak: result.weak,
        degraded: result.degraded,
      }
      return { text: result.systemPromptSection ?? "", ...(reported ? { sources } : {}) }
    },
  },
]
