"use client"

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"

import { hostTrustVersion, isHostTrusted, onHostTrustChange } from "@/lib/workspace/host-trust"

const EMPTY_TRUSTED: Readonly<Record<string, boolean>> = {}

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
  const [state, setState] = useState<{ key: string; map: Record<string, boolean> }>({
    key: "",
    map: {},
  })
  // Clear cached verdicts whenever `key` changes (including `["/a"] -> [] -> ["/a"]`)
  // using React's render-phase state adjustment so stale verdicts never flash.
  if (state.key !== "" && state.key !== key) {
    setState({ key: "", map: {} })
  }
  const requestSeqRef = useRef(0)
  const version = useSyncExternalStore(onHostTrustChange, hostTrustVersion, () => 0)

  const refresh = useCallback(async () => {
    const seq = ++requestSeqRef.current
    if (!key) {
      setState({ key: "", map: {} })
      return
    }
    const unique = key.split("\n")
    const entries = await Promise.all(
      unique.map(async (path) => [path, await isHostTrusted(path)] as const)
    )
    if (requestSeqRef.current === seq) {
      setState({ key, map: Object.fromEntries(entries) })
    }
  }, [key])

  useEffect(() => {
    const seq = ++requestSeqRef.current
    if (!key) return
    let current = true
    const unique = key.split("\n")
    void Promise.all(unique.map(async (path) => [path, await isHostTrusted(path)] as const)).then(
      (entries) => {
        if (current && requestSeqRef.current === seq) {
          setState({ key, map: Object.fromEntries(entries) })
        }
      }
    )
    return () => {
      current = false
    }
  }, [key, version])

  return { trusted: key && state.key === key ? state.map : EMPTY_TRUSTED, refresh }
}
