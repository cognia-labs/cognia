"use client"

/**
 * The repositories Source Control can be pointed at: a paired machine's
 * workspaces, or the folders of the active workspace, after the task copies of
 * a managed conversation. What the switcher offers and the overview lists.
 */

import { useMemo } from "react"
import { useGitStore } from "@/stores/git/git-store"
import { useProjectStore } from "@/stores/project/project-store"
import type { WorkspaceRoot } from "@cognia/plugin-contract/types/workspace/index"
import type { RemoteGitWorkspace } from "@/lib/git/commands"
import { offeredWorkspace, remoteWorkspaceRoot } from "@/hooks/git/use-git-repo"

const EMPTY_ROOTS: WorkspaceRoot[] = []

export interface RepositoryOption {
  id: string
  /** The root it binds, as the Git store holds it. */
  root: string
  /** Whether what is bound belongs to it, a worktree of it included. */
  active: boolean
  label: string
  title?: string
  primary?: boolean
  select: () => void
}

export interface RepositoryOptionGroup {
  kind: "remote" | "taskCopies" | "originals"
  options: RepositoryOption[]
}

export interface RepositorySources {
  /**
   * Explicit workspace roots for resource-scoped hosts such as the chat
   * Workbench. The full Source Control route omits this and keeps following the
   * globally active workspace.
   */
  roots?: WorkspaceRoot[]
  /**
   * The conversation's task copies, one per repository (ADR-0147, 2026-11-08
   * amendment). Listed first, ahead of the workspace's own checkouts, since
   * they are where a managed conversation's changes are.
   */
  taskCopies?: WorkspaceRoot[]
  remoteWorkspaces?: RemoteGitWorkspace[]
  onSelectRemoteWorkspace?: (workspace: RemoteGitWorkspace) => void
}

function rootLabel(root: WorkspaceRoot): string {
  if (root.label) return root.label
  const segments = root.path.split(/[\\/]/).filter(Boolean)
  return segments[segments.length - 1] ?? root.path
}

export function useRepositoryOptions({
  roots: explicitRoots,
  taskCopies,
  remoteWorkspaces,
  onSelectRemoteWorkspace,
}: RepositorySources): RepositoryOptionGroup[] {
  const rootDir = useGitStore((s) => s.rootDir)
  const bound = useGitStore((s) => s.rootFolder ?? s.rootDir)
  const setRootDir = useGitStore((s) => s.setRootDir)
  const activeProjectRoots = useProjectStore((s) => {
    const id = s.activeProjectId
    const project = id ? s.projects.find((p) => p.id === id) : undefined
    return project?.roots ?? EMPTY_ROOTS
  })
  const roots = explicitRoots ?? activeProjectRoots

  return useMemo(() => {
    const local = (root: WorkspaceRoot): RepositoryOption => ({
      id: root.id,
      root: root.path,
      active: root.path === bound,
      label: rootLabel(root),
      title: root.path,
      primary: root.isPrimary,
      select: () => setRootDir(root.path),
    })
    const groups: RepositoryOptionGroup[] = remoteWorkspaces
      ? [
          {
            kind: "remote",
            options: remoteWorkspaces.map((workspace) => ({
              id: workspace.workspaceId,
              root: remoteWorkspaceRoot(workspace),
              active: offeredWorkspace(rootDir, [workspace]) !== undefined,
              label: workspace.displayName,
              select: () => onSelectRemoteWorkspace?.(workspace),
            })),
          },
        ]
      : [
          { kind: "taskCopies", options: (taskCopies ?? EMPTY_ROOTS).map(local) },
          { kind: "originals", options: roots.map(local) },
        ]
    return groups.filter((group) => group.options.length > 0)
  }, [bound, onSelectRemoteWorkspace, remoteWorkspaces, rootDir, roots, setRootDir, taskCopies])
}
