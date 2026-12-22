"use client"

/**
 * Plugins to suggest in Discover, from how the installed ones are used.
 *
 * Reads only this account's local telemetry and the registry entries already
 * on the page: it asks no server, and what it derives is not sent or stored.
 * Usage is read once per account, not live, so a flush while the person is
 * looking cannot reorder the cards under the pointer.
 */

import { useEffect, useMemo, useState } from "react"
import { loggers } from "@cognia/logging"

import type { PluginRow } from "@/lib/db/plugin-types"
import { pluginEntryKey } from "@/lib/plugin/package/entry-identity"
import { listPluginUsageSummaries, type PluginUsageSummary } from "@/lib/plugin/telemetry/query"
import {
  RECOMMENDATION_RANGE,
  rankPluginRecommendations,
  type PluginRecommendation,
} from "@/lib/plugin/utils/analytics"
import { useAccountStore } from "@/stores/account/account-store"
import { usePluginMarketplaceStore } from "@/stores/plugin-runtime/plugin-marketplace-store"

import { evaluatePluginEnableGate, useEffectivePluginRuntimeProfile } from "./use-plugin-enable-gate"
import type { PluginMarketplaceEntry } from "./use-plugin-marketplace"

/** Most recommendations shown at once. */
export const MAX_RECOMMENDATIONS = 3

type RecommendableEntry = PluginMarketplaceEntry & {
  capabilities?: readonly string[]
  manifest?: { capabilities?: readonly string[] } & Record<string, unknown>
}

export interface RecommendedPlugin {
  entry: PluginMarketplaceEntry
  recommendation: PluginRecommendation
  /** The used plugin the reason names. */
  usedPlugin: Pick<PluginRow, "id" | "name" | "manifest">
}

export interface UsePluginRecommendations {
  recommended: RecommendedPlugin[]
  /** Keys that would be suggested had the person not hidden them. */
  hiddenKeys: string[]
}

export function usePluginRecommendations(options: {
  /** Registry entries at hand; repeats are fine. */
  entries: readonly PluginMarketplaceEntry[]
  /** Installed plugins; `undefined` while they are still being read. */
  installed: readonly PluginRow[] | undefined
}): UsePluginRecommendations {
  const { entries, installed } = options
  const profile = useEffectivePluginRuntimeProfile()
  const accountId = useAccountStore((state) => state.unlockedAccountId)
  const dismissed = usePluginMarketplaceStore((state) => state.dismissedRecommendations)
  const [read, setRead] = useState<{
    accountId: string | null
    usage: PluginUsageSummary[]
  } | null>(null)

  useEffect(() => {
    let cancelled = false
    void listPluginUsageSummaries(RECOMMENDATION_RANGE).then(
      (usage) => {
        if (!cancelled) setRead({ accountId, usage })
      },
      (error: unknown) => {
        // Discover works without suggestions; there is nothing to retry here.
        loggers.plugin.warn("Reading plugin usage for recommendations failed", {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    )
    return () => {
      cancelled = true
    }
  }, [accountId])

  // The previous account's usage never ranks anything for the next one.
  const usage = read?.accountId === accountId ? read.usage : null

  return useMemo(() => {
    if (!usage || !installed) return { recommended: [], hiddenKeys: [] }
    const byKey = new Map<string, RecommendableEntry>()
    for (const entry of entries as readonly RecommendableEntry[]) {
      const key = pluginEntryKey(entry)
      if (byKey.has(key) || evaluatePluginEnableGate(entry.manifest, profile).blocked) continue
      byKey.set(key, entry)
    }
    const rows = new Map(installed.map((row) => [row.id, row]))
    const ranked = rankPluginRecommendations({
      usage,
      installed: installed.map((row) => ({ id: row.id, capabilities: row.capabilities ?? [] })),
      candidates: [...byKey].map(([key, entry]) => ({
        key,
        id: entry.id,
        capabilities: entry.capabilities ?? entry.manifest?.capabilities ?? [],
      })),
    })
    return {
      recommended: ranked
        .filter(({ key }) => !dismissed[key])
        .slice(0, MAX_RECOMMENDATIONS)
        .map((recommendation) => ({
          entry: byKey.get(recommendation.key)!,
          recommendation,
          usedPlugin: rows.get(recommendation.usedPluginId)!,
        })),
      hiddenKeys: ranked.filter(({ key }) => dismissed[key]).map(({ key }) => key),
    }
  }, [usage, installed, entries, profile, dismissed])
}
