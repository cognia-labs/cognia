"use client"

// The one-click path to a curated marketplace, shared by the sources dialog and
// Discover. Discover makes the offer itself while nothing is subscribed: until
// then its grid lists only what ships with the app, and the dialog that holds
// the curated list is one a new person has no reason to open.

import { useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import type { UseGithubMarketplaceSources } from "@/hooks/plugins/use-github-marketplace-sources"
import { RECOMMENDED_MARKETPLACE_SOURCES } from "@/lib/plugin/package/recommended-marketplace-sources"

export interface UseRecommendedSources {
  /** The curated source being added, or added and still waiting for its first read. */
  busyRef: string | null
  /**
   * Whether Discover should make the offer: no source is saved, or the only
   * ones are curated sources whose first read has not answered yet. The latter
   * keeps the offer on screen, busy, until there are plugins or a reason.
   */
  offered: boolean
  add: (repoRef: string) => Promise<void>
}

export function useRecommendedSources({
  sources,
  sourcesLoaded,
  subscribe,
}: Pick<
  UseGithubMarketplaceSources,
  "sources" | "sourcesLoaded" | "subscribe"
>): UseRecommendedSources {
  const t = useTranslations("plugins.marketplaceSources")
  const [adding, setAdding] = useState<string | null>(null)

  const waiting = sources.filter(
    (row) =>
      row.lastSyncedAt === undefined &&
      row.lastError === undefined &&
      RECOMMENDED_MARKETPLACE_SOURCES.some((source) => source.repoRef === row.repoRef)
  )

  return {
    busyRef: adding ?? waiting[0]?.repoRef ?? null,
    offered:
      sourcesLoaded &&
      RECOMMENDED_MARKETPLACE_SOURCES.length > 0 &&
      waiting.length === sources.length,
    /**
     * The row is saved first and its first sync records what it found. A
     * curated repository whose catalog is not published yet stays listed with
     * "no catalog found" and starts listing on a later sync, instead of the
     * button refusing until then.
     */
    add: async (repoRef) => {
      setAdding(repoRef)
      try {
        await subscribe(repoRef)
      } catch (err) {
        // No row and no preview card exist for this path, so the error has
        // nowhere inline to live.
        toast.error(t("addError", { message: err instanceof Error ? err.message : String(err) }))
      } finally {
        setAdding(null)
      }
    },
  }
}
