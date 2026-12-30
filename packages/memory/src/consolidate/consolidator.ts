/**
 * LLM-judged consolidation (ADD / UPDATE / DELETE / CONFLICT / NOOP). For each
 * candidate, fetch the top-k semantically similar existing memories and let the
 * LLM choose ONE operation — solving dedupe, update, and contradiction in one
 * place instead of brittle rules.
 *
 * Contradictions never hard-delete: DELETE marks the old memory `invalidated`
 * and links `supersededById` (history preserved — Zep's "update, don't discard").
 * Borrows the cluster-prompt shape from `lib/twin/distill/agents/entity-merge-
 * agent.ts` and the version/ACL discipline from the agent-team shared-memory
 * orchestrator.
 *
 * Dependency-injected + fail-safe: a parse/LLM failure for a candidate takes the
 * caller's failure mode (never a destructive guess), and a similarity lookup
 * that fails rejects instead of passing for "nothing similar".
 *
 * The judge is slow and the user is not waiting for it, so its verdict is about
 * the wording it was shown. A target reworded in the meantime is judged once
 * more; if it changes again, the candidate goes to review.
 */

import { extractJson } from "@cognia/primitives/extract-json"
import type { LlmClient } from "../types/llm"
import type {
  Memory,
  MemoryProvenance,
  MemoryScope,
  MemorySourceChannel,
  ProjectMemoryKind,
} from "../types/memory"
import type { MemoryCandidate } from "../extract/extractor"
import type { ProjectClaimEvidenceRef } from "../extract/project-extractor"
import { hasNoLeakingPii } from "@cognia/redact"

export interface PersistMemoryInput {
  scope: MemoryScope
  characterId?: string
  projectId?: string
  agentId?: string
  branch?: string
  pathPattern?: string
  type: MemoryCandidate["type"]
  text: string
  importance: number
  key?: string
  provenance: MemoryProvenance
  sourceSessionId?: string
  sourceMessageId?: string
  sourceChannel?: MemorySourceChannel
  sourcePluginId?: string
  reviewStatus?: Memory["reviewStatus"]
  conflictWithIds?: string[]
  trustState?: Memory["trustState"]
  /** Set only for mined project claims — see `ProjectClaimAttributes`. */
  projectMemoryKind?: ProjectMemoryKind
  observedAt?: number
  confidence?: number
  scopeRationale?: string
  extractor?: Memory["extractor"]
  evidenceHash?: string
  sourceRevision?: string
}

/**
 * Row fields that turn a consolidated candidate into a PROJECT claim.
 *
 * These ride on the candidate rather than on `ConsolidateInput` because they are
 * per-claim, not per-batch: one mining window yields claims of different kinds,
 * observed at different messages, with different evidence. `ConsolidateInput`
 * carries only what the whole batch shares (namespace, provenance, source).
 *
 * `projectMemoryKind` is the partition axis itself — its PRESENCE on the stored
 * row is what `isProjectClaim` reads, and therefore what keeps mined claims out
 * of the personal recall section. Everything else here is provenance the console
 * and the re-check sweep need.
 */
export interface ProjectClaimAttributes {
  projectMemoryKind: ProjectMemoryKind
  /** When the evidence happened, not when it was learned. */
  observedAt?: number
  /** The window message the claim was observed in. */
  observedAtMessageId?: string
  /** Extractor self-rating in [0,1]. */
  confidence?: number
  /** Why the claim was narrowed below workspace scope. */
  scopeRationale?: string
  extractor?: Memory["extractor"]
  /** Hash over the ordered evidence set, for O(1) "did the support change". */
  evidenceHash?: string
  /** `ChatSession.transcriptRevision` at mining time, stringified. */
  sourceRevision?: string
  /**
   * Evidence the extractor cited. Carried through consolidation UNPERSISTED —
   * the caller writes the `memoryEvidence` rows once an op has produced a
   * memory id, because that id does not exist until `persist` returns.
   */
  evidence?: readonly ProjectClaimEvidenceRef[]
}

