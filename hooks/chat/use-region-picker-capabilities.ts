"use client"

/**
 * What the desktop region picker offers here, for the entry points that offer
 * it (the composer's attach menu, the capture command, Settings).
 *
 * `null` until read. `supported: false` hides every entry point: on Linux, the
 * web and mobile the picker is dormant (`platformSupported: false`, plan D2:
 * labelled in the type, the UI and a test), and on macOS and Windows it is off
 * until its Settings switch is on. Read again whenever the window regains
 * focus, because the answer moves when the user grants Screen Recording or
 * Accessibility in System Settings and comes back, and whenever the switches
 * change (`region-picker://capabilities`).
 */

import { useEffect, useState } from "react"

import {
  getRegionPickerCapabilities,
  listenRegionPickerCapabilities,
  type RegionPickerCapabilities,
} from "@/lib/tauri/region-picker"
import { safeUnlisten } from "@/lib/tauri/safe-unlisten"

export function useRegionPickerCapabilities(enabled = true): RegionPickerCapabilities | null {
  const [capabilities, setCapabilities] = useState<RegionPickerCapabilities | null>(null)
  useEffect(() => {
    if (!enabled) return
    let alive = true
    let unlisten: (() => void) | null = null
    const read = () => {
      void getRegionPickerCapabilities().then((next) => {
        if (alive) setCapabilities(next)
      })
    }
    read()
    window.addEventListener("focus", read)
    void listenRegionPickerCapabilities((next) => {
      if (alive) setCapabilities(next)
    }).then((stop) => {
      if (alive) unlisten = stop
      else safeUnlisten(stop)
    })
    return () => {
      alive = false
      window.removeEventListener("focus", read)
      if (unlisten) safeUnlisten(unlisten)
    }
  }, [enabled])
  return enabled ? capabilities : null
}
