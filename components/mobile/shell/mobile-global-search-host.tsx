"use client"

/**
 * Mobile mount of the unified global search on every route except `/`
 * (ADR-0129).
 *
 * `AppShellMobile` renders only on `/`, and it mounts `MobileCommandPalette`
 * with the two behaviours only the home shell can provide (its character
 * picker for "new chat", closing the navigation drawer after picking a
 * conversation). Every other mobile route — `/settings`, `/inbox`, `/me/*`,
 * `/memory`, … — had no mount at all, so ⌘K and the settings header's search
 * button dispatched into nothing there. This host fills exactly that gap:
 * it renders `null` on `/` so the two never coexist, and elsewhere opens the
 * same dialog with a router-only host (a picked conversation is focused and
 * the app returns to the chat route).
 */

import { usePathname, useRouter } from "next/navigation"
import { useMemo } from "react"

import { GlobalSearchDialog } from "@/components/global-search/global-search-dialog"
import type { SettingsSectionId } from "@/components/settings/settings-nav-config"
import type { GlobalSearchHost } from "@/hooks/global-search/use-global-search-actions"
import { SETTINGS_ROUTE, settingsHref } from "@/lib/settings/deep-link"

export function MobileGlobalSearchHost() {
  const pathname = usePathname()
  const router = useRouter()
  const host = useMemo<GlobalSearchHost>(
    () => ({
      // Preserve `?focus=` so control-level search results scroll to and
      // highlight the target setting on mobile as well (audit A06).
      onOpenSettings: (tab, focus) =>
        router.push(
          tab ? settingsHref(tab as SettingsSectionId, { focus }) : SETTINGS_ROUTE
        ),
    }),
    [router]
  )
  // The home shell owns the mount on `/` — see the file header.
  if ((pathname ?? "/") === "/") return null
  return <GlobalSearchDialog host={host} />
}
