"use client"

// The six-host center's model for the Agent Packages pane (ADR-0271 §8).
//
// Pi is read by `usePiPackages`, which also owns Pi's mutations; this hook
// reads what Pi's hook does not — the desktop inventory of the five read-only
// hosts and the cached CLI version probe — and folds the two into one model
// with `buildAgentHostCenter`. A Pi install or toggle therefore re-derives the
// budget and conflict graph without re-reading the other five hosts, and a
// reload re-reads both.

import { useCallback, useEffect, useMemo, useState } from "react"

import type { InstalledRuntime } from "@/lib/ai/agent/external/config/installed-runtimes"
import type { PiPackagesSnapshot } from "@/lib/pi-packages/host"
import {
  readAgentExtensionInventory,
  type AgentExtensionInventoryResult,
} from "@/lib/pi-packages/hosts/bridge"
import { buildAgentHostCenter, type AgentHostCenter } from "@/lib/pi-packages/hosts/summary"

export interface AgentHostCenterReaders {
  readInventory: (projectRoot: string | null) => Promise<AgentExtensionInventoryResult>
  /** The shared, cached runtime probe; a rejection only drops versions. */
  detectRuntimes: () => Promise<readonly InstalledRuntime[]>
}

const defaultReaders: AgentHostCenterReaders = {
  readInventory: (projectRoot) => readAgentExtensionInventory(projectRoot),
  detectRuntimes: async () => {
    const { detectInstalledRuntimes } =
      await import("@/lib/ai/agent/external/config/installed-runtimes")
    return detectInstalledRuntimes()
  },
}

export interface UseAgentHostCenterInput {
  /** The open workspace, whose project-scoped packages are read too. */
  workspaceRoot: string | null
  piLoading: boolean
  piSnapshot: PiPackagesSnapshot | null
}

export interface UseAgentHostCenterResult {
  /** True until both the inventory and Pi have been read for this workspace. */
  loading: boolean
  /** Null while loading. */
  center: AgentHostCenter | null
  /** Re-read the five read-only hosts (Pi reloads through its own hook). */
  reload: () => void
}

interface Loaded {
  root: string | null
  nonce: number
  inventory: AgentExtensionInventoryResult
  runtimes: readonly InstalledRuntime[] | null
}

export function useAgentHostCenter(
  { workspaceRoot, piLoading, piSnapshot }: UseAgentHostCenterInput,
  readers: AgentHostCenterReaders = defaultReaders
): UseAgentHostCenterResult {
  const [nonce, setNonce] = useState(0)
  const [loaded, setLoaded] = useState<Loaded | null>(null)

  useEffect(() => {
    let cancelled = false
    void Promise.all([
      readers.readInventory(workspaceRoot),
      readers.detectRuntimes().then(
        (list) => list,
        () => null
      ),
    ]).then(([inventory, runtimes]) => {
      if (!cancelled) setLoaded({ root: workspaceRoot, nonce, inventory, runtimes })
    })
    return () => {
      cancelled = true
    }
  }, [readers, workspaceRoot, nonce])

  const current = loaded !== null && loaded.root === workspaceRoot && loaded.nonce === nonce
  const loading = !current || piLoading
  const center = useMemo(
    () =>
      loaded && !loading
        ? buildAgentHostCenter({
            inventory: loaded.inventory,
            pi: piSnapshot,
            runtimes: loaded.runtimes,
          })
        : null,
    [loaded, loading, piSnapshot]
  )

  const reload = useCallback(() => setNonce((value) => value + 1), [])

  return { loading, center, reload }
}
