/**
 * How a run's notification ledger reads: the status of the whole from its
 * channels, and what became of a channel that was left in the outbound queue.
 */

import type { OutboundJobRow } from "@/lib/db/connector-types"
import type { TaskChannelDeliveryRecord, TaskDeliveryStatus } from "@/types/scheduler"

export function aggregateDeliveryStatus(
  channels: readonly Pick<TaskChannelDeliveryRecord, "status">[]
): TaskDeliveryStatus {
  const delivered = channels.filter((c) => c.status === "delivered").length
  const queued = channels.filter((c) => c.status === "queued").length
  const failed = channels.filter((c) => c.status === "failed").length
  if (failed > 0 && delivered + queued > 0) return "partial"
  if (failed > 0) return "failed"
  // Nothing is confirmed while a channel still waits in the outbound queue.
  if (queued > 0) return "queued"
  if (delivered > 0) return "delivered"
  return "skipped"
}

/**
 * A queued channel, as its outbound job stands now. `job` is the row that
 * carries the delivery, after any reroute; `undefined` when the queue holds
 * none under that id.
 */
export function settleQueuedChannel(
  record: TaskChannelDeliveryRecord,
  job: Pick<OutboundJobRow, "status" | "updatedAt" | "lastError"> | undefined
): TaskChannelDeliveryRecord {
  if (record.status !== "queued") return record
  if (!job) return { ...record, reason: "queue-record-gone" }
  switch (job.status) {
    case "sent":
      return {
        ...record,
        status: "delivered",
        ...(job.updatedAt !== undefined ? { deliveredAt: job.updatedAt } : {}),
      }
    case "deadlettered":
      return {
        ...record,
        status: "failed",
        ...(job.lastError ? { error: job.lastError } : {}),
      }
    case "delivery_unknown":
      return { ...record, reason: "platform-unconfirmed" }
    default:
      return record
  }
}
