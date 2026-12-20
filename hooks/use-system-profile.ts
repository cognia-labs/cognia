"use client"

/**
 * Reactive hook over `SystemProfileV1` (S1 / S4).
 *
 * Returns the current shell's unified system & runtime profile with an
 * on-demand `refresh()` handler for dynamic metrics (memory, disk, battery,
 * uptime). `deps` is stored in a ref so callers passing an inline object
 * never trigger an effect re-fetch loop.
 */

import { useCallback, useEffect, useRef, useState } from "react"

import {
  gatherSystemProfile,
  type GatherSystemProfileDeps,
  type SystemProfileV1,
} from "@/lib/system/system-profile"

export interface UseSystemProfileResult {
  loading: boolean
  profile: SystemProfileV1 | null
  refresh: () => Promise<void>
}

export function useSystemProfile(deps?: GatherSystemProfileDeps): UseSystemProfileResult {
  const [loading, setLoading] = useState(true)
  const [profile, setProfile] = useState<SystemProfileV1 | null>(null)
  const depsRef = useRef(deps)
  const mountedRef = useRef(true)

  useEffect(() => {
    depsRef.current = deps
  }, [deps])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refresh = useCallback(async () => {
    if (mountedRef.current) setLoading(true)
    try {
      const next = await gatherSystemProfile(depsRef.current)
      if (mountedRef.current) setProfile(next)
    } catch {
      /* retain previous profile */
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    void gatherSystemProfile(depsRef.current)
      .then((next) => {
        if (!cancelled) setProfile(next)
      })
      .catch(() => {
        /* best-effort profile gather */
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  return { loading, profile, refresh }
}