/**
 * A candidate on its way through consolidation.
 *
 * Widens `MemoryCandidate` rather than replacing it, so every existing caller
 * (which passes plain `MemoryCandidate[]`) keeps compiling untouched and the
 * personal path is bit-for-bit unchanged when `projectClaim` is absent.
 */
export interface ConsolidationCandidate extends MemoryCandidate {
  projectClaim?: ProjectClaimAttributes
}

export type ConsolidationReviewReason =
  "update_denied" | "forget_denied" | "target_moved" | "target_changed" | "target_unavailable"

export type ConsolidationMutationResult =
  { ok: true } | { ok: false; reason: ConsolidationReviewReason }

export interface ConsolidationTargetGuard {
  expected: MemoryConsolidationNamespace
  /** The wording the decision was made about. Absent for a write that decides nothing about it. */
  judged?: Pick<Memory, "version" | "text">
  permissions?: ConsolidationPermissions
}

export interface ConsolidateDeps {
  client: LlmClient
  /**
   * Top-k active memories similar to the candidate (same scope/reader). An empty
   * list means there are none; a lookup that could not run must reject.
   */
  findSimilar: (
    candidate: MemoryCandidate,
    namespace: MemoryConsolidationNamespace
  ) => Promise<Memory[]>
  /**
   * The target as stored now. Read after the judge answers, so a verdict about a
   * wording the user has since changed is thrown away before anything is written.
   */
  readTarget?: (id: string) => Promise<Memory | undefined>
  /**
   * ADD — create + persist a new memory; returns the row. `candidate` is what
   * it was made from, with the sources the row itself has no place for.
   */
  persist: (input: PersistMemoryInput, candidate: ConsolidationCandidate) => Promise<Memory>
  /** UPDATE — replace text + bump version; project claims also refresh provenance. */
  update: (
    id: string,
    text: string,
    guard: ConsolidationTargetGuard,
    candidate?: ConsolidationCandidate
  ) => Promise<ConsolidationMutationResult>
  /** DELETE — guard, invalidate, and promote the replacement draft in one transaction. */
  invalidate: (
    id: string,
    replacement: Memory,
    guard: ConsolidationTargetGuard
  ) => Promise<ConsolidationMutationResult>
  /** Mark both sides of an unresolved contradiction for explicit review. */
  markConflict?: (
    targetId: string,
    conflictId: string,
    guard: ConsolidationTargetGuard
  ) => Promise<ConsolidationMutationResult>
  /** Content-free record of a policy downgrade, after its review draft lands. */
  auditDowngrade?: (
    memoryId: string,
    targetId: string,
    reason: ConsolidationReviewReason
  ) => Promise<void>
  /**
   * The judge's system prompt; defaults to
   * {@link CONSOLIDATE_DECIDE_SYSTEM_PROMPT}. A host that lets the user
   * customize the wording resolves it per consolidation and passes it here;
   * the operation names and JSON keys the parser reads are asked for in the
   * user prompt.
   */
  decideSystemPrompt?: string
}

export type ConsolidationOp =
  | { op: "ADD"; memory: Memory; candidate: ConsolidationCandidate }
  | { op: "UPDATE"; targetId: string; candidate?: ConsolidationCandidate }
  | { op: "DELETE"; targetId: string }
  | {
      op: "CONFLICT"
      memory: Memory
      targetId: string
      candidate: ConsolidationCandidate
      reason?: ConsolidationReviewReason
    }
  | {
      /**
       * The judge could not decide anything at all, and the caller asked to fail
       * closed. The row is persisted but stamped `trustState: "quarantined"`, so
       * `isMemoryEligibleForRetrieval` keeps it out of every prompt while the
       * console can still surface it for review.
       */
      op: "QUARANTINE"
      memory: Memory
      candidate: ConsolidationCandidate
      reason: QuarantineReason
    }
  | {
      op: "NOOP"
      /**
       * The existing memory the judge said already captures the candidate, when
       * it named a valid one. Not a mutation — `consolidationOpMemoryId` stays
       * `undefined` for NOOP — but a restatement in a new session is
       * corroboration, so callers attach the turn's evidence to this row (see
       * `consolidationCorroboratedId`) and its belief strength grows.
       */
      targetId?: string
      /** What was restated, with the evidence it cites. Set with `targetId`. */
      candidate?: ConsolidationCandidate
    }

