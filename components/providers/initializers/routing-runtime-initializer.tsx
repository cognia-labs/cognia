"use client"

/**
 * Mounts the routing runtime for this window: live adapters, pricing, the
 * daily-budget mirror and the tier aliases (`installRoutingRuntime`, shared with
 * the headless brain). `SettingsHydrator` loads and follows the settings it reads.
 */

import { useEffect, useRef } from "react"

import { installRoutingRuntime } from "@/lib/ai/routing/install-runtime"
import { watchSemanticRoutingProvider } from "@/lib/ai/routing/runtime-deps"

export function RoutingRuntimeInitializer() {
  const hasInitialized = useRef(false)

  useEffect(() => watchSemanticRoutingProvider(), [])
  useEffect(() => installRoutingRuntime(), [])

  useEffect(() => {
    if (hasInitialized.current) return
    hasInitialized.current = true
    void import("@/lib/ai/agent/execution/certification-store")
      .then(async ({ installDesktopCertificationRuntime }) => {
        const store = await installDesktopCertificationRuntime()
        if (!store) return
        const { rebuildCompatibilityProjection } = await import("@/lib/db/agent-compatibility")
        await rebuildCompatibilityProjection(store)
      })
      .catch(() => undefined)
  }, [])

  return null
}

export default RoutingRuntimeInitializer
