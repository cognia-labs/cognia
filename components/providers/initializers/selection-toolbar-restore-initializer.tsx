"use client"

import { useEffect } from "react"

import { loggers } from "@cognia/logging"
import { ensureBootCapability } from "@/lib/boot/capabilities"
import { restoreSelectionToolbar } from "@/lib/selection/toolbar-lifecycle"

/**
 * Restore the native monitor above AccountGate so an opted-in toolbar keeps
 * working while Cognia is locked or hidden in the tray.
 */
export function SelectionToolbarRestoreInitializer() {
  useEffect(() => {
    const controller = new AbortController()
    // Wait for the selection-toolbar host listeners themselves (not merely the
    // parent desktop-tools bundle) so the very first startup action cannot
    // arrive before `selection://stage` is subscribed.
    restoreSelectionToolbar(
      () => ensureBootCapability("selection-toolbar-host"),
      controller.signal
    ).catch((error) => {
      loggers.native.warn("the selection toolbar was not restored", { error: String(error) })
    })
    return () => controller.abort()
  }, [])
  return null
}

export default SelectionToolbarRestoreInitializer
