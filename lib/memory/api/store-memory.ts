/**
 * Shared deliberate-write path for the long-term memory store — the single
 * implementation behind every non-conversational write surface: the workflow
 * `action.memory.store` node, the plugin `ctx.memory.store` API, the MCP
 * bridge `memory_store` tool, and the companion RPC `memory_store` command.
 *
 * Mirrors the `/remember` explicit-capture contract: the text IS the memory
 * (no extraction LLM), but it still flows through the SAME consolidator so it
 * dedupes / updates / supersedes instead of blindly piling up. When no utility
 * LLM client is available it degrades to a direct Dexie insert + best-effort
 * vector upsert (`consolidated: false`) — the memory is never silently dropped.
 *
 * Trust model (ADR-0069):
 *   - `procedural` requires `user`/`explicit` provenance — API surfaces and
 *     automated workflows may not silently rewrite agent behavior.
 *   - The PII gate is mandatory. External surfaces get "block" only (they
 *     cannot consent to redaction on the user's behalf); the workflow node
 *     additionally supports "redact".
 *   - Policy blocks (disabled / temporary / PII) return a structured result;
 *     caller programming errors (empty text, bad scope combo, untrusted
 *     procedural) throw.
 */

import type {
  MemoryProvenance,
  MemoryReviewStatus,
  MemoryScope,
  MemorySensitivity,
  MemorySourceChannel,
  MemoryTrustState,
  MemoryType,
  ProjectMemoryKind,
} from "@cognia/plugin-contract/types/memory/memory"
import {
  classifySensitiveMemoryTopic,
  consolidationCorroboratedId,
  consolidationOpMemoryId,
  type ConsolidationOp,
} from "@cognia/memory/write"
import { memoryRowWithinNamespaces, type TrustedMemoryCaller } from "@cognia/memory/types"
import { captureDatabaseScope, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import { localUserCaller, resolveMemoryCaller } from "./caller"
import type { MemoryCreateInput } from "@/lib/db/memories"
import type { MemoryWriteOrigin } from "@/lib/memory/memory-event-bus"
import { withConsolidationTarget } from "@/lib/memory/write/guarded-consolidation-write"
import type {
  StoreExternalMemoryInput,
  StoreMemoryCoreResult,
} from "@cognia/plugin-contract/lib/memory/api/store-memory"
export type {
  StoreExternalMemoryInput,
  StoreMemoryCoreResult,
} from "@cognia/plugin-contract/lib/memory/api/store-memory"

export interface MemoryAttribution {
  channel: MemorySourceChannel
  /** Set when `channel === "plugin"`. */
  pluginId?: string
}

export interface StoreMemoryCoreInput {
  text: string
  scope?: MemoryScope
  /** Required when `scope === "character"`. */
  characterId?: string
  projectId?: string
  agentId?: string
  branch?: string
  pathPattern?: string
  type?: MemoryType
  /** Stable key for procedural dedupe / "always X" overrides. */
  key?: string
  /** 1..10, clamped (default 7 — /remember's explicit-capture weight). */
  importance?: number
  tags?: string[]
  provenance: MemoryProvenance
  /** Optional governance overrides (e.g. conservative quarantine on bundle import). */
  reviewStatus?: MemoryReviewStatus
  trustState?: MemoryTrustState
  sensitivity?: MemorySensitivity
  /**
   * Store exactly this row, without asking the consolidator: the user already
   * compared it with what is stored (a reviewed import).
   */
  exactRow?: {
    id: string
    projectMemoryKind?: ProjectMemoryKind
    observedAt?: number
    archived?: boolean
    conflictWithIds?: string[]
  }
  /** PII gate mode; external surfaces must use "block". */
  piiGate?: "block" | "redact"
  source?: { sessionId?: string; messageId?: string }
  attribution?: MemoryAttribution
  /** Agent whose CRUD/scope policy governs this write. */
  policyCharacterId?: string
  /**
   * Host-bound session for policy resolution. Kept separate from
   * `source.sessionId`: `source` is provenance (which conversation produced
   * the fact), this is the session whose memory toggles the caller is bound
   * to — external callers must not choose it themselves.
   *
   * `null` means "no session binding, explicitly": without it, an absent
   * value falls back to `source.sessionId`, which would let a request pick
   * the session whose toggles govern the write.
   */
  policySessionId?: string | null
  /**
   * Why the caller chose this scope, from `resolveMemoryWriteTarget`. Persisted
   * so the inspector can explain a narrowed scope. Callers that already know
   * their exact target (workflow node, plugin, MCP, RPC) leave it unset.
   */
  scopeRationale?: string
  /**
   * Host-bound caller identity (`lib/memory/api/caller.ts`). When present, its
   * `policyCharacterId` / `sessionId` govern policy resolution and a
   * `namespaces` set constrains which namespace the write may land in —
   * request fields can only narrow, never grant. Absent on in-process callers
   * acting as the account owner (slash command, /remember).
   */
  caller?: TrustedMemoryCaller
  /** The workflow run behind this write, for `trigger.memory.written`'s loop guard. */
  writeOrigin?: MemoryWriteOrigin
  /** Originating database partition/epoch scope, captured at command entry. */
  databaseScope?: DatabaseScopeSnapshot
  /** Composite `${principalId}:${operationId}` stamped on audit rows for crash recovery. */
  operationKey?: string
  /** Optional transactional envelope committing canonical Dexie writes and receipt together. */
  withCanonicalCommit?: <T>(apply: () => Promise<T>) => Promise<T>
  /** Invoked inside the canonical Dexie transaction once the outcome is known. */
  onCanonicalApplied?: (outcome: {
    stored: boolean
    consolidated: boolean
    memoryId?: string
    applied: ConsolidationOp["op"][]
    piiRedacted?: boolean
  }) => Promise<void>
}

export function clampImportance(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 7
  return Math.min(10, Math.max(1, Math.round(value)))
}

function exactRowFields(exact: StoreMemoryCoreInput["exactRow"]): Partial<MemoryCreateInput> {
  if (!exact) return {}
  return {
    id: exact.id,
    ...(exact.projectMemoryKind ? { projectMemoryKind: exact.projectMemoryKind } : {}),
    ...(exact.observedAt !== undefined ? { observedAt: exact.observedAt } : {}),
    ...(exact.archived ? { status: "invalidated", invalidatedAt: Date.now() } : {}),
    ...(exact.conflictWithIds?.length
      ? { reviewStatus: "conflict", conflictWithIds: exact.conflictWithIds }
      : {}),
  }
}

/** Only this failure proves that retrying cannot duplicate a canonical write. */
export class MemoryPreWriteError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = "MemoryPreWriteError"
  }
}

