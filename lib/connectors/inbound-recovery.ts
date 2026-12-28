/**
 * Inbound messages that stalled mid-flight, as the person sees them, and their
 * decision on one, kept here or by the paired Host.
 */

import type { ConnectorInboundJobRow } from "@/lib/db/connector-types"
import { transport } from "@/lib/tauri/transport-instance"
import {
  AUTOMATED_ROOM_TURN_LOST_RECEIVER,
  automatedRoomTurnOf,
  type AutomatedRoomTurnReceiver,
} from "./room/automated-room-turn"

export type InboundRecoveryJob = Pick<
  ConnectorInboundJobRow,
  "id" | "conversationKey" | "sourceMessageId" | "executionRunId" | "recoveryReason" | "updatedAt"
> & {
  /** Set for a result this Host owed somebody, not a message from the platform. */
  receiver?: AutomatedRoomTurnReceiver
  /**
   * Set when only these workflows, by name, did not get the message. The chat's
   * own answer to it is not part of the decision.
   */
  workflows?: string[]
}

/** Tells a message's workflows apart from the message itself, which may wait too. */
const WORKFLOWS_ID_PREFIX = "workflows:"

/** The inbound row a job is about. */
export function recoveryRowId(jobId: string): string {
  return jobId.startsWith(WORKFLOWS_ID_PREFIX) ? jobId.slice(WORKFLOWS_ID_PREFIX.length) : jobId
}

/** What a person needs to decide. The envelope and recovery anchor stay where the job is. */
export function toInboundRecoveryJob(row: ConnectorInboundJobRow): InboundRecoveryJob {
  const { id, sourceMessageId, conversationKey, recoveryReason, executionRunId, updatedAt } = row
  const receiver = automatedRoomTurnOf(row.event)?.receiver
  return {
    id,
    sourceMessageId,
    conversationKey,
    recoveryReason,
    executionRunId,
    updatedAt,
    ...(receiver ? { receiver } : {}),
  }
}

async function toFailedWorkflowJob(row: ConnectorInboundJobRow): Promise<InboundRecoveryJob> {
  const { getDb } = await import("@/lib/db/schema")
  const ids = [...new Set(Object.values(row.automationFanOut!.failedWorkflows!))]
  const workflows = await getDb().workflows.bulkGet(ids)
  return {
    id: `${WORKFLOWS_ID_PREFIX}${row.id}`,
    sourceMessageId: row.sourceMessageId,
    conversationKey: row.conversationKey,
    recoveryReason: "workflow_start_failed",
    updatedAt: row.automationFanOut!.failedAt!,
    workflows: ids.map((id, index) => workflows[index]?.name || id),
  }
}

/** What waits for a person here: in one conversation, or in all of them. */
export async function listInboundRecoveryJobs(
  conversationKey?: string
): Promise<InboundRecoveryJob[]> {
  const { getDb } = await import("@/lib/db/schema")
  const { conversationInboundJobs, listFailedWorkflowHandOffs } =
    await import("@/lib/db/connector-inbound-jobs")
  const [stalled, unstarted] = await Promise.all([
    conversationKey === undefined
      ? getDb().connectorInboundJobs.where("status").equals("recovery_required").toArray()
      : conversationInboundJobs(conversationKey, "recovery_required").toArray(),
    listFailedWorkflowHandOffs(),
  ])
  return [
    ...stalled.map(toInboundRecoveryJob),
    ...(await Promise.all(
      unstarted
        .filter((row) => conversationKey === undefined || row.conversationKey === conversationKey)
        .map(toFailedWorkflowJob)
    )),
  ]
}

/** A result whose chat or member is gone: there is no run to continue, only somebody else to give it to. */
export const lostReceiver = (job: InboundRecoveryJob): boolean =>
  job.recoveryReason === AUTOMATED_ROOM_TURN_LOST_RECEIVER

/** What became of a decision. A Host older than the codes sends no `reason`. */
export interface InboundRecoveryOutcome {
  changed: boolean
  reason?: string
}

/**
 * Carry out a decision on a job this device's own runtime keeps. It holds only
 * for the state the person saw (`updatedAt`): once somebody else retried and it
 * failed again, that is another failure and needs another decision.
 */
export async function resolveLocalRecovery(
  job: Pick<InboundRecoveryJob, "id" | "executionRunId" | "updatedAt">,
  action: "continue" | "retry" | "dismiss",
  audit?: { callerDeviceId?: string }
): Promise<InboundRecoveryOutcome> {
  const {
    continueConnectorInboundJobSafely,
    decideFailedWorkflowHandOff,
    retryConnectorInboundJobFromStart,
    dismissConnectorInboundJobRecovery,
  } = await import("@/lib/db/connector-inbound-jobs")
  const rowId = recoveryRowId(job.id)
  if (rowId !== job.id) {
    if (action === "continue") return { changed: false, reason: "inbound-job-not-recoverable" }
    const changed = await decideFailedWorkflowHandOff(rowId, action, {
      failedAt: job.updatedAt,
      ...(audit ? { audit } : {}),
    })
    if (!changed) return { changed: false, reason: "inbound-job-not-recoverable" }
    if (action === "retry") {
      const { getBus } = await import("./bus")
      void getBus()
        .resumeAutomationFanOuts()
        // The receipt stays pending; the connector's own clock comes back to it.
        .catch((error) => console.warn("[inbound-recovery] starting workflows failed", error))
    }
    return { changed: true }
  }
  const options = { expectedUpdatedAt: job.updatedAt, ...(audit ? { audit } : {}) }
  if (action === "continue") {
    const { resumeCrashedAgentRun } = await import("@/lib/ai/agent/recovery/reconcile-crashed-runs")
    const outcome = await resumeCrashedAgentRun(job.executionRunId ?? "", {
      continueInboundJob: (target, anchor) =>
        target === job.id
          ? continueConnectorInboundJobSafely(job.id, { ...options, ...anchor })
          : Promise.resolve(false),
    })
    if (!outcome.resumed) return { changed: false, reason: outcome.reason }
  } else {
    const changed =
      action === "retry"
        ? await retryConnectorInboundJobFromStart(job.id, { ...options, confirmed: true })
        : await dismissConnectorInboundJobRecovery(job.id, options)
    if (!changed) return { changed: false, reason: "inbound-job-not-recoverable" }
  }
  if (action !== "dismiss") {
    const { getBus } = await import("./bus")
    await getBus().resumeInboundJob(job.id)
  }
  return { changed: true }
}

const listeners = new Set<() => void>()

/** Told after each decision: the Host pushes no event for one. */
export function onRemoteRecoveryResolved(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Whether the Host took the decision, and why not when it refused. */
export async function resolveRemoteRecovery(
  job: InboundRecoveryJob,
  action: "continue" | "retry" | "dismiss"
): Promise<InboundRecoveryOutcome> {
  const { id, conversationKey, updatedAt } = job
  try {
    return await transport.call<InboundRecoveryOutcome>(
      "connector_inbound_recovery_resolve",
      {
        id,
        conversationKey,
        updatedAt,
        action,
        ...(action === "retry" ? { confirmed: true } : {}),
      },
      { idempotencyKey: crypto.randomUUID() }
    )
  } finally {
    for (const listener of [...listeners]) listener()
  }
}
