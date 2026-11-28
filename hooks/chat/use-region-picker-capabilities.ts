"use client"

/**
 * What the desktop region picker can do here, for the entry points that offer
 * it (the composer's attach menu, the selection toolbar, Settings → Shortcuts).
 *
 * `null` until read; `supported: false` on Linux, the web and mobile, where
 * every entry point hides (plan D2: dormant, labelled in the type, the UI and
 * a test). Read again whenever the window regains focus, because the answer
 * moves when the user grants Screen Recording or Accessibility in System
 * Settings and comes back.
 */

import { useEffect, useState } from "react"

import { getRegionPickerCapabilities, type RegionPickerCapabilities } from "@/lib/tauri/region-picker"

export function useRegionPickerCapabilities(enabled = true): RegionPickerCapabilities | null {
  const [capabilities, setCapabilities] = useState<RegionPickerCapabilities | null>(null)
  useEffect(() => {
    if (!enabled) return
    let alive = true
    const read = () => {
      void getRegionPickerCapabilities().then((next) => {
        if (alive) setCapabilities(next)
      })
    }
    read()
    window.addEventListener("focus", read)
    return () => {
      alive = false
      window.removeEventListener("focus", read)
    }
  }, [enabled])
  return enabled ? capabilities : null
}
