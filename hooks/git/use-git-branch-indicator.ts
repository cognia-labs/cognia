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
import {
  boundPanelRoot,
  resolvePanelRoot,
  type PanelRootTarget,
} from "@/lib/workspace/panel-follow"
import { sessionTaskCopies } from "@/lib/workspace/session-root"
import {
  sshWorkspaceBindingOfContext,
  type SessionSshWorkspaceBinding,
} from "@/lib/terminal/ssh-workspace-binding"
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
  /** Where the conversation, or a pin, says the panel should point. */
  followed: PanelRootTarget
  /**
   * The repository the panel reads and writes, and why it is that one.
   * Rendered by `PanelRootChip`. Differs from `followed` after the user
   * switched the panel to another root by hand.
   */
  target: PanelRootTarget
  /**
   * The conversation's task copies, one per repository, which the root
   * switcher lists ahead of the workspace's own checkouts.
   */
  taskCopies: WorkspaceRoot[]
  /** The folder on an SSH host the conversation works in. It has no root here. */
  ssh: SessionSshWorkspaceBinding | null
  /** Pin to the current root, or resume following the conversation. */
  togglePin: () => void
}

export function useGitBranchIndicator(): BranchIndicator {
  // Source Control is desktop-only for now (see `isSourceControlUiAvailable`).
  // The chip and the panel (`useGitRepo`) share this one gate, so a live chip
  // can never navigate to a dead panel.
  const available = isSourceControlUiAvailable()
  const rootDir = useGitStore((s) => s.rootDir)
  const bound = useGitStore((s) => s.rootFolder ?? s.rootDir)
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
  const followed = useMemo(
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
  const ssh = useMemo(() => sshWorkspaceBindingOfContext(executionContext), [executionContext])
  const target = useMemo(
    () => boundPanelRoot(followed, bound, (root) => taskCopies.some((copy) => copy.path === root)),
    [bound, followed, taskCopies]
  )

  return {
    available,
    rootDir,
    branch: branchInfo.branch,
    ahead: branchInfo.ahead,
    behind: branchInfo.behind,
    busy,
    followed,
    target,
    taskCopies,
    ssh,
    // Pin the repository actually on screen, unpin outright.
    //
    // Pinning is deliberately recorded even when it equals the root being
    // followed — that is the "freeze here" case, and it does something the
    // moment the conversation moves. Somebody who switched away from a pin and
    // pins again means the repository they switched to.
    togglePin: () => setPinnedRoot(target.source === "pinned" ? null : target.root),
  }
}
