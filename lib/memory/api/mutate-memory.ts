/**
 * Shared mutation path for external memory surfaces (plugin `ctx.memory`
 * update/forget, MCP `memory_update`/`memory_forget`, companion RPC).
 *
 * - `updateExternalMemory`: patch text / importance / tags / key on an existing
 *   row. Text patches are PII-gated (block-only) and bump `version`; the vector
 *   doc is re-upserted best-effort so semantic search stays in sync.
 * - `forgetExternalMemory`: soft-invalidate (the consolidation-path contract —
 *   hard deletes stay user-panel-only). No PII risk, so it only requires
 *   the caller's forget permission (also while disabled or temporary).
 *
 * Both go through `runMemoryMutation`: one Dexie transaction that replays an
 * `operationId` receipt, compares `expectedVersion`, re-verifies the row's
 * namespace against the read the caller based its request on, and commits the
 * patch + audit + receipt atomically. Long-running work (PII scan, policy
 * resolution, vector upsert) stays outside that transaction by construction.
 */

import { classifySensitiveMemoryTopic } from "@cognia/memory/control-plane/sensitive-topics"
import type { TrustedMemoryCaller } from "@cognia/memory/types/caller"
import { memoryRowWithinNamespaces } from "@cognia/memory/types/caller"
import { captureDatabaseScope } from "@/lib/db/schema"
import { clampImportance } from "./store-memory"
import { localUserCaller, resolveMemoryCaller } from "./caller"
import { hashContent } from "@/lib/project-knowledge/ingest/ingest-file"
import type {
  MutateExternalMemoryResult,
  UpdateExternalMemoryPatch,
} from "@cognia/plugin-contract/lib/memory/api/mutate-memory"
export type {
  MutateExternalMemoryResult,
  UpdateExternalMemoryPatch,
} from "@cognia/plugin-contract/lib/memory/api/mutate-memory"

export interface ExternalMutationContext {
  /**
   * Host-bound caller identity (`lib/memory/api/caller.ts`). Its
   * `policyCharacterId` / `sessionId` resolve the governing policy; its
   * `namespaces` set bounds which rows it may touch; its `principalId`
   * namespaces the idempotency ledger. Absent = an in-process caller acting
   * as the account owner (`local-user`), the pre-caller-contract behavior.
   */
  caller?: TrustedMemoryCaller
  /** Compare-and-swap guard: the row's `version` must still equal this. */
  expectedVersion?: number
  /**
   * Idempotency key, unique per caller principal. A replay with the same
   * request returns the recorded outcome; a replay with a DIFFERENT request
   * is refused (`idempotency_key_reused`).
   */
  operationId?: string
}

