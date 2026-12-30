"use client"

/**
 * `/plugins` URL → panel state, for BOTH shells.
 *
 * This lived inside `PluginPanel`, so the phone body (`PluginsMobileBody`,
 * also what `/me/plugins` renders) ignored every deep link: `?section=`,
 * `?sub=`, legacy `?tab=`. And neither shell read `?plugin=<id>`, which is the
 * link the ⌘K plugin results (`lib/global-search/providers/system.ts`) and
 * every "View details" toast point at, so following one landed on the Library
 * with nothing selected.
 *
 * Vocabulary:
 *   ?section=library|discover|agent-packages|governance|devtools
 *   ?sub=all|enabled|updates|configurable|errored     (library sub-filter)
 *   ?gov=permissions|scheduled|analytics|audit|policy (governance view)
 *   ?dev=session|manifest|managed-ide|diagnostics      (devtools view)
 *   ?subtab=overview|capabilities|configure|permissions|data (detail section)
 *   ?plugin=<id>   select the plugin and open its detail, then strip the param
 *                  (a one-shot command: leaving it would re-open the detail
 *                  every time the user closes it and the URL re-syncs)
 *   ?tab=<legacy>  translated once to the canonical params above
 *
 * The URL is read on mount and whenever it changes; in-app clicks never write
 * it, so this stays a no-op for ordinary navigation inside the page.
 */

import { useEffect, useEffectEvent, useRef } from "react"
import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { useDeveloperMode } from "@/lib/plugin/devtools/developer-mode"
import {
  usePluginsStore,
  type PluginDetailSubTab,
  type PluginDevtoolsView,
  type PluginGovernanceView,
  type PluginLibrarySubFilter,
  type PluginNavSection,
} from "@/stores/plugins"

export const PLUGINS_TAB_REDIRECT: Record<
  string,
  {
    section: PluginNavSection
    sub?: PluginLibrarySubFilter
    gov?: PluginGovernanceView
    subtab?: PluginDetailSubTab
  }
> = {
  installed: { section: "library" },
  browse: { section: "discover" },
  configure: { section: "library", sub: "configurable", subtab: "configure" },
  permissions: { section: "governance", gov: "permissions" },
  scheduled: { section: "governance", gov: "scheduled" },
  analytics: { section: "governance", gov: "analytics" },
  devtools: { section: "devtools" },
}

const VALID_SECTIONS: ReadonlySet<string> = new Set<PluginNavSection>([
  "library",
  "discover",
  "agent-packages",
  "governance",
  "devtools",
])
const VALID_LIBRARY_SUB: ReadonlySet<string> = new Set<PluginLibrarySubFilter>([
  "all",
  "enabled",
  "updates",
  "configurable",
  "errored",
])
const VALID_GOVERNANCE: ReadonlySet<string> = new Set<PluginGovernanceView>([
  "permissions",
  "scheduled",
  "analytics",
  "audit",
  "policy",
])
const VALID_DEVTOOLS: ReadonlySet<string> = new Set<PluginDevtoolsView>([
  "session",
  "manifest",
  "managed-ide",
  "diagnostics",
])
const VALID_DETAIL_SUBTAB: ReadonlySet<string> = new Set<PluginDetailSubTab>([
  "overview",
  "capabilities",
  "configure",
  "permissions",
  "data",
])

export interface UsePluginsUrlSyncOptions {
  /**
   * Sections this shell can show. The phone body disables the desktop-only
   * ones, and a deep link must not select a section its nav refuses to.
   * Defaults to every valid section.
   */
  isSectionAllowed?: (section: PluginNavSection) => boolean
}

export function usePluginsUrlSync({ isSectionAllowed }: UsePluginsUrlSyncOptions = {}): void {
  const searchParams = useSearchParams()
  const router = useRouter()
  const pathname = usePathname() ?? "/plugins"
  const developerMode = useDeveloperMode()
  const tPage = useTranslations("plugins")
  const query = searchParams?.toString() ?? ""
  const tab = searchParams?.get("tab")
  const legacy = tab && Object.hasOwn(PLUGINS_TAB_REDIRECT, tab) ? PLUGINS_TAB_REDIRECT[tab] : null
  const requested = legacy?.section ?? (searchParams?.get("section") as PluginNavSection | null)
  const section =
    requested && VALID_SECTIONS.has(requested) && (isSectionAllowed?.(requested) ?? true)
      ? requested
      : null
  const devtoolsDisabled = requested === "devtools" && !developerMode

  // The workspace outlives each layout. Its selection survives leaving the page.
  useEffect(() => () => usePluginsStore.getState().setDetailOpen(false), [])

  const cleanupUrl = useRef<string | null>(null)
  const replace = useEffectEvent((path: string, params: URLSearchParams) => {
    const next = params.toString()
    const href = next ? `${path}?${next}` : path
    router.replace(href, { scroll: false })
    return href
  })

  const notifyDevtoolsDisabled = useEffectEvent(() => {
    toast.message(tPage("devtoolsDisabled.title"), {
      description: tPage("devtoolsDisabled.description"),
      action: {
        label: tPage("devtoolsDisabled.openSettings"),
        onClick: () => router.push("/settings?section=plugins"),
      },
    })
  })

  useEffect(() => {
    const cleaned = cleanupUrl.current
    cleanupUrl.current = null
    if (cleaned === (query ? `${pathname}?${query}` : pathname)) return

    const params = new URLSearchParams(query)
    if (legacy) {
      params.delete("tab")
      params.set("section", legacy.section)
      if (legacy.sub) params.set("sub", legacy.sub)
      if (legacy.gov) params.set("gov", legacy.gov)
      if (legacy.subtab) params.set("subtab", legacy.subtab)
    }
    if (devtoolsDisabled) {
      params.set("section", "library")
      notifyDevtoolsDisabled()
    }

    const panel = usePluginsStore.getState()
    const plugin = params.get("plugin")?.trim()
    const destination = plugin || devtoolsDisabled ? "library" : section
    if (destination !== "devtools") params.delete("dev")
    const sub = params.get("sub")
    const gov = params.get("gov")
    const dev = params.get("dev")
    const subtab = params.get("subtab")
    if (destination) panel.setActiveSection(destination)
    if (sub && VALID_LIBRARY_SUB.has(sub)) panel.setLibrarySubFilter(sub as PluginLibrarySubFilter)
    if (gov && VALID_GOVERNANCE.has(gov)) panel.setGovernanceView(gov as PluginGovernanceView)
    if (dev && VALID_DEVTOOLS.has(dev)) panel.setDevtoolsView(dev as PluginDevtoolsView)
    if (subtab && VALID_DETAIL_SUBTAB.has(subtab)) {
      panel.setDetailSubTab(subtab as PluginDetailSubTab)
    } else if (plugin) {
      panel.setDetailSubTab("overview")
    }

    if (plugin) {
      panel.openDetail(plugin)
      params.delete("plugin")
      params.delete("subtab")
      if (params.has("section")) params.set("section", "library")
    }
    if (legacy || devtoolsDisabled || plugin) cleanupUrl.current = replace(pathname, params)
  }, [pathname, query, legacy, section, devtoolsDisabled])
}
