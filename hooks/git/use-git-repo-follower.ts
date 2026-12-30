/**
 * useGitRepoFollower — keeps the shared Git binding on the repository the active
 * conversation (or workspace) works in, and owns the fs watcher and the
 * status-changed subscription for it.
 *
 * Mounted once by the desktop shell (`GitRepoFollower`), not by anything the
 * user can hide. It used to live in the status bar's branch chip, so removing
 * that chip from the bar left every Git surface, writes included, on the
 * repository of the workspace the user had left.
 */

"use client"

import { useEffect } from "react"
import { gitWatchStart, gitWatchStop } from "@/lib/git/commands"
import { subscribeGitStatusChanged } from "@/lib/git/events"
import { loadGitRepo, refreshGitStatus } from "@/lib/git/load"
import { useGitBranchIndicator } from "@/hooks/git/use-git-branch-indicator"
import { useGitStore } from "@/stores/git/git-store"

// The last root we auto-bound the repo to. Module-scoped (NOT a per-mount ref)
// so it survives a remount — a remount must not re-seed the guard to `null` and
// snap an ad-hoc git-panel rebind back.
// Reset between tests via `__resetGitRepoFollower`.
let lastBoundProjectRoot: string | null = null

/** Test-only: reset the module-scoped workspace-follow guard. */
export function __resetGitRepoFollower(): void {
  lastBoundProjectRoot = null
}

export function useGitRepoFollower(): void {
  const { available, rootDir, target } = useGitBranchIndicator()
  const setRootDir = useGitStore((s) => s.setRootDir)

  // Re-bind when the resolved target moves. The tracker holds the last target
  // we bound (not `rootDir`) so a manual git-panel rebind to an ad-hoc repo is
  // not snapped back — only an actual change of target re-binds. A target of
  // null leaves the current binding untouched.
  useEffect(() => {
    if (!available) return
    if (target.root && target.root !== lastBoundProjectRoot) {
      lastBoundProjectRoot = target.root
      setRootDir(target.root)
    }
  }, [available, target.root, setRootDir])

  // Own the native fs watcher + subscription for the bound repo. `available`
  // implies Tauri, so watcher start/stop are unconditional here.
  useEffect(() => {
    if (!available || !rootDir) return undefined
    let cancelled = false

    void (async () => {
      try {
        await loadGitRepo(rootDir)
      } catch {
        // The loader records a user-visible error. Keep starting the watcher so
        // a later filesystem change can recover the panel without a remount.
      }
      if (cancelled) return
      await gitWatchStart(rootDir).catch(() => undefined)
    })()

    const unsubscribe = subscribeGitStatusChanged((event) => {
      if (event.rootDir === rootDir) void refreshGitStatus(rootDir).catch(() => undefined)
    })

    return () => {
      cancelled = true
      unsubscribe()
      void gitWatchStop(rootDir)
    }
  }, [available, rootDir])
}