export async function updateExternalMemory(
  id: string,
  patch: UpdateExternalMemoryPatch,
  context: ExternalMutationContext = {}
): Promise<MutateExternalMemoryResult> {
  const text = patch.text?.trim()
  if (text === "") throw new Error("memory update: 'text' must be non-empty when provided")
  if (
    text === undefined &&
    patch.importance === undefined &&
    !patch.tags &&
    patch.key === undefined &&
    patch.pinned === undefined
  ) {
    throw new Error("memory update requires at least one field to change")
  }

  const scope = captureDatabaseScope()
  const [{ getSettings }, { resolveMemoryConfig }] = await Promise.all([
    import("@/lib/db/settings"),
    import("@cognia/plugin-contract/types/memory/memory"),
  ])
  scope.assertActive()
  const settings = await getSettings()
  scope.assertActive()
  const config = resolveMemoryConfig(settings?.memory)
  if (!config.enabled) return { ok: false, reason: "disabled" }
  if (config.temporary) return { ok: false, reason: "temporary" }

  if (text !== undefined) {
    const { hasNoLeakingPii } = await import("@cognia/redact")
    scope.assertActive()
    if (!hasNoLeakingPii(text)) return { ok: false, reason: "pii_blocked" }
  }

  const memDb = await import("@/lib/db/memories")
  scope.assertActive()
  const existing = await memDb.getMemory(id)
  scope.assertActive()
  // A revision snapshot is history, not a memory: it cannot be edited or
  // forgotten on its own (deleting its owner removes it).
  if (!existing || existing.revisionOf !== undefined) return { ok: false, reason: "not_found" }

  const caller = resolveMemoryCaller(context.caller ?? localUserCaller(), config)
  if (caller?.namespaces && !memoryRowWithinNamespaces(existing, caller.namespaces)) {
    return { ok: false, reason: "unauthorized_namespace" }
  }
  if (caller?.pairedReader !== undefined) {
    const { filterPairedMemories } = await import("@/lib/memory/runtime/build-deps")
    scope.assertActive()
    if ((await filterPairedMemories([existing], caller.pairedReader)).length === 0) {
      return { ok: false, reason: "policy_denied" }
    }
  }

  const { resolvePersistedAgentMemoryPolicy, scopeAllowedByAgentMemoryPolicy } =
    await import("@/lib/memory/agent-policy")
  scope.assertActive()
  const policy = await resolvePersistedAgentMemoryPolicy({
    config,
    characterId: caller?.policyCharacterId ?? existing.agentId ?? existing.characterId,
    sessionId: caller?.sessionId,
    projectId: caller?.policyProjectId,
  })
  scope.assertActive()
  if (!policy.canUpdate) return { ok: false, reason: "policy_denied" }
  if (!scopeAllowedByAgentMemoryPolicy(policy, "update", existing.scope)) {
    return { ok: false, reason: "scope_denied" }
  }
  if (policy.isolatedProjectId && existing.projectId !== policy.isolatedProjectId) {
    return { ok: false, reason: "scope_denied" }
  }

  const principalId = caller?.principalId ?? "local-user"
  const { runMemoryMutation, memoryOperationRequestHash } =
    await import("@/lib/db/memory-operations")
  scope.assertActive()
  const requestHash = context.operationId
    ? await memoryOperationRequestHash("update", {
        id,
        patch: {
          ...patch,
          text,
          ...(patch.importance !== undefined
            ? { importance: clampImportance(patch.importance) }
            : {}),
          ...(patch.tags ? { tags: patch.tags.map((t) => t.trim()).filter(Boolean) } : {}),
        },
      })
    : undefined
  scope.assertActive()
  const outcome = await runMemoryMutation({
    memoryId: id,
    seen: existing,
    expectedVersion: context.expectedVersion,
    ...(context.operationId && requestHash
      ? {
          operation: {
            principalId,
            operationId: context.operationId,
            // Hash the EFFECTIVE request, not the raw payload — `" x"`/`"x"`
            // and `importance: 42`/`99` apply identically, so they are the
            // same operation, not an `idempotency_key_reused` false positive.
            requestHash,
            kind: "update" as const,
          },
        }
      : {}),
    apply: (row) => {
      const contentChanged =
        text !== undefined ||
        patch.importance !== undefined ||
        patch.tags !== undefined ||
        patch.key !== undefined
      const reviewRequired =
        row.type === "procedural" &&
        ((text !== undefined && text !== row.text) ||
          (patch.key !== undefined && patch.key !== row.key))
      const audits: { action: "revised" | "pinned" | "unpinned"; reason: string }[] = []
      if (contentChanged)
        audits.push({
          action: "revised",
          reason: reviewRequired ? "external_procedural_edit_requires_review" : "external_update",
        })
      if (patch.pinned !== undefined && patch.pinned !== row.pinned) {
        audits.push({ action: patch.pinned ? "pinned" : "unpinned", reason: "external_update" })
      }
      const isPairedMember = caller.pairedReader === "member"
      const memberSensitiveTopic =
        isPairedMember && text !== undefined ? classifySensitiveMemoryTopic(text) : undefined
      const memberQuarantineSensitive = Boolean(
        memberSensitiveTopic?.sensitive && !config.allowSensitiveTopics
      )
      return {
        ...(reviewRequired ? { reviewRequired: true } : {}),
        patch: {
          ...(reviewRequired ? { reviewStatus: "pending_instruction" as const } : {}),
          ...(memberSensitiveTopic?.sensitive ? { sensitivity: "sensitive" as const } : {}),
          ...(memberQuarantineSensitive ? { trustState: "quarantined" as const } : {}),
          ...(isPairedMember ? { contaminationState: "external-context" as const } : {}),
          ...(text !== undefined ? { text } : {}),
          ...(patch.importance !== undefined
            ? { importance: clampImportance(patch.importance) }
            : {}),
          ...(patch.tags ? { tags: patch.tags.map((t) => t.trim()).filter(Boolean) } : {}),
          ...(patch.key !== undefined ? { key: patch.key } : {}),
          ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
        },
        audits,
      }
    },
  })
  if (!outcome.ok) {
    return {
      ok: false,
      reason: outcome.reason,
      ...(outcome.currentVersion !== undefined ? { currentVersion: outcome.currentVersion } : {}),
    }
  }

  // Keep the vector doc in sync with a text change — best-effort, the Dexie
  // update is authoritative and BM25 recall works without the vector.
  if (text !== undefined && existing.vectorDocId) {
    try {
      const { tryBuildMemoryVectorSink } = await import("@/lib/memory/runtime/build-deps")
      const sink = await tryBuildMemoryVectorSink(config)
      if (sink) {
        await sink.upsert(existing.vectorDocId, text)
        if (scope.isActive()) {
          const { updateMemory } = await import("@/lib/db/memories")
          if (scope.isActive()) {
            await updateMemory(id, {
              vectorDocId: existing.vectorDocId,
              vectorTextHash: hashContent(text),
            })
          }
        }
      }
    } catch {
      // ignore — keep the Dexie update
      if (scope.isActive()) {
        const { noteMemoryVectorFailure } = await import("@/lib/memory/lifecycle/enqueue-reconcile")
        if (scope.isActive()) noteMemoryVectorFailure()
      }
    }
  }
  return {
    ok: true,
    version: outcome.version,
    ...(outcome.reviewRequired ? { reviewRequired: true } : {}),
  }
}

