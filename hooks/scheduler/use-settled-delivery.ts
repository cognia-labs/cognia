"use client"

import { useMemo } from "react"
import { useLiveQuery } from "dexie-react-hooks"

import { readOutboundDeliveryJobs } from "@/lib/db/outbound-jobs"
import { queuedJobIds, settledDelivery } from "@/lib/scheduler/delivery-status"
import type { TaskExecutionDeliverySummary } from "@/types/scheduler"
import type { ScheduledItemKind } from "@/types/scheduler/unified"
import { useSchedulerHostTarget } from "./use-scheduler-host-target"

/**
 * A run's delivery ledger with its queued channels read from the outbound
 * queue as it is now: the ledger is written when the message is handed over,
 * the platform answers later.
 */
export function useSettledDelivery(
  delivery: TaskExecutionDeliverySummary | undefined,
  kind?: ScheduledItemKind
): TaskExecutionDeliverySummary | undefined {
  const { target } = useSchedulerHostTarget()
  const paired = target === "paired" && (kind === "app" || kind === "plugin")
  const jobIds = useMemo(() => (paired ? [] : queuedJobIds(delivery)), [paired, delivery])
  const jobs = useLiveQuery(
    () => (jobIds.length ? readOutboundDeliveryJobs(jobIds) : undefined),
    [JSON.stringify(jobIds)]
  )

  return useMemo(() => {
    if (paired || !delivery || !jobs?.size) return delivery
    return settledDelivery(delivery, jobs)
  }, [paired, delivery, jobs])
}
