"use client"

import { useCallback, useEffect, useRef, useState } from "react"

import { listHostSecrets, type HostSecretEntry } from "@/lib/remote-host/host-secrets"

export interface UseHostSecretsResult {
  /** Null until the first read lands, and while reading is off. */
  entries: HostSecretEntry[] | null
  error: string | null
  /** Read again, e.g. after a key was sealed or removed. */
  reload: () => Promise<void>
}

interface HostSecretsState {
  hostId: string | null
  entries: HostSecretEntry[] | null
  error: string | null
}

/**
 * The secrets one host keeps, by name (ADR-0224 A6). Read on mount, on host
 * change and after the panel writes; never polled, because the list only
 * changes when someone acts. `enabled: false` (a host too old to answer)
 * reads nothing. State is bound to `hostId` so switching hosts never renders
 * the previous host's entries while the new host is still loading (F13).
 */
export function useHostSecrets(
  hostId: string | null,
  options: { enabled?: boolean; load?: (hostId: string) => Promise<HostSecretEntry[]> } = {}
): UseHostSecretsResult {
  const load = options.load ?? listHostSecrets
  const enabled = options.enabled ?? true
  const [state, setState] = useState<HostSecretsState>({
    hostId,
    entries: null,
    error: null,
  })
  // Only the newest read may land: a slow read for the previous host must not
  // overwrite the current one.
  const generation = useRef(0)

  const reload = useCallback(async () => {
    const ticket = ++generation.current
    if (!hostId || !enabled) {
      setState({ hostId, entries: null, error: null })
      return
    }
    try {
      const next = await load(hostId)
      if (ticket !== generation.current) return
      setState({ hostId, entries: next, error: null })
    } catch (cause) {
      if (ticket !== generation.current) return
      setState((prev) => ({
        hostId,
        entries: prev.hostId === hostId ? prev.entries : null,
        error: cause instanceof Error ? cause.message : String(cause),
      }))
    }
  }, [enabled, hostId, load])

  useEffect(() => {
    void reload()
  }, [reload])

  const isCurrent = enabled && hostId !== null && state.hostId === hostId
  return {
    entries: isCurrent ? state.entries : null,
    error: isCurrent ? state.error : null,
    reload,
  }
}
