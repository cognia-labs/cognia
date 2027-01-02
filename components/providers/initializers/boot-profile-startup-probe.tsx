"use client"

import { useEffect } from "react"
import { loggers } from "@cognia/logging"

import {
  ensureBootCapability,
  getBootProfile,
  requestEveryBootCapability,
} from "@/lib/boot/capabilities"
import { whenStartupContentShown } from "@/lib/boot/startup-content"
import { probeConfiguredBootCapabilities } from "@/lib/boot/startup-probe"
import { whenIdle } from "@/lib/sync/scheduling"
import { useAccountStore } from "@/stores/account/account-store"

const log = loggers.shell

/**
 * Brings up the optional capabilities a start was not asked for.
 *
 * `eager` takes all of them, once the first screen shows its content. Plugins,
 * workflows and integrations read dozens of tables and evaluate their code on
 * the page's thread, and started together with the chat they held up the
 * conversation the page was opened for. Whatever needs one sooner asks for it.
 * `main` takes only those the stored configuration uses.
 */
export function BootProfileStartupProbe() {
  useEffect(() => {
    if (getBootProfile() !== "eager") return
    let cancelled = false
    void whenStartupContentShown()
      .then(() => whenIdle())
      .then(() => {
        if (!cancelled) requestEveryBootCapability()
      })
    return () => {
      cancelled = true
    }
  }, [])

  const unlockedAccountId = useAccountStore((state) => state.unlockedAccountId)
  useEffect(() => {
    if (getBootProfile() !== "main" || !unlockedAccountId) return
    let cancelled = false
    void probeConfiguredBootCapabilities()
      .then((capabilities) => {
        if (cancelled) return
        return Promise.all(capabilities.map((capability) => ensureBootCapability(capability)))
      })
      .catch((error) => {
        if (cancelled) return
        log.warn("main-profile background capability probe failed", {
          error: error instanceof Error ? error.message : String(error),
        })
      })
    return () => {
      cancelled = true
    }
  }, [unlockedAccountId])
  return null
}

export default BootProfileStartupProbe
