"use client"

/**
 * Pushes the renderer's workspace roots into the Rust FS allowed-roots registry
 * (the containment the raw read/write/ensure_dir commands enforce), once on
 * client mount and again whenever the set of projects or the unlocked account
 * changes. Workspace trust needs no such push: every runner reads the Host's
 * trust file when it decides (ADR-0040, 2026-11-24 amendment).
 */

import { useEffect } from "react"
import { syncAllowedRootsToRust } from "@/lib/files/allowed-roots-sync"
import { useProjectStore } from "@/stores/project/project-store"
import { useAccountStore } from "@/stores/account/account-store"

export function AllowedRootsSyncProvider({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    void syncAllowedRootsToRust()
    // The remote Git registry is a replaceable current-account snapshot, so
    // project and account changes both revoke the previous authorization set.
    const unsubProjects = useProjectStore.subscribe((state, prev) => {
      if (state.projects !== prev.projects) void syncAllowedRootsToRust()
    })
    const unsubAccount = useAccountStore.subscribe((state, prev) => {
      if (
        state.unlockedAccountId !== prev.unlockedAccountId ||
        state.accountRevision !== prev.accountRevision
      ) {
        void syncAllowedRootsToRust()
      }
    })
    return () => {
      unsubProjects()
      unsubAccount()
    }
  }, [])
  return <>{children}</>
}