export async function forgetExternalMemory(
  id: string,
  context: ExternalMutationContext = {}
): Promise<MutateExternalMemoryResult> {
  const scope = captureDatabaseScope()
  const [{ getSettings }, { resolveMemoryConfig }] = await Promise.all([
    import("@/lib/db/settings"),
    import("@cognia/plugin-contract/types/memory/memory"),
  ])
  scope.assertActive()
  const settings = await getSettings()
  scope.assertActive()
  const config = resolveMemoryConfig(settings?.memory)
  const memDb = await import("@/lib/db/memories")
  scope.assertActive()
  const existing = await memDb.getMemory(id)
  scope.assertActive()
  // A revision snapshot is history, not a memory: it cannot be edited or
  // forgotten on its own (deleting its owner removes it).
  if (!existing || existing.revisionOf !== undefined) return { ok: false, reason: "not_found" }

  const caller = resolveMemoryCaller(context.caller ?? localUserCaller(), config)
  if (caller?.namespaces && !memoryRowWithinNamespaces(existing, caller.namespaces)) {
    return { ok: false, reason: "unauthorized_namespace" }
  }
  if (caller?.pairedReader !== undefined) {
    const { filterPairedMemories } = await import("@/lib/memory/runtime/build-deps")
    scope.assertActive()
    if ((await filterPairedMemories([existing], caller.pairedReader)).length === 0) {
      return { ok: false, reason: "policy_denied" }
    }
  }

  const { resolvePersistedAgentMemoryPolicy, scopeAllowedByAgentMemoryPolicy } =
    await import("@/lib/memory/agent-policy")
  scope.assertActive()
  const policy = await resolvePersistedAgentMemoryPolicy({
    config,
    characterId: caller?.policyCharacterId ?? existing.agentId ?? existing.characterId,
    sessionId: caller?.sessionId,
    projectId: caller?.policyProjectId,
  })
  scope.assertActive()
  if (!policy.canForget) return { ok: false, reason: "policy_denied" }
  if (!scopeAllowedByAgentMemoryPolicy(policy, "forget", existing.scope)) {
    return { ok: false, reason: "scope_denied" }
  }
  if (policy.isolatedProjectId && existing.projectId !== policy.isolatedProjectId) {
    return { ok: false, reason: "scope_denied" }
  }

  const principalId = caller?.principalId ?? "local-user"
  const { runMemoryMutation, memoryOperationRequestHash } =
    await import("@/lib/db/memory-operations")
  scope.assertActive()
  const requestHash = context.operationId
    ? await memoryOperationRequestHash("forget", { id })
    : undefined
  scope.assertActive()
  const outcome = await runMemoryMutation({
    memoryId: id,
    seen: existing,
    expectedVersion: context.expectedVersion,
    ...(context.operationId && requestHash
      ? {
          operation: {
            principalId,
            operationId: context.operationId,
            requestHash,
            kind: "forget" as const,
          },
        }
      : {}),
    apply: (row) => {
      if (row.status === "invalidated") {
        // Already forgotten — the mutation is a no-op but still applied, so
        // the receipt records the settled state.
        return { patch: {}, audits: [] }
      }
      return {
        patch: { status: "invalidated" as const, invalidatedAt: Date.now() },
        audits: [{ action: "invalidated" as const, reason: "external_forget" }],
      }
    },
  })
  if (!outcome.ok) {
    return {
      ok: false,
      reason: outcome.reason,
      ...(outcome.currentVersion !== undefined ? { currentVersion: outcome.currentVersion } : {}),
    }
  }

  if (existing.vectorDocId) {
    try {
      const { tryBuildMemoryVectorSink } = await import("@/lib/memory/runtime/build-deps")
      const sink = await tryBuildMemoryVectorSink({ ...config, enabled: true, temporary: false })
      if (sink) await sink.delete([existing.vectorDocId])
      else if (scope.isActive()) {
        const { noteMemoryVectorFailure } = await import("@/lib/memory/lifecycle/enqueue-reconcile")
        if (scope.isActive()) noteMemoryVectorFailure()
      }
    } catch {
      // Canonical invalidation is authoritative; vector cleanup is best-effort.
      if (scope.isActive()) {
        const { noteMemoryVectorFailure } = await import("@/lib/memory/lifecycle/enqueue-reconcile")
        if (scope.isActive()) noteMemoryVectorFailure()
      }
    }
  }
  return { ok: true, version: outcome.version }
}
