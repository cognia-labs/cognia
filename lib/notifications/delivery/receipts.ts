// Notification V2 receipt projection — maps an outbound job's outcome onto
// the owning delivery intent, and appends the attempt evidence.
//
// The governed intent and its outbound job share `operationKey`
// (`outboundQueue.notificationOperationKey`), but their lifecycles are
// deliberately separate: the outbound RUNNER owns the network send + retry,
// while the intent is the durable *intent* the operator reads. The receipt
// projector is the bridge — it watches notification-sourced jobs and folds
// their status back onto the intent + an append-only attempt.
//
// Idempotent by construction: a job's status projects onto the intent's
// state machine monotonically, and a TERMINAL projection (accepted / failed
// / delivery-unknown) is applied once — a re-sweep sees the intent already
// terminal and skips. A crash between "job sent" and "intent updated" is
// recovered here from the job's own evidence — the reconciler never re-sends
// to make the intent look right.
//
// Error → outcome mapping honors the design's classification table:
//   429/Retry-After → rate-limited   token → auth-failed   missing target →
//   invalid-target   timeout → timeout-unknown   else → network-error.

import { getDb } from "@/lib/db/schema"
import type { OutboundJobRow } from "@/lib/db/connector-types"
import type {
  NotificationAttemptOutcome,
  NotificationIntentStatus,
} from "@/types/notifications/delivery"
import {
  appendDeliveryAttempt,
  getIntentByOperationKey,
  listAttemptsForIntent,
  transitionIntent,
  TERMINAL_INTENT_STATUSES,
} from "@/lib/db/notification-delivery"
import { commitPublicationRender, getPublication } from "@/lib/db/notification-publications"
import { resolveOutboundJobFollowingReroutes } from "@/lib/db/outbound-jobs"

/** How an outbound job's lastErrorCode classifies for the attempt log. */
export function classifyOutboundError(job: OutboundJobRow): NotificationAttemptOutcome {
  const code = (job.lastErrorCode ?? "").toLowerCase()
  if (code.includes("rate") || code.includes("429") || code.includes("retry_after")) {
    return "rate-limited"
  }
  if (
    code.includes("auth") ||
    code.includes("token") ||
    code.includes("401") ||
    code.includes("403")
  ) {
    return "auth-failed"
  }
  if (
    code.includes("not_found") ||
    code.includes("invalid_target") ||
    code.includes("forbidden_chat")
  ) {
    return "invalid-target"
  }
  if (code.includes("content") || code.includes("payload") || code.includes("bad_request")) {
    return "content-rejected"
  }
  if (code.includes("timeout") || code.includes("unknown")) {
    return "timeout-unknown"
  }
  return "network-error"
}

/** The intent status a terminal job status projects to. */
function intentStatusForTerminalJob(
  job: OutboundJobRow
): { status: NotificationIntentStatus; outcome: NotificationAttemptOutcome } | null {
  switch (job.status) {
    case "sent":
      return { status: "accepted", outcome: "accepted" }
    case "deadlettered": {
      const outcome = classifyOutboundError(job)
      return outcome === "invalid-target" ||
        outcome === "auth-failed" ||
        outcome === "content-rejected"
        ? { status: "rejected", outcome }
        : { status: "failed", outcome }
    }
    case "delivery_unknown":
      return { status: "delivery-unknown", outcome: "timeout-unknown" }
    default:
      return null
  }
}

/**
 * Project ONE outbound job's status onto its notification intent. Returns
 * the transition applied, or `null` when nothing changed (non-notification
 * job, no intent, or already projected). Safe to re-run — terminal
 * projections are idempotent.
 */
