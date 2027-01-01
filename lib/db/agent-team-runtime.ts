/**
 * Dexie-backed `TeamRunStore` persistence for multi-agent team runtimes.
 *
 * Applies orchestration rules inside transactions for team and child runs,
 * dispatch leases, monotonic trajectories, checkpoints, steering, and recovery.
 */

import { isStoredChildStopped } from "@cognia/agent-orchestration/coordinator"
import {
  childStopProof,
  hasRemoteDispatch,
  isChildSettled,
} from "@cognia/agent-orchestration/replay"
import type {
  AgentTeamCheckpoint,
  AgentTeamChildRun,
  AgentTeamContentObject,
  AgentTeamDecision,
  AgentTeamDeliveryGraph,
  AgentTeamDeliveryNode,
  AgentTeamEvidence,
  AgentTeamRetrospective,
  AgentTeamRunRecord,
  AgentTeamSteeringReceipt,
  AgentTeamSteeringStatus,
  AgentTeamTrajectoryEvent,
} from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import type { AgentTeamExecutionConstraints } from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import { createContentObject, verifiedContent } from "@cognia/agent-orchestration/content"
import {
  DEFAULT_DISPATCH_LEASE_TTL_MS,
  assertChildBoundary,
  assertDecisionBoundary,
  assertRunBoundary,
  canAdvanceRemoteEvent,
  checkpointChildPatch,
  dispatchLeaseClaimPatch,
  rejectedEpochEvent,
  dispatchLeaseRenewPatch,
  dispatchLeaseSettlePatch,
  evidenceInScope,
  latestChildFor,
  matchesControlState,
  nextTrajectoryEvent,
  pendingSteering,
  selectRecoveryCandidates,
  sortDecisions,
  steeringQueuedChildPatch,
  steeringReceiptPatch,
  steeringResolvedChildPatch,
  trajectoryChildPatch,
  type AppendTrajectoryInput,
  type ClaimDispatchLeaseInput,
  type EvidenceScope,
  type MarkCheckpointInput,
} from "@cognia/agent-orchestration/rules"
import type { TeamRunStore } from "@cognia/agent-orchestration/store"
import { sumRunUsage } from "@cognia/agent-orchestration/usage"
import type { Table } from "dexie"
import { captureDatabaseScope, getDb } from "./schema"
import { appendRunEventInsideTransaction, type AppendRunEventInput } from "./execution-runs"

// The persistence rules (compare-and-set, dispatch lease, monotonic trajectory,
// checkpoint and steering bookkeeping, recovery order) are defined once in
// `@cognia/agent-orchestration/rules` (ADR-0217). This module applies them
// inside Dexie transactions and exposes the result as a `TeamRunStore`.
export type { AppendTrajectoryInput, MarkCheckpointInput }
export type ClaimAgentTeamDispatchLeaseInput = ClaimDispatchLeaseInput

/** Content objects are built by the orchestration package (one hash definition). */
const makeAgentTeamContent = createContentObject

