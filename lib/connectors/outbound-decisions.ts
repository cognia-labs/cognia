/**
 * What a person decides about one outbound message, from whichever surface shows
 * it: send it again, or say what became of one nobody knows the fate of.
 */

import {
  resolveUnknownDelivery,
  retryOutboundJob,
  type RetryableOutboundStatus,
} from "@/lib/db/outbound-jobs"
import { getDb } from "@/lib/db/schema"
import { appendAudit } from "./audit"

/** What a person may say about a message whose delivery is unknown. */
export type UnknownDeliveryDecision = "delivered" | "abandoned" | "resend"

/**
 * Queue a message again and record that a person asked for it. False when it
 * moved on meanwhile, so nothing was queued.
 */
export async function resendOutboundJob(
  jobId: string,
  expected: RetryableOutboundStatus
): Promise<boolean> {
  const lastErrorCode = (await getDb().outboundQueue.get(jobId))?.lastErrorCode
  const queued = await retryOutboundJob(jobId, expected)
  if (!queued) return false
  await appendAudit({
    adapterId: queued.adapterId,
    kind: "outbound.replayed",
    at: Date.now(),
    conversationKey: queued.conversationKey,
    fields: { jobId, lastErrorCode },
  }).catch(() => undefined)
  return true
}

/** False when somebody else, or the platform, answered first. */
export function decideUnknownDelivery(
  jobId: string,
  decision: UnknownDeliveryDecision
): Promise<boolean> {
  return decision === "resend"
    ? resendOutboundJob(jobId, "delivery_unknown")
    : resolveUnknownDelivery(jobId, decision)
}
