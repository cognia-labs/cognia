/**
 * Real-wiring factory for idle memory maintenance. Reuses
 * `buildAutoExtractionDeps` for the shared consolidator, a utility LLM client
 * for episodic distillation, and `lib/db/memories` for eviction.
 *
 * Returns `null` when no LLM client is available (the maintenance pass is then
 * skipped). Split into its own module so `maintenance.ts` can lazy-import it.
 */

import type { ChatSession, AppSettings } from "@cognia/agent-config-types"
import { consolidationOpMemoryId, type ConsolidationOp } from "@cognia/memory/write"
import type { MemoryJob } from "@cognia/memory/types"
import type {
  MemoryConfig,
  MemoryContaminationState,
} from "@cognia/plugin-contract/types/memory/memory"
import type { MemoryMaintenanceDeps } from "./maintenance"

export async function buildEpisodicMaintenanceDeps(
  params: {
    job: Pick<MemoryJob, "id" | "sessionId">
    session: ChatSession | null | undefined
    appSettings: AppSettings | null | undefined
    /** Fences each canonical mutation in a source/claim transaction. */
    withCanonicalWrite: <T>(write: () => Promise<T>) => Promise<T>
    contaminationState: Extract<MemoryContaminationState, "clean" | "external-context">
    /** The role of each message being distilled, by id. */
    roleByMessageId: ReadonlyMap<string, string>
  },
  config: MemoryConfig
): Promise<MemoryMaintenanceDeps | null> {
  const { buildUtilityLlmClient } = await import("@/lib/ai/generation/utility-client")
  const client = buildUtilityLlmClient({
    session: params.session ?? null,
    appSettings: params.appSettings ?? null,
    featureId: "memory-episodic-distill",
  })
  if (!client) return null

  const [
    { buildAutoExtractionDeps },
    { distillEpisodes },
    memDb,
    { appendMemoryAuditEvent },
    { messageWitnesses, recordMemoryJobOutcome },
  ] = await Promise.all([
    import("@/lib/memory/write/run-memory-extraction"),
    import("@/lib/memory/write/run-episodic-distill"),
    import("@/lib/db/memories"),
    import("@/lib/db/memory-governance"),
    import("./record-memory-outcome"),
  ])

  const write = params.withCanonicalWrite
  const recordedMemoryIds = new Set<string>()
  const record = (operations: readonly ConsolidationOp[]) =>
    recordMemoryJobOutcome({
      job: params.job,
      operations,
      contaminationState: params.contaminationState,
      allowSensitiveTopics: config.allowSensitiveTopics,
      evidence: (operation) => {
        const ids = "candidate" in operation ? operation.candidate?.sourceMessageIds : undefined
        return messageWitnesses(
          (ids ?? []).map((id) => ({ id, role: params.roleByMessageId.get(id) ?? "" }))
        )
      },
      auditReason: "session_distillation",
      propagateErrors: true,
    })

  const auto = await buildAutoExtractionDeps(
    {
      session: params.session,
      appSettings: params.appSettings,
      withCanonicalWrite: write,
      recordCanonicalOperation: async (operation) => {
        await record([operation])
        const id = consolidationOpMemoryId(operation)
        if (id) recordedMemoryIds.add(id)
      },
    },
    config
  )
  if (!auto) return null

  return {
    distillDeps: {
      distill: (transcript) => distillEpisodes(transcript, client),
      consolidate: auto.consolidate,
    },
    decayDeps: {
      listActive: (scope, namespace) =>
        memDb.listMemories({ scope, status: "active", ...namespace, exactNamespace: true }),
      invalidate: (id) => write(() => memDb.invalidateMemory(id)),
    },
    // The writes above recorded themselves. What is left is an episode the
    // judge found already remembered: a second witness for it, not an edit.
    recordDistillation: async (operations) => {
      const pending = operations.filter(
        (operation) => !recordedMemoryIds.has(consolidationOpMemoryId(operation) ?? "")
      )
      if (pending.length > 0) await write(() => record(pending))
    },
    recordDecay: async ({ reason, memoryIds, sessionId: decaySessionId }) => {
      await write(async () => {
        for (const memoryId of memoryIds) {
          await appendMemoryAuditEvent({
            action: "invalidated",
            memoryId,
            sessionId: decaySessionId,
            reason,
          })
        }
      })
    },
  }
}
