"use client"

/**
 * When to bring a profile's credentials and binding back in step
 * (`lib/identity/identity-reconcile.ts`): once the profile is open, and again
 * whenever the app returns to the foreground or the network comes back. A
 * burst of those events shares one run per profile, and nothing polls.
 */

import { useEffect, useRef } from "react"

import {
  reconcileCloudIdentityOnce,
  type IdentityReconcileOutcome,
} from "@/lib/identity/identity-reconcile"

export interface UseCloudIdentityReconcileOptions {
  /** Test seam. Defaults to the shared single-flight reconcile. */
  reconcile?: (localAccountId: string) => Promise<IdentityReconcileOutcome>
}

export function useCloudIdentityReconcile(
  localAccountId: string | null,
  enabled: boolean,
  options: UseCloudIdentityReconcileOptions = {}
): void {
  const reconcileRef = useRef(options.reconcile)
  useEffect(() => {
    reconcileRef.current = options.reconcile
  })

  useEffect(() => {
    if (!enabled || !localAccountId) return
    let disposed = false
    const run = () => {
      if (disposed) return
      const reconcile = reconcileRef.current ?? ((id: string) => reconcileCloudIdentityOnce(id))
      void reconcile(localAccountId).catch((error: unknown) => {
        console.warn("[identity] reconcile failed", error)
      })
    }
    const onVisible = () => {
      if (document.visibilityState === "visible") run()
    }
    run()
    document.addEventListener("visibilitychange", onVisible)
    window.addEventListener("online", run)
    return () => {
      disposed = true
      document.removeEventListener("visibilitychange", onVisible)
      window.removeEventListener("online", run)
    }
  }, [enabled, localAccountId])
}
