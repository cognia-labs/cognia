/**
 * How a run's notification ledger reads: the status of the whole from its
 * channels, and what became of a channel that was left in the outbound queue.
 */

import type { TaskExecution } from "@/types/scheduler"

export {
  aggregateDeliveryStatus,
  deliveryChannelKey,
  mergeDeliverySummary,
  queuedJobIds,
  settleQueuedChannel,
  settledDelivery,
} from "@/lib/db/scheduled-delivery"

export function awaitsAcceptance(
  execution: Pick<TaskExecution, "terminalReason" | "output">
): boolean {
  return (
    execution.terminalReason === "needs-approval" && execution.output?.awaitingAcceptance === true
  )
}