/** Why a candidate was quarantined rather than merged. */
export type QuarantineReason =
  /** The judge call threw, or its response was not parsable JSON. */
  | "judge_unavailable"
  /** The judge named an operation or a target id that does not exist. */
  | "unresolvable_target"

/**
 * The memory a consolidation op created or mutated, if any.
 *
 * Extracted because four call sites had each copy-pasted this same chain, which
 * meant every new op arm silently defaulted to "no memory to bind" at all four —
 * no evidence row, no audit event, no governance patch. One function makes a new
 * arm a compile-time decision instead of an omission.
 */
export function consolidationOpMemoryId(op: ConsolidationOp): string | undefined {
  switch (op.op) {
    case "ADD":
    case "CONFLICT":
    case "QUARANTINE":
      return op.memory.id
    case "UPDATE":
      return op.targetId
    case "DELETE":
    case "NOOP":
      return undefined
  }
}

/**
 * The memory a NOOP op corroborated, if the judge named one. Kept separate from
 * `consolidationOpMemoryId` on purpose: that id drives governance patches
 * (review status reset, audit "revised"), and a restatement must not reset a
 * verified memory back to unreviewed.
 */
export function consolidationCorroboratedId(op: ConsolidationOp): string | undefined {
  return op.op === "NOOP" ? op.targetId : undefined
}

export interface ConsolidationPermissions {
  canUpdate: boolean
  canForget: boolean
  scopeAllowed: (operation: "update" | "forget", targetScope: MemoryScope) => boolean
}

export interface ConsolidateInput {
  /** Omitted only by in-process owner callers retaining the historical behavior. */
  permissions?: ConsolidationPermissions
  candidates: ConsolidationCandidate[]
  scope: MemoryScope
  characterId?: string
  projectId?: string
  agentId?: string
  branch?: string
  pathPattern?: string
  provenance: MemoryProvenance
  source?: { sessionId?: string; messageId?: string }
  /** API-surface attribution, stamped onto ADDed rows (external provenance). */
  attribution?: { channel: MemorySourceChannel; pluginId?: string }
  /**
   * What to do when the judge cannot produce a usable decision.
   *
   * `"add"` (the default, and the historical behavior) keeps the new fact: for
   * personal memory a lost judge call should not lose something the user said.
   *
   * `"quarantine"` persists the row but stamps it `trustState: "quarantined"`,
   * so it is excluded from retrieval until a human reviews it. Callers whose
   * output is injected into prompts automatically — project mining — must use
   * this: silently ADDing an unjudged claim is how a wrong fact reaches every
   * later turn.
   */
  failureMode?: "add" | "quarantine"
}

export interface MemoryConsolidationNamespace {
  scope: MemoryScope
  characterId?: string
  projectId?: string
  agentId?: string
  branch?: string
  pathPattern?: string
}

/** Strict equality prevents a similarity hit from mutating a broader namespace. */
export function sameMemoryNamespace(
  memory: MemoryConsolidationNamespace,
  namespace: MemoryConsolidationNamespace
): boolean {
  return (
    memory.scope === namespace.scope &&
    memory.projectId === namespace.projectId &&
    memory.characterId === namespace.characterId &&
    memory.agentId === namespace.agentId &&
    memory.branch === namespace.branch &&
    memory.pathPattern === namespace.pathPattern
  )
}

function sameWording(
  current: Pick<Memory, "version" | "text">,
  judged: Pick<Memory, "version" | "text">
): boolean {
  return current.version === judged.version && current.text === judged.text
}

