"use client"

/**
 * In-memory mirror of today's per-provider spend (USD).
 *
 * The routing engine needs a SYNCHRONOUS read of today's spend to enforce
 * `ProviderConstraint.dailyCostBudget` without awaiting the database on the
 * send hot path. The durable rollup (`lib/db/provider-cost-daily.ts`) is the
 * authority: `installRoutingRuntime` hydrates the mirror from it once, and every
 * row the usage ledger commits snaps one provider to its committed total.
 */

import { create } from "zustand"

import { localDayString } from "@/lib/db/provider-cost-daily"

interface ProviderCostMirrorStore {
  /** The local day ("YYYY-MM-DD") the totals belong to. */
  day: string
  /** That day's spend per provider in USD. */
  totalsByProvider: Record<string, number>
  /** Replace the totals wholesale (boot hydration from the database). */
  hydrate: (totals: Record<string, number>, day: string) => void
  /**
   * Snap one provider's total to the value the ledger committed. A commit for a
   * newer day starts that day's bucket; one for an older day (a turn that landed
   * just before local midnight) says nothing about today and is ignored.
   */
  reconcileProvider: (providerId: string, day: string, totalUsd: number) => void
  /** Synchronous read for the routing engine. 0 for an unknown provider or a past day. */
  getTodaySpend: (providerId: string, now?: number) => number
  reset: () => void
}

export const useProviderCostMirrorStore = create<ProviderCostMirrorStore>((set, get) => ({
  day: "",
  totalsByProvider: {},

  hydrate: (totals, day) => set({ totalsByProvider: { ...totals }, day }),

  reconcileProvider: (providerId, day, totalUsd) => {
    if (!providerId || !day || !Number.isFinite(totalUsd) || totalUsd < 0) return
    set((s) => {
      // "YYYY-MM-DD" sorts as time does; "" (never hydrated) sorts first.
      if (day < s.day) return s
      const totals = day === s.day ? s.totalsByProvider : {}
      return { day, totalsByProvider: { ...totals, [providerId]: totalUsd } }
    })
  },

  getTodaySpend: (providerId, now) => {
    const { day, totalsByProvider } = get()
    return day === localDayString(now) ? (totalsByProvider[providerId] ?? 0) : 0
  },

  reset: () => set({ day: "", totalsByProvider: {} }),
}))
