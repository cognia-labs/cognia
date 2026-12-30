"use client"

/**
 * The title bar's width tier (`lib/desktop/title-bar-density.ts`), read from
 * the viewport — the bar spans the window, so the two are the same width.
 * `scale` is the root font size over the base one: the bar's contents are sized
 * in `rem`, and a `px` media query does not follow the font.
 * `wide` outside a browser and wherever `matchMedia` is missing.
 */

import { useCallback, useMemo, useSyncExternalStore } from "react"

import { titleBarTierQueries, type TitleBarTier } from "@/lib/desktop/title-bar-density"

function canMatch(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
}

export function useTitleBarTier(scale = 1): TitleBarTier {
  const queries = useMemo(() => titleBarTierQueries(scale), [scale])

  const subscribe = useCallback(
    (notify: () => void) => {
      if (!canMatch()) return () => {}
      const lists = queries.map(([, query]) => window.matchMedia(query))
      for (const mq of lists) mq.addEventListener("change", notify)
      return () => {
        for (const mq of lists) mq.removeEventListener("change", notify)
      }
    },
    [queries]
  )

  const snapshot = useCallback((): TitleBarTier => {
    if (!canMatch()) return "wide"
    for (const [tier, query] of queries) {
      if (window.matchMedia(query).matches) return tier
    }
    return "wide"
  }, [queries])

  return useSyncExternalStore(subscribe, snapshot, () => "wide")
}