/** Must be called on a fresh row inside the transaction performing the mutation. */
export function checkConsolidationTarget(
  current: Memory | undefined,
  guard: ConsolidationTargetGuard,
  operation: "update" | "forget"
): ConsolidationMutationResult {
  if (!current || current.status !== "active") return { ok: false, reason: "target_unavailable" }
  // Owner callers without permissions still need this check: the judge reasoned
  // about the old namespace, so even an owner must review a moved target again.
  if (!sameMemoryNamespace(current, guard.expected)) return { ok: false, reason: "target_moved" }
  if (guard.judged && !sameWording(current, guard.judged))
    return { ok: false, reason: "target_changed" }
  const permissions = guard.permissions
  if (
    permissions &&
    (!(operation === "update" ? permissions.canUpdate : permissions.canForget) ||
      !permissions.scopeAllowed(operation, current.scope))
  ) {
    return { ok: false, reason: operation === "update" ? "update_denied" : "forget_denied" }
  }
  return { ok: true }
}

/** The consolidation judge's shipped system prompt. */
export const CONSOLIDATE_DECIDE_SYSTEM_PROMPT =
  "You maintain a long-term memory store. Given a NEW candidate fact and the " +
  "most similar EXISTING memories, choose ONE operation. Return STRICT JSON only."

interface RawDecision {
  op?: unknown
  targetId?: unknown
  mergedText?: unknown
}

function buildDecidePrompt(candidate: MemoryCandidate, similar: Memory[]): string {
  const list = similar.map((m, i) => `${i + 1}. [id=${m.id}] ${m.text}`).join("\n")
  return [
    `Candidate (${candidate.type}): ${candidate.text}`,
    ``,
    `Existing similar memories:`,
    list,
    ``,
    `Decide ONE:`,
    `- ADD: none of the existing memories express this candidate.`,
    `- UPDATE: an existing memory is the SAME fact with new/complementary detail`,
    `  (give its id + "mergedText" combining both).`,
    `- DELETE: the candidate directly CONTRADICTS an existing memory that is now`,
    `  false (give that memory's id; the candidate will be added fresh).`,
    `- CONFLICT: the candidate contradicts an existing memory but the source is`,
    `  not authoritative enough to decide which is true (give that memory's id).`,
    `- NOOP: the candidate is already fully captured (give the id of the memory that`,
    `  captures it).`,
    `Return JSON: {"op":"ADD|UPDATE|DELETE|CONFLICT|NOOP","targetId?":"<id>","mergedText?":"<text>"}.`,
  ].join("\n")
}

/**
 * The project-claim half of a persist input.
 *
 * `evidence` and `observedAtMessageId` are deliberately NOT forwarded: they are
 * caller bookkeeping (evidence rows are written after the memory id exists), not
 * columns on the memory row.
 */
function projectClaimFields(candidate: ConsolidationCandidate): Partial<PersistMemoryInput> {
  const claim = candidate.projectClaim
  if (!claim) return {}
  // Omit absent fields rather than writing explicit `undefined`s: the row is
  // spread straight into Dexie, and `projectMemoryKind` is an INDEXED column.
  return {
    projectMemoryKind: claim.projectMemoryKind,
    ...(claim.observedAt !== undefined ? { observedAt: claim.observedAt } : {}),
    ...(claim.confidence !== undefined ? { confidence: claim.confidence } : {}),
    ...(claim.scopeRationale ? { scopeRationale: claim.scopeRationale } : {}),
    ...(claim.extractor ? { extractor: claim.extractor } : {}),
    ...(claim.evidenceHash ? { evidenceHash: claim.evidenceHash } : {}),
    ...(claim.sourceRevision ? { sourceRevision: claim.sourceRevision } : {}),
  }
}

async function persistCandidate(
  candidate: ConsolidationCandidate,
  input: ConsolidateInput,
  deps: ConsolidateDeps,
  governance: Pick<PersistMemoryInput, "reviewStatus" | "conflictWithIds" | "trustState"> = {}
): Promise<Memory> {
  const row: PersistMemoryInput = {
    scope: input.scope,
    characterId: input.scope === "character" ? input.characterId : undefined,
    projectId: input.projectId,
    agentId: input.scope === "agent" ? input.agentId : undefined,
    branch: input.branch,
    pathPattern: input.pathPattern,
    type: candidate.type,
    text: candidate.text,
    importance: candidate.importance,
    key: candidate.key,
    provenance: input.provenance,
    sourceSessionId: input.source?.sessionId,
    sourceMessageId: input.source?.messageId,
    sourceChannel: input.attribution?.channel,
    sourcePluginId: input.attribution?.pluginId,
    ...projectClaimFields(candidate),
    ...governance,
  }
  return deps.persist(row, candidate)
}

