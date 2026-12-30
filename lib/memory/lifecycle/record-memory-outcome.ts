/**
 * Persist the governance rows a completed memory job produced: the row's
 * state, one piece of evidence per message it rests on, and the audit event,
 * in one transaction.
 *
 * Evidence names messages and not turns or jobs, because a person deletes
 * messages. What rested on the deleted one alone then loses its support, and
 * what others also said keeps theirs.
 */

import { getMemory } from "@/lib/db/memories"
import {
  addMemoryWitnesses,
  appendMemoryAuditEvent,
  bindMemoryGovernanceOutcome,
} from "@/lib/db/memory-governance"
import {
  classifySensitiveMemoryTopic,
  consolidationAuditAction,
  consolidationCorroboratedId,
  consolidationOpMemoryId,
  type ConsolidationOp,
} from "@cognia/memory/write"
import type { MemoryEvidence, MemoryJob } from "@cognia/memory/types"

/** One source a memory rests on. With a `messageId` it goes when that message does. */
export type MemoryWitness = Pick<MemoryEvidence, "kind" | "sourceId" | "messageId" | "sourceRole">

/** The messages a memory was drawn from, each a source of its own. */
export function messageWitnesses(
  messages: readonly { id: string; role: string }[]
): MemoryWitness[] {
  return messages.map(({ id, role }) => ({
    kind: "message",
    sourceId: id,
    messageId: id,
    ...(role === "user" || role === "assistant" ? { sourceRole: role } : {}),
  }))
}

export interface RecordMemoryJobOutcomeInput {
  job: Pick<MemoryJob, "id" | "sessionId">
  operations: readonly ConsolidationOp[]
  contaminationState: "clean" | "external-context"
  /** When false (default), sensitive-topic candidates are quarantined until reviewed. */
  allowSensitiveTopics?: boolean
  /** What an operation rests on: the same messages for all of them, or each its own. */
  evidence: readonly MemoryWitness[] | ((operation: ConsolidationOp) => readonly MemoryWitness[])
  /** Audit reason for every row this outcome touches. */
  auditReason: string
  /** Canonical writers require the evidence to commit with the mutation. */
  propagateErrors?: boolean
}

/**
 * Attach new evidence to a memory the judge said already captures the
 * candidate. Evidence only — no governance patch, no audit event: a
 * restatement is a new witness for the memory (its belief strength grows),
 * not an edit, and must not reset a verified memory to unreviewed.
 */
export async function recordMemoryCorroboration(input: {
  memoryId: string
  sessionId?: string
  contaminationState: MemoryEvidence["contaminationState"]
  evidence: readonly MemoryWitness[]
}): Promise<void> {
  try {
    await addMemoryWitnesses(
      input.memoryId,
      input.evidence.map((witness) => evidenceDraft(witness, input))
    )
  } catch {
    // Corroboration is a ranking signal; losing one witness is not worth
    // failing the job that learned nothing new anyway.
  }
}

function evidenceDraft(
  witness: MemoryWitness,
  source: { sessionId?: string; contaminationState: MemoryEvidence["contaminationState"] }
) {
  return {
    ...witness,
    ...(source.sessionId ? { sessionId: source.sessionId } : {}),
    contaminationState: source.contaminationState,
    reviewed: false,
  }
}

export async function recordMemoryJobOutcome(input: RecordMemoryJobOutcomeInput): Promise<void> {
  for (const operation of input.operations) {
    const witnesses =
      typeof input.evidence === "function" ? input.evidence(operation) : input.evidence
    const corroborated = consolidationCorroboratedId(operation)
    if (corroborated) {
      await recordMemoryCorroboration({
        memoryId: corroborated,
        sessionId: input.job.sessionId,
        contaminationState: input.contaminationState,
        evidence: witnesses,
      })
      continue
    }
    const memoryId = consolidationOpMemoryId(operation)
    const auditAction = consolidationAuditAction(operation)
    if (!memoryId || !auditAction) continue
    const addedType =
      operation.op === "ADD" || operation.op === "CONFLICT" ? operation.memory.type : undefined
    const candidateText =
      operation.op === "ADD" || operation.op === "CONFLICT"
        ? (operation.memory.text ?? operation.candidate?.text ?? "")
        : ((await getMemory(memoryId).catch(() => undefined))?.text ?? "")
    const topic = classifySensitiveMemoryTopic(candidateText)
    const quarantineSensitive = topic.sensitive && !input.allowSensitiveTopics
    try {
      await bindMemoryGovernanceOutcome({
        memoryId,
        patch: {
          evidenceState: "supported",
          reviewStatus:
            operation.op === "CONFLICT"
              ? "conflict"
              : addedType === "procedural"
                ? "pending_instruction"
                : "unreviewed",
          contaminationState: input.contaminationState,
          sensitivity: topic.sensitive ? "sensitive" : "normal",
          ...(quarantineSensitive ? { trustState: "quarantined" } : {}),
        },
        evidence: witnesses.map((witness) =>
          evidenceDraft(witness, {
            sessionId: input.job.sessionId,
            contaminationState: input.contaminationState,
          })
        ),
        audit: {
          action: auditAction,
          ...(input.job.sessionId ? { sessionId: input.job.sessionId } : {}),
          reason: quarantineSensitive ? "sensitive_topic_quarantined" : input.auditReason,
          ...(topic.sensitive
            ? { metadata: { sensitiveCategories: topic.categories.join(",") } }
            : {}),
        },
      })
    } catch (error) {
      if (input.propagateErrors) throw error
      // `bindMemoryGovernanceOutcome` throws when the row vanished between
      // consolidation and write-back, which a user deleting a memory mid-run
      // can cause. `updateMemory` used to no-op there. Failing the whole job
      // would turn one deleted row into a retry loop, so record the gap and
      // move on.
      await appendMemoryAuditEvent({
        action: "learn-denied",
        memoryId,
        ...(input.job.sessionId ? { sessionId: input.job.sessionId } : {}),
        reason: "governance_projection_failed",
        metadata: { jobId: input.job.id },
      }).catch(() => undefined)
    }
  }
}
