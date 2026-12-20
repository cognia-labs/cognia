"use client"

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react"
import { useProjectStore } from "@/stores/project/project-store"
import { allRootPaths } from "@/lib/workspace/roots"
import { hostTrustVersion, isHostTrusted, onHostTrustChange } from "@/lib/workspace/host-trust"
import { trustWorkspaceRoot } from "@/lib/workspace/trust-actions"
import type {
  WorkspaceRoot,
  WorkspaceTrustState,
} from "@cognia/plugin-contract/types/workspace/index"

export interface UseWorkspaceTrust {
  /** True when the Host restricts any root of the active workspace. */
  restricted: boolean
  /** Roots of the active workspace that are not yet trusted. */
  untrustedRoots: WorkspaceRoot[]
  /** path → trust verdict for every active-workspace root. */
  trustState: Record<string, WorkspaceTrustState>
  /** Trust a single root path, then refresh. */
  trustRoot: (path: string) => Promise<void>
  /** Trust every currently-untrusted root, then refresh. */
  trustAll: () => Promise<void>
}

/**
 * Workspace Trust state for the active workspace, as the Host decides it
 * (ADR-0040, 2026-11-24 amendment). A workspace is restricted iff the Host
 * restricts any of its roots; a Host that cannot answer restricts. The trust
 * file and the per-call gate live on the Host (`lib/workspace/host-trust.ts`).
 */
export function useWorkspaceTrust(): UseWorkspaceTrust {
  const active = useProjectStore((s) => {
    const id = s.activeProjectId
    return id ? (s.projects.find((p) => p.id === id) ?? null) : null
  })
  const roots = useMemo(() => active?.roots ?? [], [active])
  const paths = useMemo(() => (active ? allRootPaths(active) : []), [active])
  const [trustState, setTrustState] = useState<Record<string, WorkspaceTrustState>>({})
  // A grant or a revocation made anywhere in this app (Settings, the manage
  // dialog) re-reads the banner's verdict.
  const trustVersion = useSyncExternalStore(onHostTrustChange, hostTrustVersion, () => 0)

  const refresh = useCallback(async () => {
    if (paths.length === 0) {
      setTrustState({})
      return
    }
    const entries = await Promise.all(
      paths.map(
        async (p) =>
          [p, (await isHostTrusted(p)) ? "trusted" : "untrusted"] as [string, WorkspaceTrustState]
      )
    )
    setTrustState(Object.fromEntries(entries))
  }, [paths])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async trust load
    void refresh()
  }, [refresh, trustVersion])

  const untrustedRoots = useMemo(
    () => roots.filter((r) => trustState[r.path] === "untrusted"),
    [roots, trustState]
  )
  const restricted = untrustedRoots.length > 0

  const trustRoot = useCallback(
    async (path: string) => {
      await trustWorkspaceRoot(path)
      await refresh()
    },
    [refresh]
  )
  const trustAll = useCallback(async () => {
    for (const r of untrustedRoots) await trustWorkspaceRoot(r.path)
    await refresh()
  }, [untrustedRoots, refresh])

  return { restricted, untrustedRoots, trustState, trustRoot, trustAll }
}
