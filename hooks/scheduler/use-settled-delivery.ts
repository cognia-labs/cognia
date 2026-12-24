"use client"

import { useMemo } from "react"
import { useLiveQuery } from "dexie-react-hooks"

import { resolveOutboundJobFollowingReroutes } from "@/lib/db/outbound-jobs"
import { aggregateDeliveryStatus, settleQueuedChannel } from "@/lib/scheduler/delivery-status"
import type { TaskExecutionDeliverySummary } from "@/types/scheduler"

/**
 * A run's delivery ledger with its queued channels read from the outbound
 * queue as it is now: the ledger is written when the message is handed over,
 * the platform answers later.
 */
export function useSettledDelivery(
  delivery: TaskExecutionDeliverySummary | undefined
): TaskExecutionDeliverySummary | undefined {
  const jobIds = useMemo(
    () =>
      (delivery?.channels ?? []).flatMap((record) =>
        record.status === "queued" && record.outboundJobId ? [record.outboundJobId] : []
      ),
    [delivery]
  )
  const jobs = useLiveQuery(
    async () =>
      new Map(
        await Promise.all(
          jobIds.map(async (id) => [id, await resolveOutboundJobFollowingReroutes(id)] as const)
        )
      ),
    [jobIds.join("\n")]
  )

  return useMemo(() => {
    if (!delivery || !jobs) return delivery
    const channels = delivery.channels.map((record) =>
      record.outboundJobId && jobs.has(record.outboundJobId)
        ? settleQueuedChannel(record, jobs.get(record.outboundJobId))
        : record
    )
    return { ...delivery, channels, status: aggregateDeliveryStatus(channels) }
  }, [delivery, jobs])
}