export async function storeMemoryCore(input: StoreMemoryCoreInput): Promise<StoreMemoryCoreResult> {
  let writeStarted = false
  try {
    return await applyStoreMemory(input, () => {
      writeStarted = true
    })
  } catch (error) {
    // A consolidator may commit one candidate before a later step throws.
    // Never infer rollback from its rejection (or from a direct insert's).
    if (!writeStarted) throw new MemoryPreWriteError(error)
    throw error
  }
}

async function applyStoreMemory(
  input: StoreMemoryCoreInput,
  beforeWrite: () => void
): Promise<StoreMemoryCoreResult> {
  const dbScope = input.databaseScope ?? captureDatabaseScope()
  dbScope.assertActive()
  const rawText = input.text.trim()
  if (!rawText) throw new Error("memory store requires a non-empty 'text'")
  const scope = input.scope ?? "global"
  if (scope === "character" && !input.characterId) {
    throw new Error("memory store: 'characterId' is required when scope is 'character'")
  }
  if (scope === "workspace" && !input.projectId) {
    throw new Error("memory store: 'projectId' is required when scope is 'workspace'")
  }
  if (scope === "agent" && !input.agentId) {
    throw new Error("memory store: 'agentId' is required when scope is 'agent'")
  }
  const type: MemoryType = input.type ?? "semantic"
  if (type === "procedural" && input.provenance !== "user" && input.provenance !== "explicit") {
    throw new Error(
      "memory store: procedural memories require user/explicit provenance — " +
        "API surfaces and automated workflows may not silently rewrite agent behavior."
    )
  }

  const [{ getSettings }, { resolveMemoryConfig }] = await Promise.all([
    import("@/lib/db/settings"),
    import("@cognia/plugin-contract/types/memory/memory"),
  ])
  const settings = await getSettings()
  dbScope.assertActive()
  const config = resolveMemoryConfig(settings?.memory)
  const caller = resolveMemoryCaller(input.caller ?? localUserCaller(), config)
  if (type === "procedural" && caller.pairedReader === "member") {
    return { ok: false, reason: "policy_denied" }
  }
  // A bound caller constrains the write's namespace — request fields narrow
  // the caller's authorization set, they can never widen it.
  if (
    caller.namespaces &&
    !memoryRowWithinNamespaces(
      {
        scope,
        projectId: input.projectId,
        characterId: input.characterId,
        agentId: input.agentId,
      },
      caller.namespaces
    )
  ) {
    return { ok: false, reason: "unauthorized_namespace" }
  }

  if (!config.enabled) return { ok: false, reason: "disabled" }
  if (config.temporary) return { ok: false, reason: "temporary" }
  const { resolvePersistedAgentMemoryPolicy, scopeAllowedByAgentMemoryPolicy } =
    await import("@/lib/memory/agent-policy")
  dbScope.assertActive()
  const policy = await resolvePersistedAgentMemoryPolicy({
    config,
    // The governing Agent comes from the caller binding first — a request's
    // `agentId`/`characterId` namespace fields are only the fallback for
    // unbound in-process callers.
    characterId:
      input.caller?.policyCharacterId ??
      input.policyCharacterId ??
      input.agentId ??
      input.characterId,
    // Session binding precedence: an explicit `null` suppresses; a bound
    // caller contributes ONLY its own sessionId — when it has none, the
    // request's `source.sessionId` (caller-chosen provenance) must NOT leak
    // in as the policy session. Only caller-less in-process writes inherit
    // provenance, matching the pre-binding behavior.
    sessionId:
      input.policySessionId === null
        ? undefined
        : input.caller
          ? (input.caller.sessionId ?? undefined)
          : (input.policySessionId ?? input.source?.sessionId),
    projectId: input.caller?.policyProjectId,
  })
  dbScope.assertActive()
  if (!policy.canCreate) return { ok: false, reason: "policy_denied" }
  if (!scopeAllowedByAgentMemoryPolicy(policy, "create", scope)) {
    return { ok: false, reason: "scope_denied" }
  }
  if (policy.isolatedProjectId && input.projectId !== policy.isolatedProjectId) {
    return { ok: false, reason: "scope_denied" }
  }

  // PII gate — mandatory on the write path (memory text persists durably).
  const { hasNoLeakingPii, redactText } = await import("@cognia/redact")
  // Audit the block so the settings pane can report "N writes withheld".
  // Content-free by construction: only the provenance and the reason, never the
  // text that tripped the gate. Fires only on a block, so this is not a hot path.
  const auditPiiBlock = async () => {
    if (!dbScope.isActive()) return
    const { appendMemoryAuditEvent } = await import("@/lib/db/memory-governance")
    if (!dbScope.isActive()) return
    await appendMemoryAuditEvent({
      action: "learn-denied",
      sessionId: input.source?.sessionId,
      reason: "pii_blocked",
      metadata: { provenance: input.provenance, type },
    }).catch(() => undefined)
  }
  let text = rawText
  let piiRedacted = false
  if ((input.piiGate ?? "block") === "block") {
    if (!hasNoLeakingPii(rawText)) {
      await auditPiiBlock()
      return { ok: false, reason: "pii_blocked" }
    }
  } else {
    const result = redactText(rawText)
    text = result.redacted
    piiRedacted = Object.keys(result.map).length > 0
    if (!hasNoLeakingPii(text)) {
      await auditPiiBlock()
      return { ok: false, reason: "pii_blocked" }
    }
  }

  const tags = (input.tags ?? []).map((t) => t.trim()).filter(Boolean)
  const topic = classifySensitiveMemoryTopic(text)
  const quarantineSensitive =
    input.provenance !== "explicit" && topic.sensitive && !config.allowSensitiveTopics
  const effectiveSensitivity: MemorySensitivity =
    input.sensitivity ?? (topic.sensitive ? "sensitive" : "normal")
  const effectiveTrustState: MemoryTrustState | undefined =
    input.trustState ?? (quarantineSensitive ? "quarantined" : undefined)
  const defaultReviewStatus: MemoryReviewStatus =
    input.reviewStatus ?? (input.provenance === "explicit" ? "verified" : "unreviewed")
  const candidate = {
    type,
    text,
    importance: clampImportance(input.importance),
    ...(input.key ? { key: input.key } : {}),
  }
  const characterId = scope === "character" ? input.characterId : undefined
  const projectId = input.projectId
  const agentId = scope === "agent" ? input.agentId : undefined
  const expectedNamespace = {
    scope,
    characterId,
    projectId,
    agentId,
    branch: input.branch,
    pathPattern: input.pathPattern,
  }

  // Preferred path: the shared consolidator (dedupe / ADD / UPDATE / DELETE).
  // Hoist `memory-governance` outside any Dexie `"rw"` transaction so we never
  // await a dynamic `import()` while a transaction is active (#01).
  const [{ buildAutoExtractionDeps }, governance] = await Promise.all([
    import("@/lib/memory/write/run-memory-extraction"),
    import("@/lib/db/memory-governance"),
  ])
  dbScope.assertActive()
  const runCommit = <T>(apply: () => Promise<T>): Promise<T> => {
    dbScope.assertActive()
    const base = input.withCanonicalCommit ?? (<U>(fn: () => Promise<U>) => fn())
    return base(async () => {
      dbScope.assertActive()
      return apply()
    })
  }
  const auditMetadata = {
    ...(input.operationKey ? { operationKey: input.operationKey, consolidated: true } : {}),
    ...(piiRedacted ? { piiRedacted: true } : {}),
  }
  let canonicalReceiptWritten = false
  const deps = input.exactRow
    ? undefined
    : await buildAutoExtractionDeps(
        {
          session: null,
          appSettings: settings,
          databaseScope: dbScope,
          writeOrigin: input.writeOrigin,
          ...(input.withCanonicalCommit
            ? {
                withCanonicalWrite: (write) => runCommit(write),
                recordCanonicalOperation: async (op) => {
                  dbScope.assertActive()
                  const id = consolidationOpMemoryId(op)
                  if (!id) return
                  if (Object.keys(postAddPatch).length > 0 && op.op === "ADD") {
                    dbScope.assertActive()
                    await memDb.updateMemory(id, postAddPatch)
                  }
                  dbScope.assertActive()
                  await memDb.updateMemory(id, {
                    evidenceState: "supported",
                    reviewStatus: op.op === "CONFLICT" ? "conflict" : defaultReviewStatus,
                    contaminationState:
                      input.provenance === "external" ? "external-context" : "clean",
                    sensitivity: effectiveSensitivity,
                    ...(effectiveTrustState ? { trustState: effectiveTrustState } : {}),
                  })
                  dbScope.assertActive()
                  await governance.createMemoryEvidence({
                    memoryId: id,
                    kind: input.provenance === "external" ? "external" : "manual",
                    sourceId:
                      input.source?.messageId ??
                      input.source?.sessionId ??
                      input.attribution?.pluginId ??
                      input.attribution?.channel ??
                      `manual:${id}`,
                    sessionId: input.source?.sessionId,
                    messageId: input.source?.messageId,
                    contaminationState:
                      input.provenance === "external" ? "external-context" : "clean",
                    reviewed: input.provenance === "explicit",
                  })
                  dbScope.assertActive()
                  await governance.appendMemoryAuditEvent({
                    action:
                      op.op === "CONFLICT"
                        ? "conflict"
                        : op.op === "UPDATE"
                          ? "revised"
                          : "created",
                    memoryId: id,
                    sessionId: input.source?.sessionId,
                    reason:
                      op.op === "CONFLICT" ? (op.reason ?? input.provenance) : input.provenance,
                    ...(Object.keys(auditMetadata).length > 0 ? { metadata: auditMetadata } : {}),
                  })
                  dbScope.assertActive()
                  await input.onCanonicalApplied?.({
                    stored: true,
                    consolidated: true,
                    memoryId: op.op === "ADD" || op.op === "CONFLICT" ? id : undefined,
                    applied: [op.op],
                    ...(piiRedacted ? { piiRedacted: true } : {}),
                  })
                  canonicalReceiptWritten = true
                },
              }
            : {}),
        },
        config
      )
  const memDb = await import("@/lib/db/memories")
  const postAddPatch = {
    ...(tags.length > 0 ? { tags } : {}),
    ...(input.scopeRationale ? { scopeRationale: input.scopeRationale } : {}),
  }
  dbScope.assertActive()
  if (deps) {
    beforeWrite()
    const { applied } = await deps.consolidate({
      permissions: {
        canUpdate: policy.canUpdate,
        canForget: policy.canForget,
        scopeAllowed: (operation, targetScope) =>
          scopeAllowedByAgentMemoryPolicy(policy, operation, targetScope),
      },
      candidates: [candidate],
      scope,
      characterId,
      projectId,
      agentId,
      branch: input.branch,
      pathPattern: input.pathPattern,
      provenance: input.provenance,
      source: input.source,
      attribution: input.attribution,
    })
    if (!canonicalReceiptWritten && Object.keys(postAddPatch).length > 0 && dbScope.isActive()) {
      for (const op of applied) {
        if (op.op === "ADD" && op.memory?.id) {
          try {
            await withConsolidationTarget(
              op.memory.id,
              { expected: expectedNamespace },
              "update",
              async () => {
                await memDb.updateMemory(op.memory.id, postAddPatch)
              },
              dbScope
            )
          } catch {
            // Best-effort, the memory row itself already landed.
          }
        }
      }
    }
    const added = applied.find(
      (op): op is Extract<ConsolidationOp, { op: "ADD" | "CONFLICT" }> =>
        op.op === "ADD" || op.op === "CONFLICT"
    )
    const memoryId = added?.memory?.id
    const governedIds = applied.flatMap((op) => {
      const id = consolidationOpMemoryId(op)
      return id ? [id] : []
    })
    if (!canonicalReceiptWritten && governedIds.length > 0 && dbScope.isActive()) {
      try {
        for (const id of governedIds) {
          dbScope.assertActive()
          // Consolidation committed before vector I/O. A later relocation must
          // also fence these follow-up patches to the original target.
          await withConsolidationTarget(
            id,
            {
              expected: expectedNamespace,
              ...(applied.some((op) => op.op === "UPDATE" && op.targetId === id)
                ? {
                    permissions: {
                      canUpdate: policy.canUpdate,
                      canForget: policy.canForget,
                      scopeAllowed: (operation, targetScope) =>
                        scopeAllowedByAgentMemoryPolicy(policy, operation, targetScope),
                    },
                  }
                : {}),
            },
            "update",
            async () => {
              dbScope.assertActive()
              await memDb.updateMemory(id, {
                evidenceState: "supported",
                reviewStatus: applied.some((op) => op.op === "CONFLICT" && op.memory.id === id)
                  ? "conflict"
                  : defaultReviewStatus,
                contaminationState: input.provenance === "external" ? "external-context" : "clean",
                sensitivity: effectiveSensitivity,
                ...(effectiveTrustState ? { trustState: effectiveTrustState } : {}),
              })
              dbScope.assertActive()
              await governance.createMemoryEvidence({
                memoryId: id,
                kind: input.provenance === "external" ? "external" : "manual",
                sourceId:
                  input.source?.messageId ??
                  input.source?.sessionId ??
                  input.attribution?.pluginId ??
                  input.attribution?.channel ??
                  `manual:${id}`,
                sessionId: input.source?.sessionId,
                messageId: input.source?.messageId,
                contaminationState: input.provenance === "external" ? "external-context" : "clean",
                reviewed: input.provenance === "explicit",
              })
              dbScope.assertActive()
              await governance.appendMemoryAuditEvent({
                action: applied.some((op) => op.op === "CONFLICT" && op.memory.id === id)
                  ? "conflict"
                  : applied.some((op) => op.op === "UPDATE" && op.targetId === id)
                    ? "revised"
                    : "created",
                memoryId: id,
                sessionId: input.source?.sessionId,
                reason:
                  applied.find(
                    (op): op is Extract<ConsolidationOp, { op: "CONFLICT" }> =>
                      op.op === "CONFLICT" && op.memory.id === id
                  )?.reason ?? input.provenance,
                ...(Object.keys(auditMetadata).length > 0 ? { metadata: auditMetadata } : {}),
              })
            },
            dbScope
          )
        }
      } catch {
        // The canonical memory already landed; governance persistence retries separately.
      }
    }
    // A deliberate capture of something already remembered is a new witness
    // for that memory (belief strength), not an edit of it.
    const corroboratedIds = applied.flatMap((op) => {
      const id = consolidationCorroboratedId(op)
      return id ? [id] : []
    })
    if (corroboratedIds.length > 0 && dbScope.isActive()) {
      // Load outside the Dexie transaction so we never await a non-Dexie
      // dynamic import inside an active `rw` transaction.
      const { recordMemoryCorroboration } =
        await import("@/lib/memory/lifecycle/record-memory-outcome")
      dbScope.assertActive()
      await runCommit(async () => {
        for (const id of corroboratedIds) {
          dbScope.assertActive()
          await recordMemoryCorroboration({
            memoryId: id,
            sessionId: input.source?.sessionId,
            contaminationState: input.provenance === "external" ? "external-context" : "clean",
            evidence: [
              {
                kind: input.provenance === "external" ? "external" : "manual",
                sourceId:
                  input.source?.messageId ??
                  input.source?.sessionId ??
                  input.attribution?.pluginId ??
                  input.attribution?.channel ??
                  `manual:${id}`,
              },
            ],
          })
        }
      })
    }
    return {
      ok: true,
      stored: applied.some((op) => op.op !== "NOOP"),
      consolidated: true,
      ...(memoryId ? { memoryId } : {}),
      applied: applied.map((op) => op.op),
      ...(piiRedacted ? { piiRedacted: true } : {}),
    }
  }

  // Direct insert (BM25-findable) + best-effort vector upsert: the row is wanted
  // exactly as given, or no utility LLM client can judge it. In the second case
  // the fact still lands; only dedupe is skipped.
  const [{ tryBuildMemoryVectorSink }, { syncMemoryVector }] = await Promise.all([
    import("@/lib/memory/runtime/build-deps"),
    import("@/lib/memory/runtime/vector-publication"),
  ])
  dbScope.assertActive()
  let degradedCommitted = false
  const applyDegradedGovernance = async (created: { id: string }) => {
    dbScope.assertActive()
    await input.onCanonicalApplied?.({
      stored: true,
      consolidated: false,
      memoryId: created.id,
      applied: ["ADD"],
      ...(piiRedacted ? { piiRedacted: true } : {}),
    })
    dbScope.assertActive()
    await governance.createMemoryEvidence({
      memoryId: created.id,
      kind: input.provenance === "external" ? "external" : "manual",
      sourceId:
        input.source?.messageId ??
        input.source?.sessionId ??
        input.attribution?.pluginId ??
        input.attribution?.channel ??
        `manual:${created.id}`,
      sessionId: input.source?.sessionId,
      messageId: input.source?.messageId,
      contaminationState: input.provenance === "external" ? "external-context" : "clean",
      reviewed: input.provenance === "explicit",
    })
    const degradedAuditMeta = {
      ...(input.operationKey ? { operationKey: input.operationKey, consolidated: false } : {}),
      ...(piiRedacted ? { piiRedacted: true } : {}),
    }
    dbScope.assertActive()
    await governance.appendMemoryAuditEvent({
      action: "created",
      memoryId: created.id,
      sessionId: input.source?.sessionId,
      reason: input.provenance,
      ...(Object.keys(degradedAuditMeta).length > 0 ? { metadata: degradedAuditMeta } : {}),
    })
    degradedCommitted = true
  }
  const createDraft = {
    scope,
    characterId,
    projectId,
    agentId,
    branch: input.branch,
    pathPattern: input.pathPattern,
    type,
    text,
    importance: candidate.importance,
    key: input.key,
    tags,
    provenance: input.provenance,
    sourceSessionId: input.source?.sessionId,
    sourceMessageId: input.source?.messageId,
    sourceChannel: input.attribution?.channel,
    sourcePluginId: input.attribution?.pluginId,
    evidenceState: "supported" as const,
    reviewStatus: defaultReviewStatus,
    contaminationState:
      input.provenance === "external" ? ("external-context" as const) : ("clean" as const),
    sensitivity: effectiveSensitivity,
    ...(effectiveTrustState ? { trustState: effectiveTrustState } : {}),
    ...(input.scopeRationale ? { scopeRationale: input.scopeRationale } : {}),
    ...(input.writeOrigin ? { writeOrigin: input.writeOrigin } : {}),
    ...exactRowFields(input.exactRow),
  }
  beforeWrite()
  const row = input.withCanonicalCommit
    ? await memDb.createMemory(createDraft, async (created) => {
        await runCommit(() => applyDegradedGovernance(created))
      })
    : await memDb.createMemory(createDraft)
  if (!degradedCommitted) {
    await runCommit(() => applyDegradedGovernance(row))
  }
  if (!input.exactRow?.archived && dbScope.isActive()) {
    await syncMemoryVector({
      memory: row,
      sink: await tryBuildMemoryVectorSink(config),
      isActive: dbScope.isActive,
    })
  }
  return {
    ok: true,
    stored: true,
    consolidated: false,
    memoryId: row.id,
    applied: ["ADD"],
    ...(piiRedacted ? { piiRedacted: true } : {}),
  }
}

