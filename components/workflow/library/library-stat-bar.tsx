"use client"

/**
 * LibraryStatBar — how many workflows are deployed or still drafts, and how
 * production runs went (`lib/db/workflow-stats.ts`). Hidden while there is
 * nothing to count, so a fresh install does not open on a row of zeros.
 */

import { useSyncExternalStore } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useFormatter, useTranslations } from "next-intl"
import { activeDatabaseEpoch, activeDatabaseName, onActiveDatabaseChange } from "@/lib/db/schema"
import { getProductionRunStats, getWorkflowInventory } from "@/lib/db/workflow-stats"

const subscribeActiveDb = (onStoreChange: () => void) => onActiveDatabaseChange(onStoreChange)
const getActiveDbScope = () => `${activeDatabaseName()}:${activeDatabaseEpoch()}`

export function LibraryStatBar() {
  const t = useTranslations("workflows.library.statBar")
  const fmt = useFormatter()
  const dbScope = useSyncExternalStore(subscribeActiveDb, getActiveDbScope, getActiveDbScope)
  // Apart, so a finished run does not read every workflow again.
  const runs = useLiveQuery(
    () => getProductionRunStats(Date.now()).catch(() => null),
    [dbScope],
    null
  )
  const inventory = useLiveQuery(() => getWorkflowInventory().catch(() => null), [dbScope], null)

  if (!runs || !inventory) return null
  if (inventory.deployed + inventory.drafts + runs.finished7d + runs.failedToday === 0) return null

  return (
    <div className="grid grid-cols-2 gap-2 border-b px-6 py-3 sm:grid-cols-4">
      <Card label={t("deployed")} value={fmt.number(inventory.deployed)} />
      <Card label={t("drafts")} value={fmt.number(inventory.drafts)} />
      <Card
        label={t("successRate")}
        value={runs.successRate === null ? "—" : fmt.number(runs.successRate, { style: "percent" })}
        detail={t("successRateOf", { count: runs.finished7d })}
      />
      <Card
        label={t("failedToday")}
        value={fmt.number(runs.failedToday)}
        emphasize={runs.failedToday > 0}
      />
    </div>
  )
}

function Card({
  label,
  value,
  detail,
  emphasize,
}: {
  label: string
  value: string
  detail?: string
  emphasize?: boolean
}) {
  return (
    <div className="rounded-md border border-transparent bg-card/50 shadow-(--card-shadow) px-3 py-2">
      <p className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</p>
      <p
        className={
          "text-lg font-semibold tabular-nums " +
          (emphasize ? "text-wf-status-failed" : "text-foreground")
        }
      >
        {value}
        {detail ? (
          <span className="ml-2 text-xs font-normal text-muted-foreground">{detail}</span>
        ) : null}
      </p>
    </div>
  )
}