/**
 * Audit action describing what a consolidation op did to its memory.
 *
 * Shared for the same reason as `consolidationOpMemoryId`: three call sites had
 * copy-pasted a ternary whose fall-through was `"revised"`, so a newly added
 * creating arm would have been recorded as an edit to a row that had just been
 * created.
 */
export function consolidationAuditAction(
  op: ConsolidationOp
): "created" | "revised" | "conflict" | undefined {
  switch (op.op) {
    case "CONFLICT":
      return "conflict"
    case "ADD":
    case "QUARANTINE":
      return "created"
    case "UPDATE":
      return "revised"
    case "DELETE":
    case "NOOP":
      return undefined
  }
}

/**
 * Apply the caller's failure mode when the judge produced nothing usable.
 *
 * Both modes PERSIST. Dropping the candidate would lose the fact silently and
 * leave the user no signal that anything was mined at all; quarantining keeps it
 * out of prompts (`isMemoryEligibleForRetrieval` excludes `"quarantined"`) while
 * leaving it reviewable in the console.
 */
async function failClosed(
  candidate: ConsolidationCandidate,
  input: ConsolidateInput,
  deps: ConsolidateDeps,
  reason: QuarantineReason
): Promise<ConsolidationOp> {
  if (input.failureMode !== "quarantine") {
    const memory = await persistCandidate(candidate, input, deps)
    return { op: "ADD", memory, candidate }
  }
  const memory = await persistCandidate(candidate, input, deps, {
    reviewStatus: "unreviewed",
    trustState: "quarantined",
  })
  return { op: "QUARANTINE", memory, candidate, reason }
}

/** Preserve a denied rewrite as a draft without changing any target fields. */
export async function deferConsolidationForReview(
  candidate: ConsolidationCandidate,
  input: ConsolidateInput,
  deps: ConsolidateDeps,
  targetId: string,
  reason: ConsolidationReviewReason,
  /** DELETE/CONFLICT already persisted a safe draft; reuse it rather than duplicating it. */
  draft?: Memory
): Promise<Extract<ConsolidationOp, { op: "CONFLICT" }>> {
  const memory =
    draft ??
    (await persistCandidate(candidate, input, deps, {
      reviewStatus: "conflict",
      conflictWithIds: [targetId],
    }))
  try {
    await deps.auditDowngrade?.(memory.id, targetId, reason)
  } catch {
    // The draft already landed. Its applied reason survives a lost audit, and
    // an audit failure must not cause the canonical write to be retried.
    console.warn("Memory consolidation downgrade audit append failed")
  }
  return { op: "CONFLICT", memory, targetId, candidate, reason }
}

/** One verdict on the wording first shown, one on whatever replaced it. */
const MAX_JUDGEMENTS = 2

export async function consolidate(
  input: ConsolidateInput,
  deps: ConsolidateDeps
): Promise<{ applied: ConsolidationOp[] }> {
  const applied: ConsolidationOp[] = []
  for (const candidate of input.candidates) {
    if (!candidate.text.trim() || !hasNoLeakingPii(candidate.text)) continue
    applied.push(...(await consolidateCandidate(candidate, input, deps)))
  }
  return { applied }
}

