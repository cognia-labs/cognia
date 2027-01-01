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
import { parseGitTarget } from "@/lib/git/target"
import { repoFolderName } from "@/lib/git/repo-label"
import { useRepositoryOptions, type RepositorySources } from "@/hooks/git/use-repository-options"

interface RootSwitcherProps extends RepositorySources {
  density?: "compact" | "touch"
}

export function RootSwitcher({
  roots,
  taskCopies,
  remoteWorkspaces,
  onSelectRemoteWorkspace,
  density = "compact",
}: RootSwitcherProps = {}) {
  const t = useTranslations("sourceControl")
  const rootDir = useGitStore((s) => s.rootDir)
  const bound = useGitStore((s) => s.rootFolder ?? s.rootDir)
  const shown = useRepositoryOptions({
    roots,
    taskCopies,
    remoteWorkspaces,
    onSelectRemoteWorkspace,
  })
  const options = shown.flatMap((group) => group.options)
  if (options.every((option) => option.root === bound)) return null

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
          className={cn(
            "min-w-0 shrink-[0.25] gap-1 px-1.5 text-xs",
            density === "touch" ? "h-9" : "h-7"
          )}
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
          <Fragment key={group.kind}>
            {index > 0 ? <DropdownMenuSeparator /> : null}
            {/* One kind needs no name: that is what the button is about. */}
            {shown.length > 1 && group.kind !== "remote" ? (
              <DropdownMenuLabel className="text-[11px] text-muted-foreground">
                {t(`roots.${group.kind}`)}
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
