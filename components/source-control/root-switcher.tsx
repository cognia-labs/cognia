"use client"

/**
 * RootSwitcher — for multi-root workspaces, lets the user point the Source
 * Control panel at a specific mounted root. A managed conversation's task
 * copies are listed first, in their own group, with the workspace's own
 * checkouts after them. The always-mounted
 * `useGitRepoFollower` auto-binds to the active project's PRIMARY root on
 * workspace switch; this switcher overrides that binding to a secondary root
 * without fighting the auto-follow (the follow guard tracks the primary, so a
 * manual pick persists until the workspace itself changes).
 *
 * Renders nothing when there is nothing to choose: the one directory on offer is
 * the one already shown. Shown in every state of the panel, the ones without a
 * repository on screen included, since choosing another is the way out of them.
 */

import { Fragment } from "react"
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
import { parseGitTarget } from "@/lib/git/target"
import { repoFolderName } from "@/lib/git/repo-label"
import { offeredWorkspace, remoteWorkspaceRoot } from "@/hooks/git/use-git-repo"

const EMPTY_ROOTS: WorkspaceRoot[] = []

interface SwitcherOption {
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
  density?: "compact" | "touch"
}

export function RootSwitcher({
  roots: explicitRoots,
  taskCopies,
  remoteWorkspaces,
  onSelectRemoteWorkspace,
  density = "compact",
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

  const local = (root: WorkspaceRoot): SwitcherOption => ({
    id: root.id,
    root: root.path,
    active: root.path === rootDir,
    label: rootLabel(root),
    title: root.path,
    primary: root.isPrimary,
    select: () => setRootDir(root.path),
  })
  const groups: { label: string | null; options: SwitcherOption[] }[] = remoteWorkspaces
    ? [
        {
          label: null,
          options: remoteWorkspaces.map((workspace) => ({
            id: workspace.workspaceId,
            root: remoteWorkspaceRoot(workspace),
            active: offeredWorkspace(rootDir, [workspace]) !== undefined,
            label: workspace.displayName,
            select: () => onSelectRemoteWorkspace?.(workspace),
          })),
        },
      ]
    : taskCopies?.length
      ? [
          { label: t("roots.taskCopies"), options: taskCopies.map(local) },
          { label: t("roots.originals"), options: roots.map(local) },
        ]
      : [{ label: null, options: roots.map(local) }]
  const shown = groups.filter((group) => group.options.length > 0)
  const options = shown.flatMap((group) => group.options)
  if (options.every((option) => option.root === rootDir)) return null

  const current = options.find((option) => option.active)
  // Bound to a repository that is not on the list, as a link to one can do:
  // say which, rather than that none was chosen.
  const unlisted =
    rootDir && parseGitTarget(rootDir).kind === "local" ? repoFolderName(rootDir) : null

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          className={cn("gap-1 px-1.5 text-xs", density === "touch" ? "h-9" : "h-7")}
          aria-label={t("roots.switchRoot")}
          data-testid="root-switcher"
        >
          <FolderGitIcon className="size-3.5" />
          <span className="max-w-32 truncate">
            {current?.label ?? unlisted ?? t("roots.select")}
          </span>
          <ChevronsUpDownIcon className="size-3 opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        {shown.map((group, index) => (
          <Fragment key={group.label ?? "all"}>
            {index > 0 ? <DropdownMenuSeparator /> : null}
            {group.label ? (
              <DropdownMenuLabel className="text-[11px] text-muted-foreground">
                {group.label}
              </DropdownMenuLabel>
            ) : null}
            {group.options.map((option) => (
              <DropdownMenuItem
                key={option.id}
                className={cn(density === "touch" && "min-h-11")}
                onSelect={option.select}
                data-testid={`root-option-${option.id}`}
              >
                <CheckIcon
                  className={cn("size-3.5", option.active ? "opacity-100" : "opacity-0")}
                />
                <span className="min-w-0 flex-1 truncate" title={option.title}>
                  {option.label}
                </span>
                {option.primary && (
                  <span className="ml-auto text-[10px] text-muted-foreground">
                    {t("roots.primary")}
                  </span>
                )}
              </DropdownMenuItem>
            ))}
          </Fragment>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