async function consolidateCandidate(
  candidate: ConsolidationCandidate,
  input: ConsolidateInput,
  deps: ConsolidateDeps
): Promise<ConsolidationOp[]> {
  const namespace: MemoryConsolidationNamespace = {
    scope: input.scope,
    characterId: input.scope === "character" ? input.characterId : undefined,
    projectId: input.projectId,
    agentId: input.scope === "agent" ? input.agentId : undefined,
    branch: input.branch,
    pathPattern: input.pathPattern,
  }

  for (let judgement = 1; ; judgement += 1) {
    const mayJudgeAgain = judgement < MAX_JUDGEMENTS
    const similar = (await deps.findSimilar(candidate, namespace))
      .filter((memory) => hasNoLeakingPii(memory.text))
      .map((memory) => ({ ...memory }))

    // No neighbors → unambiguous ADD, no LLM call needed.
    if (similar.length === 0) {
      return [{ op: "ADD", memory: await persistCandidate(candidate, input, deps), candidate }]
    }

    let decision: RawDecision
    try {
      const raw = await deps.client.complete(buildDecidePrompt(candidate, similar), {
        system: deps.decideSystemPrompt ?? CONSOLIDATE_DECIDE_SYSTEM_PROMPT,
        temperature: 0,
        maxTokens: 256,
      })
      decision = extractJson<RawDecision>(raw)
    } catch {
      return [await failClosed(candidate, input, deps, "judge_unavailable")]
    }

    const op = typeof decision.op === "string" ? decision.op.toUpperCase() : "NOOP"
    const target =
      typeof decision.targetId === "string"
        ? similar.find((memory) => memory.id === decision.targetId)
        : undefined
    const targetId = target?.id

    if (op === "NOOP") return [targetId ? { op: "NOOP", targetId, candidate } : { op: "NOOP" }]
    if (op === "ADD") {
      return [{ op: "ADD", memory: await persistCandidate(candidate, input, deps), candidate }]
    }
    if (!target || !targetId || (op !== "UPDATE" && op !== "DELETE" && op !== "CONFLICT")) {
      // An UPDATE/DELETE/CONFLICT whose targetId was missing or hallucinated
      // (not in the candidate set), or an operation name we do not recognise.
      // The judge decided nothing usable, so this takes the configured failure
      // mode — never a silent drop, which would lose a genuinely new fact.
      return [await failClosed(candidate, input, deps, "unresolvable_target")]
    }

    if (mayJudgeAgain) {
      const live = await deps.readTarget?.(targetId)
      if (live && !sameWording(live, target)) continue
    }

    const guard: ConsolidationTargetGuard = {
      expected: target,
      judged: { version: target.version, text: target.text },
      permissions: input.permissions,
    }
    const operation = op === "DELETE" ? "forget" : "update"
    if (
      input.permissions &&
      (!(operation === "update" ? input.permissions.canUpdate : input.permissions.canForget) ||
        !input.permissions.scopeAllowed(operation, target.scope))
    ) {
      const reason = operation === "forget" ? "forget_denied" : "update_denied"
      return [await deferConsolidationForReview(candidate, input, deps, targetId, reason)]
    }

    if (op === "UPDATE") {
      const mergedText =
        typeof decision.mergedText === "string" && decision.mergedText.trim()
          ? hasNoLeakingPii(decision.mergedText.trim())
            ? decision.mergedText.trim()
            : candidate.text
          : candidate.text
      const result = await deps.update(targetId, mergedText, guard, candidate)
      if (result.ok) return [{ op: "UPDATE", targetId, candidate }]
      if (result.reason === "target_changed" && mayJudgeAgain) continue
      return [await deferConsolidationForReview(candidate, input, deps, targetId, result.reason)]
    }

    // Both remaining operations start review-only. DELETE's dep promotes this
    // row atomically with the target's invalidation, so a refused write (or a
    // crash) cannot leave a live duplicate.
    const draft = await persistCandidate(candidate, input, deps, {
      reviewStatus: "conflict",
      conflictWithIds: [targetId],
    })
    if (op === "DELETE") {
      const result = await deps.invalidate(targetId, draft, guard)
      if (!result.ok) {
        return [
          await deferConsolidationForReview(candidate, input, deps, targetId, result.reason, draft),
        ]
      }
      return [
        { op: "DELETE", targetId },
        {
          op: "ADD",
          memory: { ...draft, reviewStatus: "unreviewed", conflictWithIds: [] },
          candidate,
        },
      ]
    }
    const result = await deps.markConflict?.(targetId, draft.id, guard)
    return [
      result && !result.ok
        ? await deferConsolidationForReview(candidate, input, deps, targetId, result.reason, draft)
        : { op: "CONFLICT", memory: draft, targetId, candidate },
    ]
  }
}
