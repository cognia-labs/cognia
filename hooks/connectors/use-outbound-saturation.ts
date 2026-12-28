"use client"

/**
 * Adapters that refused messages in the last 24h because too many were waiting.
 *
 * `enqueueOutbound` refuses a message once its adapter has
 * `OUTBOUND_QUEUE_SOFT_CAP` waiting, with one `outbound.queue_capped` audit entry
 * each. A single one is already a message that never went out.
 *
 * Extracted from `outbound-saturation-banner.tsx`. Dismiss is the shared
 * `useDismissableNoticeSet` machine, pointed at `sessionStorage` rather than
 * `localStorage`: this failing set is short-lived and should reset on its own
 * once messages are taken again.
 */

import { useMemo } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { getDb } from "@/lib/db/schema"
import type { AuditEntry } from "@cognia/plugin-contract/types/connectors/audit"
import { useDismissableNoticeSet } from "./use-dismissable-notice-set"

const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000
const DISMISS_KEY = "inbox.outboundSaturationBanner.dismiss"

export interface SaturatedAdapter {
  adapterId: string
  cappedCount: number
  lastAt: number
}

export interface OutboundSaturationResult {
  adapters: SaturatedAdapter[]
  dismiss: () => void
}

export function useOutboundSaturation(): OutboundSaturationResult {
  // The window is small (24h × N adapters), so grouping here beats a
  // per-adapter live-query fan-out.
  const recent = useLiveQuery<AuditEntry[]>(() => {
    if (typeof window === "undefined") return Promise.resolve([])
    return getDb()
      .connectorAudit.where("at")
      .above(Date.now() - RECENT_WINDOW_MS)
      .filter((row) => row.kind === "outbound.queue_capped")
      .toArray()
  }, [])

  const saturated = useMemo<SaturatedAdapter[]>(() => {
    if (!recent || recent.length === 0) return []
    const byAdapter = new Map<string, SaturatedAdapter>()
    for (const row of recent) {
      const prior = byAdapter.get(row.adapterId)
      if (prior) {
        prior.cappedCount += 1
        if (row.at > prior.lastAt) prior.lastAt = row.at
      } else {
        byAdapter.set(row.adapterId, { adapterId: row.adapterId, cappedCount: 1, lastAt: row.at })
      }
    }
    return Array.from(byAdapter.values()).sort((a, b) => b.lastAt - a.lastAt)
  }, [recent])

  const affected = useMemo(() => saturated.map((s) => s.adapterId), [saturated])
  const { hidden, dismiss } = useDismissableNoticeSet(DISMISS_KEY, "session", affected)

  return { adapters: hidden ? [] : saturated, dismiss }
}
