/**
 * useGitRepo — panel-side binding. Sets the active repo path into the store and
 * triggers an initial load. It does NOT own the fs watcher: the shell's
 * always-mounted follower (`useGitRepoFollower`) is the single watcher owner,
 * which avoids an unmount race where closing the panel would stop a watcher the
 * status bar still needs. Refresh also runs after every mutation (see
 * `useGitActions`), so panel freshness never depends on the watcher event.
 *
 * Another machine's repository sends no such event, so that one is polled, and
 * so, far less often, is the list of workspaces that machine offers.
 */

"use client"

import { useCallback, useEffect, useState } from "react"
import {
  gitWorkspaceList,
  isSourceControlUiAvailable,
  usesRemoteGitHost,
  type RemoteGitWorkspace,
} from "@/lib/git/commands"
import { gitTargetFromRemote, parseGitTarget } from "@/lib/git/target"
import { loadGitRepo, pollGitRepo } from "@/lib/git/load"
import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import { useGitStore } from "@/stores/git/git-store"
import { openFolderAsWorkspace } from "@/lib/workspace/open-folder"

export const REPOSITORY_POLL_MS = 5_000
/** Which workspaces a host offers changes when somebody opens a project there. */
export const WORKSPACE_LIST_POLL_MS = 30_000

/** The store's name for the repository a remote workspace is. */
export function remoteWorkspaceRoot(workspace: RemoteGitWorkspace): string {
  return gitTargetFromRemote(workspace.workspaceId, workspace.repositoryState.rootDir ?? "")
}

/** The workspace a bound root belongs to, if it is still offered. */
export function offeredWorkspace(
  rootDir: string | null,
  workspaces: readonly RemoteGitWorkspace[]
): RemoteGitWorkspace | undefined {
  if (!rootDir) return undefined
  const target = parseGitTarget(rootDir)
  if (target.kind !== "remote") return undefined
  return workspaces.find((workspace) => workspace.workspaceId === target.workspaceId)
}

export interface UseGitRepoResult {
  available: boolean
  rootDir: string | null
  refresh: () => Promise<void>
  /** Open a folder as a real workspace and bind the panel to it. */
  openFolder: () => Promise<void>
  remoteWorkspaces: RemoteGitWorkspace[]
  selectRemoteWorkspace: (workspace: RemoteGitWorkspace) => void
  remote: boolean
}

export function useGitRepo(): UseGitRepoResult {
  const available = isSourceControlUiAvailable()
  const rootDir = useGitStore((s) => s.rootDir)
  const setRootDir = useGitStore((s) => s.setRootDir)
  const [remoteWorkspaces, setRemoteWorkspaces] = useState<RemoteGitWorkspace[]>([])
  useRuntimeSnapshot()
  const remote = usesRemoteGitHost()

  const refresh = useCallback(() => loadGitRepo(rootDir), [rootDir])

  const openFolder = useCallback(async () => {
    // Unified flow: open the folder as a real workspace Project (visible in the
    // switcher, persisted, drives the cwd chain). The always-mounted git
    // indicator (`use-git-branch-indicator`) then binds `rootDir` to the new
    // active project root — no direct `setRootDir` needed here.
    await openFolderAsWorkspace()
  }, [])

  // Initial load when the bound repo changes (idempotent with the controller).
  useEffect(() => {
    if (!available || !rootDir) return
    void loadGitRepo(rootDir).catch(() => undefined)
  }, [available, rootDir])

  const refreshRemoteWorkspaces = useCallback(async () => {
    const workspaces = await gitWorkspaceList()
    setRemoteWorkspaces(workspaces)
    const currentRoot = useGitStore.getState().rootDir
    if (offeredWorkspace(currentRoot, workspaces)) return
    // A folder that is not a repository is only worth showing when there is
    // nothing better: it has nothing in it to work with.
    const next =
      workspaces.find((workspace) => workspace.repositoryState.isRepo) ?? workspaces[0] ?? null
    if (next) setRootDir(remoteWorkspaceRoot(next))
    else if (currentRoot) setRootDir(null)
  }, [setRootDir])

  useEffect(() => {
    if (!available || !remote) return
    let listedAt = Number.NEGATIVE_INFINITY
    const tick = (now: number) => {
      const currentRoot = useGitStore.getState().rootDir
      const bound = currentRoot !== null && parseGitTarget(currentRoot).kind === "remote"
      if (!bound || now - listedAt >= WORKSPACE_LIST_POLL_MS) {
        listedAt = now
        void refreshRemoteWorkspaces().catch(() => {
          listedAt = Number.NEGATIVE_INFINITY
        })
      }
      return currentRoot
    }
    const initialId = window.setTimeout(() => tick(Date.now()), 0)
    const id = window.setInterval(() => {
      if (document.visibilityState !== "visible") return
      const currentRoot = tick(Date.now())
      if (currentRoot) void pollGitRepo(currentRoot).catch(() => undefined)
    }, REPOSITORY_POLL_MS)
    return () => {
      window.clearTimeout(initialId)
      window.clearInterval(id)
    }
  }, [available, refreshRemoteWorkspaces, remote])

  const selectRemoteWorkspace = useCallback(
    (workspace: RemoteGitWorkspace) => setRootDir(remoteWorkspaceRoot(workspace)),
    [setRootDir]
  )

  return {
    available,
    rootDir,
    refresh,
    openFolder,
    remoteWorkspaces,
    selectRemoteWorkspace,
    remote,
  }
}