export async function projectOutboundJobReceipt(
  job: OutboundJobRow,
  now = Date.now()
): Promise<{ intentId: string; status: NotificationIntentStatus } | null> {
  // L11: A rerouted original row is dead-lettered only because a sibling bot
  // took over delivery. Follow `reroutedToJobId` to the active/final sibling
  // so the intent is never falsely marked failed.
  let effectiveJob = job
  if (effectiveJob.status === "deadlettered" && effectiveJob.reroutedToJobId) {
    const followed = await resolveOutboundJobFollowingReroutes(effectiveJob.reroutedToJobId)
    if (!followed) return null
    effectiveJob = followed
  }
  const operationKey = effectiveJob.notificationOperationKey ?? job.notificationOperationKey
  if (!operationKey) return null
  const intent = await getIntentByOperationKey(operationKey)
  if (!intent) return null

  // Terminal job → terminal intent + one attempt. Idempotent: if the intent
  // is already terminal this exact evidence is already recorded — EXCEPT when
  // an operator cancelled the intent while the runner already reached `sent`
  // or `delivery_unknown` on the wire (F04), where late platform receipt
  // evidence must still be appended once without losing the cancel state.
  const terminal = intentStatusForTerminalJob(effectiveJob)
  if (terminal) {
    if (TERMINAL_INTENT_STATUSES.includes(intent.status)) {
      if (
        intent.status === "cancelled" &&
        (effectiveJob.status === "sent" || effectiveJob.status === "delivery_unknown")
      ) {
        const existingAttempts = await listAttemptsForIntent(intent.id)
        if (existingAttempts.some((a) => a.outboundJobId === effectiveJob.id)) return null
        await appendDeliveryAttempt({
          intentId: intent.id,
          outcome: terminal.outcome,
          ...(terminal.outcome === "accepted" && effectiveJob.platformMessageId
            ? { receipt: { platformMessageId: effectiveJob.platformMessageId } }
            : {}),
          ...(effectiveJob.lastErrorCode ? { errorCode: effectiveJob.lastErrorCode } : {}),
          startedAt: effectiveJob.claimedAt ?? effectiveJob.updatedAt ?? now,
          outboundJobId: effectiveJob.id,
        })
        return { intentId: intent.id, status: intent.status }
      }
      return null
    }
    const db = getDb()
    const applied = await db.transaction(
      "rw",
      [db.notificationDeliveryIntents, db.notificationDeliveryAttempts],
      async () => {
        const moved = await transitionIntent(
          intent.id,
          ["prepared", "queued", "sending"],
          {
            status: terminal.status,
          },
          db
        )
        if (!moved) return null
        await appendDeliveryAttempt(
          {
            intentId: intent.id,
            outcome: terminal.outcome,
            ...(terminal.outcome === "accepted" && effectiveJob.platformMessageId
              ? { receipt: { platformMessageId: effectiveJob.platformMessageId } }
              : {}),
            ...(effectiveJob.lastErrorCode ? { errorCode: effectiveJob.lastErrorCode } : {}),
            startedAt: effectiveJob.claimedAt ?? effectiveJob.updatedAt ?? now,
            outboundJobId: effectiveJob.id,
          },
          db
        )
        return moved
      }
    )
    if (!applied) return null

    // Fold the platform receipt onto the publication — the message handle +
    // accepted content hash are the "what the platform acknowledged" truth.
    if (terminal.status === "accepted" && intent.publicationId) {
      const pub = await getPublication(intent.publicationId)
      if (pub) {
        await commitPublicationRender(pub.id, pub.renderedRevision, {
          platformMessageId: effectiveJob.platformMessageId,
          acceptedContentHash: intent.payload.contentHash,
        })
      }
    }
    return { intentId: intent.id, status: terminal.status }
  }

  // Non-terminal status sync — `sending`/`pending`/`failed`(retrying) mirror
  // onto the intent's live status without appending an attempt.
  const mirror: NotificationIntentStatus | null =
    effectiveJob.status === "sending"
      ? "sending"
      : effectiveJob.status === "pending" || effectiveJob.status === "failed"
        ? "queued"
        : null
  if (!mirror || intent.status === mirror) return null
  const moved = await transitionIntent(intent.id, ["prepared", "queued", "sending"], {
    status: mirror,
  })
  return moved ? { intentId: intent.id, status: mirror } : null
}

/**
 * The reconciler's receipt sweep — scan UNSETTLED connector intents (not old
 * terminal `outboundQueue` rows, which would starve newer `queued` intents
 * behind the 128-row batch cap — F06), look up each intent's job, and fold
 * its outcome onto the intent.
 */
export async function reconcileNotificationReceipts(opts?: {
  now?: number
  limit?: number
  scopeKey?: string
  signal?: AbortSignal
}): Promise<{ projected: number; scanned: number }> {
  const now = opts?.now ?? Date.now()
  const limit = opts?.limit ?? 128
  const db = getDb()
  if (opts?.signal?.aborted) return { projected: 0, scanned: 0 }

  const unsettledIntents = await db.notificationDeliveryIntents
    .where("status")
    .anyOf("prepared", "queued", "sending")
    .filter(
      (i) =>
        i.targetAddress.kind === "connector" &&
        (!opts?.scopeKey || i.scopeKey.startsWith(opts.scopeKey))
    )
    .limit(limit)
    .toArray()

  let projected = 0
  for (const intent of unsettledIntents) {
    if (opts?.signal?.aborted || getDb() !== db) break
    const rawJob = intent.outboundJobId
      ? await resolveOutboundJobFollowingReroutes(intent.outboundJobId)
      : await db.outboundQueue.where("notificationOperationKey").equals(intent.operationKey).first()
    const job =
      rawJob ??
      (await db.outboundQueue.where("notificationOperationKey").equals(intent.operationKey).first())
    if (!job) continue
    if (
      job.status !== "sent" &&
      job.status !== "deadlettered" &&
      job.status !== "delivery_unknown"
    ) {
      continue
    }
    if (await projectOutboundJobReceipt(job, now)) projected += 1
  }
  return { projected, scanned: unsettledIntents.length }
}
