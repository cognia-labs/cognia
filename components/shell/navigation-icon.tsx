"use client"

import { isValidElement, type ComponentType, type ReactElement } from "react"

import { MobileSpotIcon, type MobileSpotIconName } from "@/components/mobile/mobile-spot-icon"
import { navCatalog } from "@/lib/shell/nav-catalog"
import { useSettingsStore } from "@/stores/settings/settings-store"
import iconManifest from "@/public/icons/cognia-mobile-spots/icon-manifest.json"

const NAVIGATION_ARTWORK: Partial<Record<string, MobileSpotIconName>> = {
  ...(iconManifest.coverage.desktopNavigation as Record<string, MobileSpotIconName>),
  // A module destination names its illustration in its manifest; the gate
  // checks it is a `MobileSpotIconName`.
  ...Object.fromEntries(
    navCatalog().flatMap((entry) =>
      entry.module && entry.spotIcon ? [[entry.id, entry.spotIcon as MobileSpotIconName]] : []
    )
  ),
  chat: "chat",
  canvas: "canvas",
  settings: "preferences",
  more: "sidebar",
  "glance:fleet": "fleet",
  "glance:quick": "shortcuts",
  "glance:usage": "usage-cost",
  "glance:activity": "performance",
  "glance:recents": "command-history",
  "glance:quota": "subscription",
  "glance:agenda": "scheduler",
  "glance:start": "goals",
  "cognia-config-governance:config-governance": "security",
}

/**
 * Whether navigation draws its illustrated artwork (the saved icon style is
 * anything but "ordinary"). Exported so a host can lay a tile out for the
 * style it will get: a plate behind a line icon is a box around a glyph,
 * behind an illustration it is the illustration's frame.
 */
export function useIllustratedNavigationIcons(): boolean {
  return useSettingsStore((s) => s.settings?.settingsIconStyle !== "ordinary")
}

/**
 * A destination's icon in the saved icon style, on the phone's navigation and
 * in Glance. The desktop's navigation rail does not use it: its names are on
 * screen, and it always draws the line icon.
 */
export function NavigationIcon({
  id,
  fallback,
  defaultArtwork,
  size = 28,
  className = "size-4",
}: {
  id: string
  fallback: ComponentType<{ className?: string }> | ReactElement
  /** Artwork for dynamic plugin entries absent from the built-in catalog. */
  defaultArtwork?: MobileSpotIconName
  size?: number
  className?: string
}) {
  const anime = useIllustratedNavigationIcons()
  const artwork = anime ? (NAVIGATION_ARTWORK[id] ?? defaultArtwork) : undefined
  if (artwork)
    return (
      <span
        data-navigation-artwork={id}
        aria-hidden="true"
        className="pointer-events-none relative flex shrink-0 items-center justify-center"
        style={{ width: size, height: size }}
      >
        <MobileSpotIcon name={artwork} size={size} className="size-full shrink-0" />
      </span>
    )
  if (isValidElement(fallback)) return fallback
  const Fallback = fallback
  return <Fallback className={className} />
}
