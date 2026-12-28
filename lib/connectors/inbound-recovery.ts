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
    retryConnectorInboundJobFromStart,
    dismissConnectorInboundJobRecovery,
  } = await import("@/lib/db/connector-inbound-jobs")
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
