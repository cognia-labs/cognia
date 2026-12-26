"use client"

import { useEffect } from "react"

import { detectPlatform } from "@/lib/platform/detect"

/**
 * Follow the plugin tools and skills of the Host this phone or web page is
 * paired to (ADR-0258 §5), so its skill pickers list them and its first turn
 * does not wait for them. The module is loaded lazily, and only here.
 */
export function PairedPluginCatalogInitializer() {
  useEffect(() => {
    let cancelled = false
    let stop: (() => void) | undefined

    void (async () => {
      // A desktop runs its own plugins. A page may be paired at any time later.
      if (detectPlatform() === "tauri") return
      const { followPairedAgentCatalog } = await import("@/lib/plugin/agent-catalog/paired-catalog")
      if (cancelled) return
      stop = followPairedAgentCatalog()
    })().catch(() => undefined)

    return () => {
      cancelled = true
      stop?.()
    }
  }, [])

  return null
}

export default PairedPluginCatalogInitializer
