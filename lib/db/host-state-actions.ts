// When a `hostStateActions` receipt is settled. The HostState ledger
// (`lib/sync/host-state-store.ts`) owns the rows and their lifecycle; the rule
// lives in the data layer because the storage retention sweep
// (`lib/storage/retention.ts`), which sits below the ledger, applies it too
// before it prunes a row.

import type { HostStateActionRow } from "@/lib/sync/host-state-store"

/** Whether a row still owes the Host any work. */
export function hostStateActionHasPendingWork(
  row: Pick<
    HostStateActionRow,
    "dispatchState" | "broadcastState" | "summaryState" | "asideContextRetirement"
  >
): boolean {
  return (
    row.dispatchState === "pending" ||
    row.dispatchState === "failed" ||
    row.broadcastState === "pending" ||
    row.summaryState === "pending" ||
    (row.asideContextRetirement?.asideIds.length ?? 0) > 0
  )
}
