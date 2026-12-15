"use client"

import { useSyncExternalStore, useEffect, useReducer } from "react"
import { useTranslations } from "next-intl"

import { Badge } from "@/components/ui/badge"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import {
  getCollabRefreshState,
  COLLAB_REFRESH_STALE_AFTER_MS,
  type CollabRefreshScope,
  isCollabRefreshStale,
  subscribeCollabRefreshState,
} from "@/lib/collab/refresh-scheduler"

/**
 * Whether the collaboration mirror has gone stale: the last successful
 * refresh is older than the scheduler's threshold.
 *
 * `/issues` reads this fact rather than mounting the badge, because its page
 * header draws one typed status chip and ranks this state against its others.
 * The workspace sections that sit in a page body keep the badge.
 */
export function useCollabRefreshStale(scope: CollabRefreshScope = { leg: "issues" }): boolean {
  const localAccountId = getActiveAccountId()
  const [, invalidate] = useReducer((value: number) => value + 1, 0)
  const { lastSuccessAt } = useSyncExternalStore(
    subscribeCollabRefreshState,
    () => getCollabRefreshState(localAccountId, scope),
    () => getCollabRefreshState(localAccountId, scope)
  )
  const stale = isCollabRefreshStale(localAccountId, undefined, scope)
  useEffect(() => {
    if (stale || lastSuccessAt === null) return
    // The live change feed pauses polling. Wake once at the freshness boundary.
    const timer = setTimeout(
      invalidate,
      Math.max(0, lastSuccessAt + COLLAB_REFRESH_STALE_AFTER_MS + 1 - Date.now())
    )
    return () => clearTimeout(timer)
  }, [lastSuccessAt, stale])
  return stale
}

export function CollabRefreshStaleBadge(scope: CollabRefreshScope) {
  const t = useTranslations("issues.freshness")
  const stale = useCollabRefreshStale(scope)
  if (!stale) return null
  return (
    <Badge variant="outline" className="border-amber-500/60" data-testid="collab-refresh-stale">
      {t("stale")}
    </Badge>
  )
}
