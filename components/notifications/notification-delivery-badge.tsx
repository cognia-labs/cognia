"use client"

// Per-record external-delivery status. When a notification fact carries a
// `logicalKey`, this badge lazy-loads the durable intents the coordinator
// minted for it and surfaces the aggregate outcome — how many deliveries were
// attempted and the most severe status among them. Nothing renders when the
// fact never left the app (no intents), so legacy records stay clean.

import Dexie from "dexie"
import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import {
  CheckCheckIcon,
  CircleAlertIcon,
  CircleHelpIcon,
  LoaderIcon,
  SendIcon,
  type LucideIcon,
} from "lucide-react"
import { cn } from "@/lib/utils"
import { listNotificationDeliveries } from "@/lib/notifications/api"
import type { NotificationIntentStatus } from "@cognia/plugin-contract/types/notifications/delivery"

type Aggregate = "pending" | "accepted" | "failed" | "unknown" | "mixed"

const AGGREGATE_ICON: Record<Aggregate, LucideIcon> = {
  pending: SendIcon,
  accepted: CheckCheckIcon,
  failed: CircleAlertIcon,
  unknown: CircleHelpIcon,
  mixed: LoaderIcon,
}

const AGGREGATE_CLASS: Record<Aggregate, string> = {
  pending: "text-muted-foreground",
  accepted: "text-emerald-600 dark:text-emerald-400",
  failed: "text-destructive",
  unknown: "text-amber-600 dark:text-amber-400",
  mixed: "text-amber-600 dark:text-amber-400",
}

function aggregate(
  intents: { status: NotificationIntentStatus }[]
): { count: number; agg: Aggregate } | null {
  const live = intents.filter(
    (i) => i.status !== "superseded" && i.status !== "cancelled" && i.status !== "expired"
  )
  if (live.length === 0) return null
  const anyPending = live.some(
    (i) => i.status === "prepared" || i.status === "queued" || i.status === "sending"
  )
  const anyFailed = live.some((i) => i.status === "failed" || i.status === "rejected")
  const anyUnknown = live.some((i) => i.status === "delivery-unknown")
  let agg: Aggregate
  if (anyPending && (anyFailed || anyUnknown)) agg = "mixed"
  else if (anyFailed) agg = "failed"
  else if (anyUnknown) agg = "unknown"
  else if (anyPending) agg = "pending"
  else agg = "accepted"
  return { count: live.length, agg }
}

export function NotificationDeliveryBadge({ logicalKey }: { logicalKey: string }) {
  const t = useTranslations("notificationCenter.delivery")
  const [state, setState] = useState<{ count: number; agg: Aggregate } | null>(null)

  useEffect(() => {
    let cancelled = false
    if (!Dexie.dependencies.indexedDB) {
      void listNotificationDeliveries(logicalKey)
        .then((intents) => {
          if (!cancelled) setState(aggregate(intents))
        })
        .catch(() => {
          if (!cancelled) setState(null)
        })
      return () => {
        cancelled = true
      }
    }
    const sub = Dexie.liveQuery(() => listNotificationDeliveries(logicalKey)).subscribe({
      next: (intents) => {
        if (cancelled) return
        setState(aggregate(intents))
      },
      error: () => {
        /* diagnostics are best-effort — a failed read hides the badge */
        if (!cancelled) setState(null)
      },
    })
    return () => {
      cancelled = true
      sub.unsubscribe()
    }
  }, [logicalKey])

  if (!state) return null
  const Icon = AGGREGATE_ICON[state.agg]
  return (
    <span
      data-testid="delivery-badge"
      data-status={state.agg}
      title={t(`status.${state.agg}`, { count: state.count })}
      className={cn(
        "flex shrink-0 items-center gap-0.5 rounded-pill bg-muted px-1.5 text-[10px] leading-4",
        AGGREGATE_CLASS[state.agg]
      )}
    >
      <Icon aria-hidden className="size-2.5" />
      {t(`short.${state.agg}`, { count: state.count })}
    </span>
  )
}
