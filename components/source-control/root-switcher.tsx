"use client"

/**
 * RootSwitcher — for multi-root workspaces, lets the user point the Source
 * Control panel at a specific mounted root. A managed conversation's task
 * copies are listed first, in their own group, with the workspace's own
 * checkouts after them. The always-mounted
 * `useGitBranchIndicator` auto-binds to the active project's PRIMARY root on
 * workspace switch; this switcher overrides that binding to a secondary root
 * without fighting the auto-follow (the follow guard tracks the primary, so a
 * manual pick persists until the workspace itself changes).
 *
 * Renders nothing when there is only one directory to choose from.
 */

import { useTranslations } from "next-intl"
import { CheckIcon, ChevronsUpDownIcon, FolderGitIcon } from "lucide-react"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useGitStore } from "@/stores/git/git-store"
import { useProjectStore } from "@/stores/project/project-store"
import type { WorkspaceRoot } from "@cognia/plugin-contract/types/workspace/index"
import type { RemoteGitWorkspace } from "@/lib/git/commands"
import { gitTargetFromRemote } from "@/lib/git/target"

const EMPTY_ROOTS: WorkspaceRoot[] = []

function rootLabel(root: WorkspaceRoot): string {
  if (root.label) return root.label
  const segments = root.path.split(/[\\/]/).filter(Boolean)
  return segments[segments.length - 1] ?? root.path
}

interface RootSwitcherProps {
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

export function RootSwitcher({
  roots: explicitRoots,
  taskCopies,
  remoteWorkspaces,
  onSelectRemoteWorkspace,
}: RootSwitcherProps = {}) {
  const t = useTranslations("sourceControl")
  const rootDir = useGitStore((s) => s.rootDir)
  const setRootDir = useGitStore((s) => s.setRootDir)
  const activeProjectRoots = useProjectStore((s) => {
    const id = s.activeProjectId
    const project = id ? s.projects.find((p) => p.id === id) : undefined
    return project?.roots ?? EMPTY_ROOTS
  })
  const roots = explicitRoots ?? activeProjectRoots
  const remote = remoteWorkspaces ?? []

  if (remoteWorkspaces) {
    if (remote.length <= 1) return null
    const current = remote.find(
      (workspace) =>
        gitTargetFromRemote(workspace.workspaceId, workspace.repositoryState.rootDir ?? "") ===
        rootDir
    )
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 gap-1 px-1.5 text-xs"
            aria-label={t("roots.switchRoot")}
            data-testid="root-switcher"
          >
            <FolderGitIcon className="size-3.5" />
            <span className="max-w-32 truncate">{current?.displayName ?? t("roots.select")}</span>
            <ChevronsUpDownIcon className="size-3 opacity-60" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-56">
          {remote.map((workspace) => {
            const target = gitTargetFromRemote(
              workspace.workspaceId,
              workspace.repositoryState.rootDir ?? ""
            )
            return (
              <DropdownMenuItem
                key={workspace.workspaceId}
                onSelect={() => onSelectRemoteWorkspace?.(workspace)}
                data-testid={`root-option-${workspace.workspaceId}`}
              >
                <CheckIcon
                  className={cn("size-3.5", target === rootDir ? "opacity-100" : "opacity-0")}
                />
                <span className="min-w-0 flex-1 truncate">{workspace.displayName}</span>
              </DropdownMenuItem>
            )
          })}
        </DropdownMenuContent>
      </DropdownMenu>
    )
  }

  const copies = taskCopies ?? []
  // Only meaningful when there is more than one directory to choose from: the
  // workspace's roots, plus the conversation's copies of them.
  if (roots.length + copies.length <= 1) return null

  const current = [...copies, ...roots].find((r) => r.path === rootDir)
  const option = (r: WorkspaceRoot) => (
    <DropdownMenuItem
      key={r.id}
      onSelect={() => setRootDir(r.path)}
      data-testid={`root-option-${r.id}`}
    >
      <CheckIcon className={cn("size-3.5", r.path === rootDir ? "opacity-100" : "opacity-0")} />
      <span className="min-w-0 flex-1 truncate" title={r.path}>
        {rootLabel(r)}
      </span>
      {r.isPrimary && (
        <span className="ml-auto text-[10px] text-muted-foreground">{t("roots.primary")}</span>
      )}
    </DropdownMenuItem>
  )

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className="h-7 gap-1 px-1.5 text-xs"
          aria-label={t("roots.switchRoot")}
          data-testid="root-switcher"
        >
          <FolderGitIcon className="size-3.5" />
          <span className="max-w-32 truncate">
            {current ? rootLabel(current) : t("roots.select")}
          </span>
          <ChevronsUpDownIcon className="size-3 opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        {copies.length > 0 ? (
          <>
            <DropdownMenuLabel className="text-[11px] text-muted-foreground">
              {t("roots.taskCopies")}
            </DropdownMenuLabel>
            {copies.map(option)}
            {roots.length > 0 && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel className="text-[11px] text-muted-foreground">
                  {t("roots.originals")}
                </DropdownMenuLabel>
                {roots.map(option)}
              </>
            )}
          </>
        ) : (
          roots.map(option)
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
