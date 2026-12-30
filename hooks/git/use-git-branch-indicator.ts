/**
 * useGitBranchIndicator — what Source Control is pointing at, read from the
 * shared store. It binds nothing: the repository is bound and watched by
 * `useGitRepoFollower`, which the desktop shell mounts, so any number of chips
 * and panels can read this and each can be hidden or unmounted freely.
 */

"use client"

import { useMemo } from "react"
import { isSourceControlUiAvailable } from "@/lib/git/commands"
import { useProjectStore } from "@/stores/project/project-store"
import { resolvePanelRoot, type PanelRootTarget } from "@/lib/workspace/panel-follow"
import { sessionTaskCopies } from "@/lib/workspace/session-root"
import type { WorkspaceRoot } from "@cognia/plugin-contract/types/workspace/index"
import { useSessionExecutionContext } from "@/hooks/workspace/use-session-execution-context"
import { useChatStore } from "@/stores/chat/chat-store"
import { useGitBranchInfo, useGitBusy, useGitStore } from "@/stores/git/git-store"

export interface BranchIndicator {
  available: boolean
  rootDir: string | null
  branch: string | null
  ahead: number
  behind: number
  busy: boolean
  /** Where the panel is pointing and why — rendered by `PanelRootChip`. */
  target: PanelRootTarget
  /**
   * The conversation's task copies, one per repository, which the root
   * switcher lists ahead of the workspace's own checkouts.
   */
  taskCopies: WorkspaceRoot[]
  /** Pin to the current root, or resume following the conversation. */
  togglePin: () => void
}

export function useGitBranchIndicator(): BranchIndicator {
  // Source Control is desktop-only for now (see `isSourceControlUiAvailable`).
  // The chip and the panel (`useGitRepo`) share this one gate, so a live chip
  // can never navigate to a dead panel.
  const available = isSourceControlUiAvailable()
  const rootDir = useGitStore((s) => s.rootDir)
  const branchInfo = useGitBranchInfo()
  const busy = useGitBusy()

  // Active workspace, as the fallback when no conversation names a root.
  const activeProject = useProjectStore((s) => {
    const id = s.activeProjectId
    return (id ? s.projects.find((p) => p.id === id) : undefined) ?? null
  })
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const pinnedRoot = useGitStore((s) => s.pinnedRoot)
  const setPinnedRoot = useGitStore((s) => s.setPinnedRoot)

  // Follow the CONVERSATION, not just the workspace. Source Control used to
  // bind to the active workspace's primary root, so a conversation working in
  // a managed worktree showed the diff of the checkout it was cut from — the
  // panel and the agent disagreed about which tree was being changed.
  //
  // Pinning is honoured because comparing is part of this panel's job ("what
  // does this look like on main"); `resolvePanelRoot` is the one place that
  // decides, so the terminal cannot accidentally acquire the same behaviour.
  const executionContext = useSessionExecutionContext(activeSessionId)
  const target = useMemo(
    () =>
      resolvePanelRoot({
        panel: "sourceControl",
        executionContext,
        activeProject,
        pinnedRoot,
      }),
    [executionContext, activeProject, pinnedRoot]
  )
  const taskCopies = useMemo(
    () => sessionTaskCopies(executionContext, activeProject),
    [executionContext, activeProject]
  )

  return {
    available,
    rootDir,
    branch: branchInfo.branch,
    ahead: branchInfo.ahead,
    behind: branchInfo.behind,
    busy,
    target,
    taskCopies,
    // Pin the repository actually on screen, unpin outright.
    //
    // `rootDir` rather than `target.root`: an ad-hoc rebind through
    // `RootSwitcher` is a case a pin exists for, and `rootDir` is the only
    // value that reflects one. Pinning is deliberately recorded even when it
    // equals the root being followed — that is the "freeze here" case, and it
    // does something the moment the conversation moves.
    togglePin: () => setPinnedRoot(pinnedRoot ? null : (rootDir ?? target.root)),
  }
}
