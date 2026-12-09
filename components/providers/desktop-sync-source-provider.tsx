"use client"

import { useEffect } from "react"

import { usePlatform } from "@/hooks/use-platform"

/**
 * Tauri-only provider that installs the desktop-side bridge for
 * `_rpc/sync_pull`. Listens for the Rust HTTP handler's
 * `companion://sync-pull-request` event, runs the corresponding Dexie
 * query, and ships the delta back through the
 * `companion_sync_pull_response` Tauri command.
 *
 * Also installs the host-side table invalidation watcher, which is the PUSH
 * half of the same protocol: `sync_pull` answers when asked, and
 * `installHostTableInvalidation` is what makes a paired client ask. It belongs
 * here for the same reason the board projection does — this is the process that
 * owns the authoritative rows, and on a client these tables are a mirror the
 * sync apply step writes.
 *
 * All desktop bridge modules load dynamically after the `platform !== "tauri"`
 * guard so web builds and the initial `app-frame` chunk stay off this graph.
 */
export function DesktopSyncSourceProvider({ children }: { children: React.ReactNode }) {
  const platform = usePlatform()

  useEffect(() => {
    if (platform !== "tauri") return
    const teardowns: Array<() => void> = []
    let cancelled = false

    void import("@/lib/sync/desktop-sync-source")
      .then((m) => m.installDesktopSyncSource())
      .then((unsub) => {
        if (cancelled) {
          unsub()
          return
        }
        teardowns.push(unsub)
      })

    void Promise.all([
      import("@/lib/db/agent-team-projection"),
      import("@/lib/sync/host-table-invalidation"),
      import("@/lib/mcp/sync-coordinator"),
    ]).then(([projectionMod, invalidationMod, mcpMod]) => {
      if (cancelled) return
      // Desktop-only: the store→Dexie board projection that feeds the
      // `agentTeamBoard` sync table (v104). Installing this on the mobile
      // shell would wipe the synced mirror with the phone's empty store.
      const uninstallProjection = projectionMod.installAgentTeamProjection()
      const uninstallInvalidation = invalidationMod.installHostTableInvalidation()
      teardowns.push(uninstallInvalidation, uninstallProjection)
      mcpMod.startMcpSyncCoordinator()
    })

    return () => {
      cancelled = true
      for (const fn of teardowns) {
        try {
          fn()
        } catch {
          /* best-effort */
        }
      }
    }
  }, [platform])

  return <>{children}</>
}
