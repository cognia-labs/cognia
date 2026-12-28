"use client"

/**
 * Reactive view of what the terminal host said about itself.
 *
 * The cache in `lib/terminal/host-capabilities.ts` is filled by whichever
 * frame arrives first — the reattach-at-boot list, or an explicit probe — so a
 * surface that reads it during render would get `null` on the first pass and
 * never hear about the answer. This subscribes, and warms the cache on mount
 * for surfaces (the shell picker) that open before anything has connected.
 *
 * Returns `null` on the local PTY by design: there the host *is* this machine,
 * `shell-detect` already describes it, and `ensureHostCapabilities` refuses to
 * open a remote probe. Callers read `null` as "use the local story".
 */

import { useEffect, useState, useSyncExternalStore } from "react"

import {
  currentTerminalHostKey,
  ensureHostCapabilities,
  getHostCapabilities,
  subscribeHostCapabilities,
  terminalHostPlatform,
  type TerminalHostCapabilities,
  type TerminalHostPlatform,
} from "@/lib/terminal/host-capabilities"

/** SSR / pre-hydration: the static export has no host to describe. */
function serverSnapshot(): TerminalHostCapabilities | null {
  return null
}

function serverHostKey(): string {
  return "default"
}

export function useHostCapabilities(): TerminalHostCapabilities | null {
  const capabilities = useSyncExternalStore(
    subscribeHostCapabilities,
    getHostCapabilities,
    serverSnapshot
  )
  // Switching the Host a desktop drives invalidates the answer; keying the
  // warm-up on the host re-asks the newly selected one.
  const hostKey = useSyncExternalStore(
    subscribeHostCapabilities,
    currentTerminalHostKey,
    serverHostKey
  )
  useEffect(() => {
    // Cheap and deduped: returns the cache when warm, and no-ops entirely on
    // the local PTY.
    void ensureHostCapabilities()
  }, [hostKey])
  return capabilities
}

/** The operating system that scripts and terminals run on, or null until it is known. */
export function useHostPlatform(): TerminalHostPlatform | null {
  const hostKey = useSyncExternalStore(
    subscribeHostCapabilities,
    currentTerminalHostKey,
    serverHostKey
  )
  const [answer, setAnswer] = useState<{
    hostKey: string
    platform: TerminalHostPlatform | null
  } | null>(null)
  useEffect(() => {
    let current = true
    void terminalHostPlatform().then((platform) => {
      if (current) setAnswer({ hostKey, platform })
    })
    return () => {
      current = false
    }
  }, [hostKey])
  return answer?.hostKey === hostKey ? answer.platform : null
}

export default useHostCapabilities
