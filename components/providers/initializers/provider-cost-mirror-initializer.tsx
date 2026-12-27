"use client"

// Repairs the per-day cost projection once per schema generation (ADR-0165), then
// reads the budget mirror again: a rebuild changes the totals the mirror was
// seeded with. `installRoutingRuntime` owns the mirror itself; rolling
// usage/cost retention belongs to the central daily sweep.
//
// Best effort: a failed rebuild is tried again on the next boot.

import { useEffect, useRef } from "react"

import { hydrateProviderCostMirror } from "@/lib/ai/routing/install-runtime"
import { rebuildProviderCostDaily, USAGE_LEDGER_RECONCILE_MARKER } from "@/lib/usage/usage-ledger"

const COST_RETENTION_DAYS = 90

/**
 * Whether the one-time projection rebuild still owes this install a run.
 *
 * The marker is written only AFTER the rebuild transaction commits, so a crash
 * or a failed transaction leaves it unset and the next boot retries. Storage
 * being unavailable (private mode, a locked profile) reports "needed", which
 * costs one extra rebuild rather than silently skipping the repair.
 */
export function reconcileNeeded(storage: Pick<Storage, "getItem"> | null): boolean {
  if (!storage) return true
  try {
    return storage.getItem(USAGE_LEDGER_RECONCILE_MARKER) !== "1"
  } catch {
    return true
  }
}

export function markReconciled(storage: Pick<Storage, "setItem"> | null): void {
  if (!storage) return
  try {
    storage.setItem(USAGE_LEDGER_RECONCILE_MARKER, "1")
  } catch {
    // A failed marker write only costs a repeat rebuild next boot.
  }
}

function safeLocalStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

export function ProviderCostMirrorInitializer() {
  const hasInitialized = useRef(false)

  useEffect(() => {
    if (hasInitialized.current) return
    hasInitialized.current = true

    const storage = safeLocalStorage()
    if (!reconcileNeeded(storage)) return
    void (async () => {
      try {
        await rebuildProviderCostDaily(COST_RETENTION_DAYS)
        markReconciled(storage)
        await hydrateProviderCostMirror()
      } catch {
        // Unmarked after a failed rebuild, so the next boot tries again.
      }
    })()
  }, [])

  return null
}

export default ProviderCostMirrorInitializer