function id(prefix: string): string {
  const suffix = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`
  return `${prefix}-${suffix}`
}

export async function createAgentTeamRun(run: AgentTeamRunRecord): Promise<void> {
  assertRunBoundary(run)
  await getDb().agentTeamRuns.add(run)
}

export async function getAgentTeamRun(id: string): Promise<AgentTeamRunRecord | undefined> {
  return getDb().agentTeamRuns.get(id)
}

export async function updateAgentTeamRun(
  id: string,
  patch: Partial<Omit<AgentTeamRunRecord, "id" | "teamId" | "createdAt">>
): Promise<boolean> {
  return (await getDb().agentTeamRuns.update(id, patch)) > 0
}

/** Atomically update a run only while its durable control state is unchanged. */
export async function updateAgentTeamRunIfCurrent(
  id: string,
  expected: Pick<AgentTeamRunRecord, "status" | "updatedAt" | "stop">,
  patch: Partial<Omit<AgentTeamRunRecord, "id" | "teamId" | "createdAt">>
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.agentTeamRuns, async () => {
    const run = await db.agentTeamRuns.get(id)
    if (!matchesControlState(run, expected)) return false
    return (await db.agentTeamRuns.update(id, patch)) > 0
  })
}

/** Lifecycle terminal admission and its row update share the child/run transaction. */
export async function settleAgentTeamRunIfCurrent(
  id: string,
  expected: Pick<AgentTeamRunRecord, "status" | "updatedAt" | "stop">,
  patch: Partial<Omit<AgentTeamRunRecord, "id" | "teamId" | "createdAt">>
): Promise<AgentTeamRunRecord["status"] | undefined> {
  const db = getDb()
  return db.transaction(
    "rw",
    [db.agentTeamRuns, db.agentTeamChildRuns, db.agentTeamCheckpoints, db.agentTeamTrajectory],
    async () => {
      const run = await db.agentTeamRuns.get(id)
      if (!matchesControlState(run, expected)) return undefined
      const children = await db.agentTeamChildRuns.where("runId").equals(id).toArray()
      const at = patch.updatedAt ?? Date.now()
      if (
        (
          await Promise.all(
            children.map((child) => isStoredChildStopped(dexieTeamRunStore, child, at))
          )
        ).some((stopped) => !stopped)
      ) {
        await db.agentTeamRuns.update(id, {
          status: "needs_input",
          recoveryReason: "stop_unconfirmed",
          completedAt: undefined,
          ...(run.stop ? { stop: { ...run.stop, state: "unconfirmed", proof: undefined } } : {}),
          updatedAt: at,
        })
        return "needs_input"
      }
      const targetStatus =
        run.stop?.state === "requested" || run.stop?.state === "unconfirmed"
          ? run.stop.action === "terminate"
            ? "terminated"
            : "cancelled"
          : (patch.status ?? run.status)
      const stopping = targetStatus === "cancelled" || targetStatus === "terminated"
      for (const child of children) {
        if (isChildSettled(child)) continue
        const epoch = child.dispatchEpoch ?? 0
        const proof =
          childStopProof(child, at) ??
          (!hasRemoteDispatch(child) ? { kind: "ack" as const, epoch, at } : undefined)
        if (proof)
          await db.agentTeamChildRuns.update(child.id, {
            ...(stopping ? { status: "terminated", completedAt: at } : {}),
            stop: { state: "confirmed", epoch, requestedAt: child.stop?.requestedAt ?? at, proof },
            updatedAt: at,
          })
      }
      await db.agentTeamRuns.update(id, {
        ...patch,
        status: targetStatus,
        ...(stopping
          ? {
              completedAt: patch.completedAt ?? at,
              stop: {
                state: "confirmed",
                epoch: Math.max(0, ...children.map((child) => child.dispatchEpoch ?? 0)),
                action: targetStatus === "terminated" ? "terminate" : "stop",
                requestedAt: run.stop?.requestedAt ?? at,
              },
            }
          : {}),
      })
      return targetStatus
    }
  )
}

export async function listAgentTeamRuns(teamId?: string): Promise<AgentTeamRunRecord[]> {
  const rows = teamId
    ? await getDb().agentTeamRuns.where("teamId").equals(teamId).toArray()
    : await getDb().agentTeamRuns.toArray()
  return rows.sort((a, b) => b.updatedAt - a.updatedAt)
}

export async function listAgentTeamRecoveryCandidates(): Promise<AgentTeamRunRecord[]> {
  return selectRecoveryCandidates(await getDb().agentTeamRuns.toArray())
}

export async function createAgentTeamChildRun(child: AgentTeamChildRun): Promise<void> {
  assertChildBoundary(child)
  await getDb().agentTeamChildRuns.add(child)
}

export async function getAgentTeamChildRun(id: string): Promise<AgentTeamChildRun | undefined> {
  return getDb().agentTeamChildRuns.get(id)
}

export async function listAgentTeamChildRuns(runId: string): Promise<AgentTeamChildRun[]> {
  const rows = await getDb().agentTeamChildRuns.where("runId").equals(runId).toArray()
  return rows.sort((a, b) => a.createdAt - b.createdAt)
}

export async function findLatestAgentTeamChildRun(
  runId: string,
  taskId: string,
  teammateId: string
): Promise<AgentTeamChildRun | undefined> {
  const rows = await getDb().agentTeamChildRuns.where("runId").equals(runId).toArray()
  return latestChildFor(rows, taskId, teammateId)
}

export async function updateAgentTeamChildRun(
  id: string,
  patch: Partial<Omit<AgentTeamChildRun, "id" | "runId" | "teamId" | "createdAt">>
): Promise<boolean> {
  return (await getDb().agentTeamChildRuns.update(id, patch)) > 0
}

/** Atomically update a child only while its durable control state is unchanged. */
export async function updateAgentTeamChildRunIfCurrent(
  id: string,
  expected: Pick<AgentTeamChildRun, "status" | "updatedAt" | "dispatchEpoch">,
  patch: Partial<Omit<AgentTeamChildRun, "id" | "runId" | "teamId" | "createdAt">>
): Promise<boolean> {
  const db = getDb()
  return db.transaction(
    "rw",
    [db.agentTeamChildRuns, db.agentTeamTrajectory, db.agentTeamContentObjects],
    async () => {
      const child = await db.agentTeamChildRuns.get(id)
      if (child && (child.dispatchEpoch ?? 0) !== (expected.dispatchEpoch ?? 0))
        await appendAgentTeamTrajectory(
          rejectedEpochEvent(
            child,
            expected.dispatchEpoch ?? 0,
            "child_projection",
            patch.updatedAt ?? Date.now()
          )
        )
      if (!matchesControlState(child, expected)) return false
      return (await db.agentTeamChildRuns.update(id, patch)) > 0
    }
  )
}

/**
 * Claim the existing child row as the remote dispatch lease authority. The CAS
 * rejects any reused identity and any competing lease until the claim expires.
 */
export async function claimAgentTeamDispatchLease(
  input: ClaimAgentTeamDispatchLeaseInput
): Promise<AgentTeamChildRun | undefined> {
  const db = getDb()
  return db.transaction(
    "rw",
    [db.agentTeamChildRuns, db.agentTeamTrajectory, db.agentTeamContentObjects],
    async () => {
      const child = await db.agentTeamChildRuns.get(input.childRunId)
      if (!child) return undefined
      if (input.expectedEpoch !== undefined && (child.dispatchEpoch ?? 0) !== input.expectedEpoch)
        await appendAgentTeamTrajectory(
          rejectedEpochEvent(child, input.expectedEpoch, "claim", input.now)
        )
      const patch = dispatchLeaseClaimPatch(child, input)
      if (!patch) return undefined
      await db.agentTeamChildRuns.update(child.id, patch)
      return { ...child, ...patch }
    }
  )
}

export async function renewAgentTeamDispatchLease(
  childRunId: string,
  expectedLeaseId: string,
  now: number,
  ttlMs?: number,
  expectedEpoch = 0
): Promise<boolean> {
  const db = getDb()
  return db.transaction(
    "rw",
    [db.agentTeamChildRuns, db.agentTeamTrajectory, db.agentTeamContentObjects],
    async () => {
      const child = await db.agentTeamChildRuns.get(childRunId)
      if (child && (child.dispatchEpoch ?? 0) !== expectedEpoch)
        await appendAgentTeamTrajectory(rejectedEpochEvent(child, expectedEpoch, "renew", now))
      // A valid-epoch renewal attempt may have reached the worker even if its reply is lost.
      if (
        child?.dispatchLeaseId === expectedLeaseId &&
        (child.dispatchEpoch ?? 0) === expectedEpoch
      )
        await db.agentTeamChildRuns.update(childRunId, {
          lastRenewalSentAt: now,
          leaseTtlMs: ttlMs ?? DEFAULT_DISPATCH_LEASE_TTL_MS,
        })
      const patch = dispatchLeaseRenewPatch(child, expectedLeaseId, now, ttlMs, expectedEpoch)
      if (!patch) return false
      return (await db.agentTeamChildRuns.update(childRunId, patch)) > 0
    }
  )
}

export async function settleAgentTeamDispatchLease(
  childRunId: string,
  expectedLeaseId: string,
  now: number,
  expectedEpoch = 0
): Promise<boolean> {
  const db = getDb()
  return db.transaction(
    "rw",
    [db.agentTeamChildRuns, db.agentTeamTrajectory, db.agentTeamContentObjects],
    async () => {
      const child = await db.agentTeamChildRuns.get(childRunId)
      if (child && (child.dispatchEpoch ?? 0) !== expectedEpoch)
        await appendAgentTeamTrajectory(rejectedEpochEvent(child, expectedEpoch, "settle", now))
      const patch = dispatchLeaseSettlePatch(child, expectedLeaseId, now, expectedEpoch)
      if (!patch) return false
      return (await db.agentTeamChildRuns.update(childRunId, patch)) > 0
    }
  )
}

/** Sequential event CAS used by the remote adapter to reject duplicate replay. */
export async function advanceAgentTeamRemoteEvent(
  childRunId: string,
  expectedPreviousEventId: string | undefined,
  eventId: string,
  now: number,
  envelope?: { runId: string; event: Record<string, unknown> },
  expectedEpoch = 0
): Promise<boolean> {
  const db = getDb()
  const object = envelope
    ? await makeAgentTeamContent(JSON.stringify(envelope.event), "application/json", now)
    : undefined
  return db.transaction(
    "rw",
    [db.agentTeamChildRuns, db.agentTeamTrajectory, db.agentTeamContentObjects],
    async () => {
      const child = await db.agentTeamChildRuns.get(childRunId)
      if (child && (child.dispatchEpoch ?? 0) !== expectedEpoch)
        await appendAgentTeamTrajectory(rejectedEpochEvent(child, expectedEpoch, "advance", now))
      if (!canAdvanceRemoteEvent(child, expectedPreviousEventId, expectedEpoch)) return false
      if (envelope && object) {
        if (child.runId !== envelope.runId) throw new Error("Remote event belongs to another run")
        await db.agentTeamContentObjects.put(object)
        await appendAgentTeamTrajectory({
          runId: envelope.runId,
          childRunId,
          kind: "remote_event",
          correlationId: eventId,
          contentHash: object.hash,
          createdAt: now,
        })
      }
      return (
        (await db.agentTeamChildRuns.update(childRunId, {
          lastRemoteEventId: eventId,
          updatedAt: now,
        })) > 0
      )
    }
  )
}

/** Keep epoch validation and the execution journal projection in one transaction. */
export async function projectAgentTeamDispatchEpoch(
  childRunId: string,
  expectedEpoch: number,
  now: number,
  project: (child: AgentTeamChildRun, db: ReturnType<typeof getDb>) => Promise<void>
): Promise<boolean> {
  const db = getDb()
  return db.transaction(
    "rw",
    [
      db.agentTeamChildRuns,
      db.agentTeamTrajectory,
      db.agentTeamContentObjects,
      db.executionRuns,
      db.executionRunEvents,
      db.notificationProjectionWork,
    ],
    async () => {
      const child = await db.agentTeamChildRuns.get(childRunId)
      if (!child) return false
      if ((child.dispatchEpoch ?? 0) !== expectedEpoch) {
        await appendAgentTeamTrajectory(rejectedEpochEvent(child, expectedEpoch, "projection", now))
        return false
      }
      await project(child, db)
      return true
    }
  )
}

/** The regular run journal reopens transactions; use its atomic seam for fenced writes. */
export async function projectAgentTeamDispatchEvent(
  childRunId: string,
  expectedEpoch: number,
  now: number,
  event: AppendRunEventInput
): Promise<boolean> {
  return projectAgentTeamDispatchEpoch(childRunId, expectedEpoch, now, async (child, db) => {
    await appendRunEventInsideTransaction(db, `execution:team:${child.runId}`, event)
  })
}

export async function appendAgentTeamTrajectory(
  input: AppendTrajectoryInput,
  content?: { data: string | Uint8Array; mimeType: string }
): Promise<AgentTeamTrajectoryEvent> {
  const db = getDb()
  const object = content
    ? await makeAgentTeamContent(content.data, content.mimeType, input.createdAt)
    : undefined
  const result = await db.transaction(
    "rw",
    [db.agentTeamTrajectory, db.agentTeamChildRuns, db.agentTeamContentObjects],
    async () => {
      const child = input.childRunId ? await db.agentTeamChildRuns.get(input.childRunId) : undefined
      if (
        (input.expectedDispatchEpoch !== undefined &&
          (!child || (child.dispatchEpoch ?? 0) !== input.expectedDispatchEpoch)) ||
        (input.expectedDispatchAttempt !== undefined &&
          child?.attempt !== input.expectedDispatchAttempt)
      ) {
        if (child)
          await appendAgentTeamTrajectory(
            rejectedEpochEvent(
              child,
              input.expectedDispatchEpoch ?? 0,
              "trajectory",
              input.createdAt
            )
          )
        return undefined
      }
      if (object) await db.agentTeamContentObjects.put(object)
      const last = await db.agentTeamTrajectory
        .where("[runId+sequence]")
        .between([input.runId, -Infinity], [input.runId, Infinity])
        .last()
      const {
        expectedDispatchEpoch: _expectedEpoch,
        expectedDispatchAttempt: _expectedAttempt,
        ...record
      } = input
      const event = nextTrajectoryEvent(last?.sequence, record, object?.hash)
      await db.agentTeamTrajectory.add(event)
      if (input.childRunId) {
        await db.agentTeamChildRuns.update(input.childRunId, trajectoryChildPatch(event))
      }
      return event
    }
  )
  if (!result) throw new Error("Dispatch epoch no longer owns trajectory")
  return result
}

export async function listAgentTeamTrajectory(
  runId: string,
  afterSequence = 0
): Promise<AgentTeamTrajectoryEvent[]> {
  return getDb()
    .agentTeamTrajectory.where("[runId+sequence]")
    .between([runId, afterSequence], [runId, Infinity], false, true)
    .toArray()
}

export async function markAgentTeamCheckpoint(
  input: MarkCheckpointInput
): Promise<AgentTeamCheckpoint> {
  const db = getDb()
  const result = await db.transaction(
    "rw",
    [
      db.agentTeamCheckpoints,
      db.agentTeamChildRuns,
      db.agentTeamTrajectory,
      db.agentTeamContentObjects,
    ],
    async () => {
      const child = input.childRunId ? await db.agentTeamChildRuns.get(input.childRunId) : undefined
      if (
        (input.expectedDispatchEpoch !== undefined &&
          (!child || (child.dispatchEpoch ?? 0) !== input.expectedDispatchEpoch)) ||
        (input.expectedDispatchAttempt !== undefined &&
          child?.attempt !== input.expectedDispatchAttempt)
      ) {
        if (child)
          await appendAgentTeamTrajectory(
            rejectedEpochEvent(
              child,
              input.expectedDispatchEpoch ?? 0,
              "checkpoint",
              input.createdAt
            )
          )
        return undefined
      }
      const {
        expectedDispatchEpoch: _expectedEpoch,
        expectedDispatchAttempt: _expectedAttempt,
        ...record
      } = input
      const checkpoint: AgentTeamCheckpoint = { ...record, id: id("team-checkpoint") }
      await db.agentTeamCheckpoints.add(checkpoint)
      if (input.childRunId)
        await db.agentTeamChildRuns.update(input.childRunId, checkpointChildPatch(checkpoint))
      return checkpoint
    }
  )
  if (!result) throw new Error("Dispatch epoch no longer owns checkpoint")
  return result
}

export async function getLatestAgentTeamCheckpoint(
  childRunId: string
): Promise<AgentTeamCheckpoint | undefined> {
  return getDb()
    .agentTeamCheckpoints.where("[childRunId+createdAt]")
    .between([childRunId, -Infinity], [childRunId, Infinity])
    .last()
}

export async function putAgentTeamDecision(decision: AgentTeamDecision): Promise<void> {
  assertDecisionBoundary(decision)
  await getDb().agentTeamDecisions.put(decision)
}

export async function getAgentTeamDecision(id: string): Promise<AgentTeamDecision | undefined> {
  return getDb().agentTeamDecisions.get(id)
}

export async function listAgentTeamDecisions(runId: string): Promise<AgentTeamDecision[]> {
  return sortDecisions(
    await getDb()
      .agentTeamDecisions.where("[runId+version]")
      .between([runId, -Infinity], [runId, Infinity])
      .toArray()
  )
}

export async function createAgentTeamSteeringReceipt(
  receipt: AgentTeamSteeringReceipt
): Promise<AgentTeamSteeringReceipt> {
  const db = getDb()
  await db.transaction("rw", db.agentTeamSteeringReceipts, db.agentTeamChildRuns, async () => {
    await db.agentTeamSteeringReceipts.add(receipt)
    const child = await db.agentTeamChildRuns.get(receipt.childRunId)
    if (child) {
      await db.agentTeamChildRuns.update(child.id, steeringQueuedChildPatch(child, receipt))
    }
  })
  return receipt
}

export async function updateAgentTeamSteeringReceipt(
  receiptId: string,
  status: AgentTeamSteeringStatus,
  at: number,
  reason?: string
): Promise<boolean> {
  const db = getDb()
  return db.transaction("rw", db.agentTeamSteeringReceipts, db.agentTeamChildRuns, async () => {
    const receipt = await db.agentTeamSteeringReceipts.get(receiptId)
    if (!receipt) return false
    await db.agentTeamSteeringReceipts.update(receiptId, steeringReceiptPatch(status, at, reason))
    const child = await db.agentTeamChildRuns.get(receipt.childRunId)
    const childPatch = child ? steeringResolvedChildPatch(child, status, at) : undefined
    if (child && childPatch) await db.agentTeamChildRuns.update(child.id, childPatch)
    return true
  })
}

/**
 * Withdraw the steering receipts that still wait for a dispatch (`queued`),
 * as `rejected` with `reason`, and report each receipt's status afterwards. A
 * receipt a dispatch already took (`delivered`, `applied`) or one already
 * rejected is left as it is; an unknown id reads as `rejected`. One
 * transaction, so a receipt is either taken or withdrawn, never both.
 */
export async function withdrawQueuedAgentTeamSteering(
  receiptIds: readonly string[],
  at: number,
  reason: string
): Promise<AgentTeamSteeringStatus[]> {
  const db = getDb()
  return db.transaction("rw", db.agentTeamSteeringReceipts, db.agentTeamChildRuns, async () => {
    const statuses: AgentTeamSteeringStatus[] = []
    for (const receiptId of receiptIds) {
      const receipt = await db.agentTeamSteeringReceipts.get(receiptId)
      if (!receipt) {
        statuses.push("rejected")
        continue
      }
      if (receipt.status !== "queued") {
        statuses.push(receipt.status)
        continue
      }
      await db.agentTeamSteeringReceipts.update(
        receiptId,
        steeringReceiptPatch("rejected", at, reason)
      )
      const child = await db.agentTeamChildRuns.get(receipt.childRunId)
      const childPatch = child ? steeringResolvedChildPatch(child, "rejected", at) : undefined
      if (child && childPatch) await db.agentTeamChildRuns.update(child.id, childPatch)
      statuses.push("rejected")
    }
    return statuses
  })
}

export async function listPendingAgentTeamSteering(
  childRunId: string
): Promise<AgentTeamSteeringReceipt[]> {
  const rows = await getDb()
    .agentTeamSteeringReceipts.where("childRunId")
    .equals(childRunId)
    .toArray()
  return pendingSteering(rows)
}

export async function listAgentTeamSteeringReceipts(
  runId: string
): Promise<AgentTeamSteeringReceipt[]> {
  const rows = await getDb().agentTeamSteeringReceipts.where("runId").equals(runId).toArray()
  return rows.sort((a, b) => a.createdAt - b.createdAt)
}

export async function putAgentTeamEvidence(evidence: AgentTeamEvidence): Promise<void> {
  await getDb().agentTeamEvidence.put(evidence)
}

/** Commit bytes and their durable reference together; GC observes both or neither. */
export async function putAgentTeamEvidenceContent(
  evidence: AgentTeamEvidence,
  content?: string | Uint8Array,
  mimeType = "text/plain"
): Promise<AgentTeamEvidence> {
  const db = getDb()
  const object =
    content === undefined
      ? undefined
      : await makeAgentTeamContent(content, mimeType, evidence.createdAt)
  const row = { ...evidence, ...(object ? { contentHash: object.hash } : {}) }
  await db.transaction("rw", [db.agentTeamEvidence, db.agentTeamContentObjects], async () => {
    if (object) await db.agentTeamContentObjects.put(object)
    await db.agentTeamEvidence.put(row)
  })
  return row
}

export async function listAgentTeamEvidence(
  runId: string,
  scope: EvidenceScope = {}
): Promise<AgentTeamEvidence[]> {
  const table = getDb().agentTeamEvidence
  // Reuse existing indexes so child completion does not scan an entire team's
  // evidence history. Always keep runId in the predicate for scoped queries.
  const rows =
    scope.childRunId !== undefined
      ? table.where("childRunId").equals(scope.childRunId)
      : scope.taskId !== undefined
        ? table.where("taskId").equals(scope.taskId)
        : table.where("[runId+createdAt]").between([runId, -Infinity], [runId, Infinity])
  return rows.filter((item) => evidenceInScope(item, runId, scope)).sortBy("createdAt")
}

/**
 * The run whose recorded outcome for this task is exactly this text (as
 * redacted for the record), newest first; undefined when none is.
 */
export async function findAgentTeamOutcomeRunId(
  taskId: string,
  text: string
): Promise<string | undefined> {
  const { hash } = await makeAgentTeamContent(text, "text/plain", 0)
  const rows = await getDb()
    .agentTeamEvidence.where("taskId")
    .equals(taskId)
    .filter((row) => row.kind === "outcome" && row.contentHash === hash)
    .sortBy("createdAt")
  return rows.at(-1)?.runId
}

/** One entry per id, `undefined` where none exists. */
export async function getAgentTeamEvidence(
  ids: readonly string[]
): Promise<(AgentTeamEvidence | undefined)[]> {
  return getDb().agentTeamEvidence.bulkGet([...ids])
}

export async function getAgentTeamContent(
  hash: string
): Promise<AgentTeamContentObject | undefined> {
  return verifiedContent(await getDb().agentTeamContentObjects.get(hash), hash)
}

export async function putAgentTeamDeliveryGraph(graph: AgentTeamDeliveryGraph): Promise<void> {
  await getDb().agentTeamDeliveryGraphs.put(graph)
}

export async function getAgentTeamDeliveryGraph(
  runId: string
): Promise<AgentTeamDeliveryGraph | undefined> {
  return getDb().agentTeamDeliveryGraphs.where("runId").equals(runId).first()
}

export async function putAgentTeamDeliveryNodes(nodes: AgentTeamDeliveryNode[]): Promise<void> {
  await getDb().agentTeamDeliveryNodes.bulkPut(nodes)
}

export async function listAgentTeamDeliveryNodes(
  graphId: string
): Promise<AgentTeamDeliveryNode[]> {
  return getDb()
    .agentTeamDeliveryNodes.where("[graphId+order]")
    .between([graphId, -Infinity], [graphId, Infinity])
    .toArray()
}

export async function putAgentTeamRetrospective(
  retrospective: AgentTeamRetrospective
): Promise<void> {
  await getDb().agentTeamRetrospectives.put(retrospective)
}

export async function getAgentTeamRetrospective(
  runId: string
): Promise<AgentTeamRetrospective | undefined> {
  return getDb().agentTeamRetrospectives.where("runId").equals(runId).first()
}

export async function aggregateAgentTeamRunUsage(
  runId: string,
  updatedAt = Date.now()
): Promise<AgentTeamRunRecord["resourceUsage"]> {
  const db = getDb()
  return db.transaction("rw", db.agentTeamChildRuns, db.agentTeamRuns, async () => {
    const children = await db.agentTeamChildRuns.where("runId").equals(runId).toArray()
    const resourceUsage = sumRunUsage(await db.agentTeamRuns.get(runId), children)
    await db.agentTeamRuns.update(runId, { resourceUsage, updatedAt })
    return resourceUsage
  })
}

export async function putAgentTeamContent(
  content: string | Uint8Array,
  mimeType: string,
  createdAt = Date.now()
): Promise<AgentTeamContentObject> {
  const row = await makeAgentTeamContent(content, mimeType, createdAt)
  await getDb().agentTeamContentObjects.put(row)
  return row
}

/** Delete task-owned agent history before removing its only durable reference. */
export async function purgeManagedChildSessions(
  children: AgentTeamChildRun[],
  scope = captureDatabaseScope()
): Promise<void> {
  const sessions = children.flatMap((child) =>
    child.sessionId?.startsWith("cognia-gateway:") ? [child.sessionId] : []
  )
  if (sessions.length === 0) return
  const [{ parseGatewaySessionId }, { agentInvoke }] = await Promise.all([
    import("@/lib/ai/agent/external/config/gateway-task"),
    import("@/lib/ai/agent/external/agent-transport"),
  ])
  const tasks = new Set(sessions.map((sessionId) => parseGatewaySessionId(sessionId)!.taskId))
  for (const taskId of tasks) {
    scope.assertActive()
    await agentInvoke("external_agent_delete_gateway_task", { taskId })
  }
}

export async function purgeAgentTeamRun(runId: string): Promise<void> {
  const scope = captureDatabaseScope()
  const db = getDb()
  const children = await db.agentTeamChildRuns.where("runId").equals(runId).toArray()
  await purgeManagedChildSessions(children, scope)
  scope.assertActive()
  await purgeAgentTeamRunRows(runId, db, new Set(children.map((child) => child.sessionId)))
}

function agentTeamContentReferences(db: ReturnType<typeof getDb>) {
  return [db.agentTeamTrajectory, db.agentTeamEvidence, db.agentTeamRetrospectives] as const
}

/** The tables {@link deleteUnreferencedAgentTeamContent} holds. */
export function agentTeamContentTables(db: ReturnType<typeof getDb>) {
  return [...agentTeamContentReferences(db), db.agentTeamContentObjects]
}

/** The content these runs' rows name: what deleting the runs may leave unreferenced. */
export async function agentTeamRunContentHashes(
  runIds: readonly string[],
  db: ReturnType<typeof getDb>
): Promise<Set<string>> {
  const hashes = new Set<string>()
  if (runIds.length === 0) return hashes
  for (const table of agentTeamContentReferences(db)) {
    await (table as Table<{ contentHash?: string }, string>)
      .where("runId")
      .anyOf([...runIds])
      .each((row) => {
        if (row.contentHash) hashes.add(row.contentHash)
      })
  }
  return hashes
}

/**
 * Drop the content objects among `candidates` that no run names any more. An
 * object is addressed by its digest, so runs of several workspaces can share
 * one. Nothing is read when there is no candidate, and the search for
 * references ends once every candidate is known to be in use. Must run inside
 * a transaction holding {@link agentTeamContentTables}.
 */
export async function deleteUnreferencedAgentTeamContent(
  candidates: Iterable<string>,
  db: ReturnType<typeof getDb>
): Promise<void> {
  const orphaned = new Set(candidates)
  for (const table of agentTeamContentReferences(db)) {
    if (orphaned.size === 0) return
    await (table as Table<{ contentHash?: string }, string>)
      .toCollection()
      .until(() => orphaned.size === 0)
      .each((row) => {
        if (row.contentHash) orphaned.delete(row.contentHash)
      })
  }
  await db.agentTeamContentObjects.bulkDelete([...orphaned])
}

async function purgeAgentTeamRunRows(
  runId: string,
  db: ReturnType<typeof getDb>,
  cleanedSessionLinks: Set<string | undefined>
): Promise<void> {
  await db.transaction(
    "rw",
    [
      db.agentTeamRuns,
      db.agentTeamChildRuns,
      db.agentTeamTrajectory,
      db.agentTeamCheckpoints,
      db.agentTeamDecisions,
      db.agentTeamSteeringReceipts,
      db.agentTeamEvidence,
      db.agentTeamDeliveryGraphs,
      db.agentTeamDeliveryNodes,
      db.agentTeamRetrospectives,
      db.agentTeamContentObjects,
      db.runModelCalls,
    ],
    async () => {
      const candidateHashes = await agentTeamRunContentHashes([runId], db)
      const children = await db.agentTeamChildRuns.where("runId").equals(runId).toArray()
      if (
        children.some(
          (child) =>
            child.sessionId?.startsWith("cognia-gateway:") &&
            !cleanedSessionLinks.has(child.sessionId)
        )
      ) {
        throw new Error("Team tasks changed during native cleanup; retry deletion")
      }
      const graphIds = await db.agentTeamDeliveryGraphs.where("runId").equals(runId).primaryKeys()
      await Promise.all([
        db.agentTeamRuns.delete(runId),
        db.agentTeamChildRuns.where("runId").equals(runId).delete(),
        db.agentTeamTrajectory.where("runId").equals(runId).delete(),
        db.agentTeamCheckpoints.where("runId").equals(runId).delete(),
        db.agentTeamDecisions.where("runId").equals(runId).delete(),
        db.agentTeamSteeringReceipts.where("runId").equals(runId).delete(),
        db.agentTeamEvidence.where("runId").equals(runId).delete(),
        db.agentTeamDeliveryGraphs.where("runId").equals(runId).delete(),
        db.agentTeamDeliveryNodes.where("runId").equals(runId).delete(),
        db.agentTeamRetrospectives.where("runId").equals(runId).delete(),
        db.runModelCalls.where("runId").equals(`execution:team:${runId}`).delete(),
      ])
      if (graphIds.length > 0) {
        await db.agentTeamDeliveryNodes
          .where("graphId")
          .anyOf(graphIds as string[])
          .delete()
      }
      await deleteUnreferencedAgentTeamContent(candidateHashes, db)
    }
  )
}

export async function purgeAgentTeam(teamId: string): Promise<void> {
  const scope = captureDatabaseScope()
  const db = getDb()
  const runIds = (await db.agentTeamRuns.where("teamId").equals(teamId).toArray()).map(
    (run) => run.id
  )
  const children = runIds.length
    ? await db.agentTeamChildRuns.where("runId").anyOf(runIds).toArray()
    : []
  await purgeManagedChildSessions(children, scope)
  scope.assertActive()
  const cleanedSessionLinks = new Set(children.map((child) => child.sessionId))
  for (const runId of runIds) await purgeAgentTeamRunRows(runId, db, cleanedSessionLinks)
}

/**
 * Every Dexie table a team run's store operations touch; an atomic block
 * spans all of them so any combination of operations commits together.
 */
function teamRunTables() {
  const db = getDb()
  return [
    db.agentTeamRuns,
    db.agentTeamChildRuns,
    db.agentTeamTrajectory,
    db.agentTeamCheckpoints,
    db.agentTeamSteeringReceipts,
    db.agentTeamEvidence,
    db.agentTeamDecisions,
    db.agentTeamContentObjects,
  ]
}

/**
 * The app's {@link TeamRunStore} (ADR-0217). Operations called inside
 * `atomically` join its Dexie transaction (Dexie scopes nested calls to the
 * active transaction), so `tx` is the store itself. Content hashing awaits
 * WebCrypto, which an IndexedDB transaction cannot stay open across, so an
 * atomic block appends trajectory events without content.
 */
export const dexieTeamRunStore: TeamRunStore<AgentTeamExecutionConstraints> = {
  atomically: (operation) =>
    getDb().transaction("rw", teamRunTables(), () => operation(dexieTeamRunStore)),
  createRun: createAgentTeamRun,
  getRun: getAgentTeamRun,
  updateRun: updateAgentTeamRun,
  updateRunIfCurrent: updateAgentTeamRunIfCurrent,
  listRuns: listAgentTeamRuns,
  listRecoveryCandidates: listAgentTeamRecoveryCandidates,
  createChild: createAgentTeamChildRun,
  getChild: getAgentTeamChildRun,
  listChildren: listAgentTeamChildRuns,
  findLatestChild: findLatestAgentTeamChildRun,
  updateChild: updateAgentTeamChildRun,
  updateChildIfCurrent: updateAgentTeamChildRunIfCurrent,
  claimDispatchLease: claimAgentTeamDispatchLease,
  renewDispatchLease: renewAgentTeamDispatchLease,
  settleDispatchLease: settleAgentTeamDispatchLease,
  advanceRemoteEvent: advanceAgentTeamRemoteEvent,
  appendTrajectory: appendAgentTeamTrajectory,
  listTrajectory: listAgentTeamTrajectory,
  markCheckpoint: markAgentTeamCheckpoint,
  getLatestCheckpoint: getLatestAgentTeamCheckpoint,
  createSteeringReceipt: createAgentTeamSteeringReceipt,
  updateSteeringReceipt: updateAgentTeamSteeringReceipt,
  listPendingSteering: listPendingAgentTeamSteering,
  listSteeringReceipts: listAgentTeamSteeringReceipts,
  putEvidence: (evidence, content) =>
    putAgentTeamEvidenceContent(evidence, content?.data, content?.mimeType),
  getEvidence: getAgentTeamEvidence,
  listEvidence: listAgentTeamEvidence,
  putDecision: putAgentTeamDecision,
  getDecision: getAgentTeamDecision,
  listDecisions: listAgentTeamDecisions,
  getContent: getAgentTeamContent,
}
