"use client"

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react"

import { hostTrustVersion, isHostTrusted, onHostTrustChange } from "@/lib/workspace/host-trust"

export interface UseHostTrust {
  /** path → whether the Host lets it run; absent until the Host answered. */
  trusted: Readonly<Record<string, boolean>>
  /** Ask the Host again (after a grant or a revocation). */
  refresh: () => Promise<void>
}

/**
 * The Host's trust verdict for each of `paths` (ADR-0040, 2026-11-24
 * amendment). A Host that cannot answer reads as untrusted. Asked again after
 * any trust change this app makes.
 */
export function useHostTrust(paths: readonly string[]): UseHostTrust {
  // One stable key, so a caller rebuilding its array each render does not re-ask.
  const key = useMemo(() => [...new Set(paths)].sort().join("\n"), [paths])
  const [trusted, setTrusted] = useState<Record<string, boolean>>({})
  const version = useSyncExternalStore(onHostTrustChange, hostTrustVersion, () => 0)

  const refresh = useCallback(async () => {
    const unique = key ? key.split("\n") : []
    const entries = await Promise.all(
      unique.map(async (path) => [path, await isHostTrusted(path)] as const)
    )
    setTrusted(Object.fromEntries(entries))
  }, [key])

  useEffect(() => {
    let current = true
    const unique = key ? key.split("\n") : []
    void Promise.all(unique.map(async (path) => [path, await isHostTrusted(path)] as const)).then(
      (entries) => {
        if (current) setTrusted(Object.fromEntries(entries))
      }
    )
    return () => {
      current = false
    }
  }, [key, version])

  return { trusted, refresh }
}