/**
 * The external-surface wrapper: provenance `external`, block-only PII gate,
 * semantic/episodic only. Used by the plugin API, MCP handler, and RPC bridge.
 *
 * `caller` is the host-bound identity (`lib/memory/api/caller.ts`): its
 * `policyCharacterId` / `sessionId` govern policy resolution, and when it
 * carries a `namespaces` set the target namespace must sit inside it — a
 * request can never write a memory into a namespace the caller was not
 * authorized for.
 */
export interface StoreExternalMemoryOptions {
  /** Originating account database scope captured before the first await. */
  databaseScope?: DatabaseScopeSnapshot
}

export async function storeExternalMemory(
  input: StoreExternalMemoryInput,
  attribution: MemoryAttribution,
  caller?: TrustedMemoryCaller,
  options?: StoreExternalMemoryOptions
): Promise<StoreMemoryCoreResult> {
  const dbScope = options?.databaseScope ?? captureDatabaseScope()
  dbScope.assertActive()
  if ((input.type as MemoryType | undefined) === "procedural") {
    throw new Error("memory store: external surfaces may not create procedural memories.")
  }
  const [{ getSettings }, { resolveMemoryConfig }] = await Promise.all([
    import("@/lib/db/settings"),
    import("@cognia/plugin-contract/types/memory/memory"),
  ])
  dbScope.assertActive()
  const settings = await getSettings()
  dbScope.assertActive()
  caller = resolveMemoryCaller(caller ?? localUserCaller(), resolveMemoryConfig(settings?.memory))
  if (
    caller?.namespaces &&
    !memoryRowWithinNamespaces(
      {
        scope: input.scope ?? "global",
        projectId: input.projectId,
        characterId: input.characterId,
        agentId: input.agentId,
      },
      caller.namespaces
    )
  ) {
    return { ok: false, reason: "unauthorized_namespace" }
  }

  // Idempotent replay + mutual exclusion: the create cannot share
  // `runMemoryMutation`'s transaction (the consolidator runs async work), so
  // the operation key is RESERVED before executing — a concurrent identical
  // call observes `in_flight` and waits for our receipt instead of running a
  // second consolidation. A recorded receipt replays; a conflicting one
  // refuses.
  const principalId = caller?.principalId ?? "local-user"
  const operationId = input.operationId
  const operationKey = operationId ? `${principalId}:${operationId}` : undefined
  const ledger = operationId ? await import("@/lib/db/memory-operations") : undefined
  dbScope.assertActive()
  let requestHash: string | undefined
  if (operationId && ledger) {
    const { operationId: _operationId, ...request } = input
    // Hash the EFFECTIVE request, not the raw payload — the core trims text
    // and tags and clamps importance before apply, so requests differing only
    // in those normalizations are the same operation, not a conflict.
    requestHash = await ledger.memoryOperationRequestHash("store", {
      ...request,
      text: request.text.trim(),
      importance: clampImportance(request.importance),
      ...(request.tags ? { tags: request.tags.map((t) => t.trim()).filter(Boolean) } : {}),
    })
    dbScope.assertActive()
    // Replay the receipt's RECORDED outcome, not a generic success shape — a
    // first call that degraded to a direct insert must still answer
    // `consolidated: false` on the retry.
    const replay = (receipt: {
      memoryId: string
      resultConsolidated?: boolean
      resultStored?: boolean
      resultApplied?: string[]
    }) => ({
      ok: true as const,
      stored: receipt.resultStored ?? true,
      consolidated: receipt.resultConsolidated ?? true,
      ...(receipt.memoryId ? { memoryId: receipt.memoryId } : {}),
      applied: (receipt.resultApplied ?? []) as ConsolidationOp["op"][],
    })
    const binding = {
      principalId,
      operationId,
      requestHash,
      kind: "store" as const,
    }
    let reservation = await ledger.reserveMemoryOperation(binding)
    dbScope.assertActive()
    if (reservation.state === "in_flight") {
      const settled = await ledger.awaitMemoryOperation(principalId, operationId)
      dbScope.assertActive()
      if (settled) {
        reservation = { state: "replay", receipt: settled }
      } else {
        const reconciled = await ledger.reconcilePendingMemoryOperation(binding)
        dbScope.assertActive()
        if (reconciled.state === "conflict") {
          return { ok: false, reason: "idempotency_key_reused" }
        }
        if (reconciled.state === "recovered") {
          return replay(reconciled.receipt)
        }
        reservation = await ledger.reserveMemoryOperation(binding, {
          allowReclaim: reconciled.state === "unapplied",
        })
        dbScope.assertActive()
      }
    }
    if (reservation.state === "conflict") {
      return { ok: false, reason: "idempotency_key_reused" }
    }
    if (reservation.state === "replay") return replay(reservation.receipt)
    if (reservation.state === "in_flight") {
      throw new Error("memory_store: operation still in flight")
    }
  }

  dbScope.assertActive()
  const releaseInFlight =
    operationKey && ledger
      ? ledger.markMemoryOperationInFlight(operationKey, requestHash)
      : undefined
  let receiptCommitted = false
  let atomicEnvelopeUsed = false
  let result: StoreMemoryCoreResult
  try {
    dbScope.assertActive()
    result = await storeMemoryCore({
      text: input.text,
      type: input.type ?? "semantic",
      scope: input.scope,
      characterId: input.characterId,
      projectId: input.projectId,
      agentId: input.agentId,
      branch: input.branch,
      pathPattern: input.pathPattern,
      key: input.key,
      importance: input.importance,
      tags: input.tags,
      provenance: "external",
      piiGate: "block",
      source: input.source,
      // The caller binding drives policy resolution inside the core: a bound
      // caller without a sessionId yields NO policy session — the request's
      // `source.sessionId` provenance can never substitute for it.
      caller,
      attribution,
      databaseScope: dbScope,
      ...(operationKey && operationId && requestHash && ledger
        ? {
            operationKey,
            withCanonicalCommit: async <T>(apply: () => Promise<T>) => {
              dbScope.assertActive()
              atomicEnvelopeUsed = true
              return ledger.withMemoryStoreTransaction(async () => {
                dbScope.assertActive()
                return apply()
              })
            },
            onCanonicalApplied: async (appliedOutcome) => {
              dbScope.assertActive()
              await ledger.recordMemoryOperation({
                id: operationKey,
                principalId,
                operationId,
                kind: "store",
                requestHash: requestHash!,
                memoryId: appliedOutcome.memoryId ?? "",
                resultCode: "ok",
                resultStored: appliedOutcome.stored,
                resultConsolidated: appliedOutcome.consolidated,
                resultApplied: appliedOutcome.applied,
                createdAt: Date.now(),
              })
              receiptCommitted = true
            },
          }
        : {}),
    })
  } catch (error) {
    releaseInFlight?.()
    // Atomic canonical+receipt rollback or pre-write validation left zero side effects.
    if (
      (atomicEnvelopeUsed || error instanceof MemoryPreWriteError) &&
      operationId &&
      requestHash &&
      ledger &&
      dbScope.isActive()
    ) {
      await ledger
        .releaseMemoryOperation(principalId, operationId, requestHash)
        .catch(() => undefined)
    }
    throw error
  } finally {
    releaseInFlight?.()
  }

  if (operationId && requestHash && ledger) {
    if (result.ok && result.stored) {
      if (receiptCommitted) {
        if (dbScope.isActive()) ledger.clearStagedMemoryOperation(operationKey!)
        return result
      }
      dbScope.assertActive()
      const receipt = {
        id: operationKey!,
        principalId,
        operationId,
        kind: "store" as const,
        requestHash,
        memoryId: result.memoryId ?? "",
        resultCode: "ok" as const,
        resultStored: result.stored,
        resultConsolidated: result.consolidated,
        resultApplied: result.applied,
        createdAt: Date.now(),
      }
      let receiptError: unknown
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          dbScope.assertActive()
          await ledger.recordMemoryOperation(receipt)
          if (dbScope.isActive()) ledger.clearStagedMemoryOperation(operationKey!)
          return result
        } catch (error) {
          receiptError = error
          if (!dbScope.isActive()) throw error
        }
      }
      ledger.stageAppliedMemoryOperation(receipt)
      const { MemoryReceiptCommitError } = await import("./manage-for-caller")
      throw new MemoryReceiptCommitError(receiptError, "memory_store")
    } else if (dbScope.isActive()) {
      await ledger
        .releaseMemoryOperation(principalId, operationId, requestHash)
        .catch(() => undefined)
    }
  }
  return result
}
