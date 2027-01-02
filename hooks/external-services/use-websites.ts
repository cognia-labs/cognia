"use client"

import { useMemo } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useStore } from "zustand"

import { siteSessionsStore, type SiteUse } from "@/lib/browser/site-session"
import type { BrowserProfileRow } from "@/lib/db/browser-profiles"
import { listBrowserSites, listKeptBrowserProfiles, type BrowserSite } from "@/lib/db/browser-sites"

/**
 * What a website can be used for now. `unchecked` is a stored sign-in that has
 * not been seen to work since Cognia started, which is not the same as `ready`.
 */
export type WebsiteState =
  "ready" | "unchecked" | "needs-auth" | "pending" | "degraded" | "suspended"

export interface Website {
  site: BrowserSite
  state: WebsiteState
  /** What its browser is being used for right now. */
  uses: readonly SiteUse[]
}

function stateOf(site: BrowserSite, confirmed: boolean): WebsiteState {
  switch (site.status) {
    case "connected":
      return confirmed ? "ready" : "unchecked"
    case "suspended":
    case "degraded":
    case "pending":
      return site.status
    default:
      return "needs-auth"
  }
}

const NO_USES: readonly SiteUse[] = []
const NO_PROFILES: BrowserProfileRow[] = []

/** The websites a person connected, and browser data that no website uses any more. */
export function useWebsites(): {
  websites: Website[]
  kept: BrowserProfileRow[]
  loading: boolean
} {
  const rows = useLiveQuery(async () => {
    const [sites, kept] = await Promise.all([listBrowserSites(), listKeptBrowserProfiles()])
    return { sites, kept }
  }, [])
  const uses = useStore(siteSessionsStore, (state) => state.uses)
  const confirmed = useStore(siteSessionsStore, (state) => state.confirmed)
  const sites = rows?.sites
  const websites = useMemo(
    () =>
      (sites ?? []).map((site) => ({
        site,
        state: stateOf(site, confirmed[site.id] === true),
        uses: uses[site.id] ?? NO_USES,
      })),
    [sites, uses, confirmed]
  )
  return { websites, kept: rows?.kept ?? NO_PROFILES, loading: rows === undefined }
}
