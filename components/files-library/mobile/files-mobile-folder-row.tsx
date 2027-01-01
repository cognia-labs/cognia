"use client"

/**
 * A subfolder on a phone-width Files page (ADR-0223 §9), listed above the
 * folder's items the way the desktop list puts folder rows first:
 *
 *   [glyph]  Research                                       3 d    ⋯
 *            4 items
 *
 * A tap opens the folder; "⋯" (44px) carries the folder's own menu — new
 * subfolder, rename, color, icon, delete. Folders are not selectable and not
 * dragged here; re-parenting a folder is a desktop gesture. A team files folder
 * (ADR-0262) opens its team place and shows no item count (a listing holds
 * one folder), but where it is when a search found it.
 */

import { useLocale, useTranslations } from "next-intl"
import { ChevronRightIcon, LockIcon, MoreHorizontalIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type { FilesActions } from "@/hooks/files-library/use-files-actions"
import type { LibraryFolder } from "@/lib/db/files-library-types"
import { parseTeamFolderId } from "@/lib/files-library/team-section"
import { relativeCompact } from "@/lib/notifications/functional-toast/relative-time"
import { useFilesLibraryStore } from "@/stores/files-library"

import { FilesFolderGlyph } from "../files-folder-glyph"
import { useFilesFolderMenu } from "../files-folder-menu"
import { FilesMenuNodes } from "../files-menu"

export interface FilesMobileFolderRowProps {
  folder: LibraryFolder
  /** Items filed directly in the folder. */
  itemCount: number
  actions: Pick<FilesActions, "setFolderStyle">
  now: number
  /** Team folder marked as restricted. */
  restricted?: boolean
  /** Where the folder is, when a search found it. */
  location?: string
}

export function FilesMobileFolderRow({
  folder,
  itemCount,
  actions,
  now,
  restricted,
  location,
}: FilesMobileFolderRowProps) {
  const t = useTranslations("files")
  const locale = useLocale()
  const openFolder = useFilesLibraryStore((s) => s.openFolder)
  const nodes = useFilesFolderMenu(folder, actions)

  return (
    <li
      className="not-last:border-b flex min-w-0 items-center gap-1 pr-1"
      data-testid={`files-mobile-folder-${folder.id}`}
    >
      <button
        type="button"
        onClick={() => openFolder(folder.id)}
        aria-label={t("folders.open", { name: folder.name })}
        className="flex min-h-14 min-w-0 flex-1 items-center gap-3 py-2 pl-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60 active:bg-muted/50"
        data-testid={`files-mobile-folder-open-${folder.id}`}
      >
        <span className="flex size-10 shrink-0 items-center justify-center">
          <FilesFolderGlyph folder={folder} className="size-6" />
        </span>
        <span className="min-w-0 flex-1 space-y-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-sm font-medium">{folder.name}</span>
            {restricted ? (
              <LockIcon
                className="size-3 shrink-0 text-muted-foreground"
                role="img"
                aria-label={t("folders.restrictedBadge")}
              />
            ) : null}
            {parseTeamFolderId(folder.id) ? null : (
              <span className="ml-auto shrink-0 pl-2 text-[11px] text-muted-foreground tabular-nums">
                {relativeCompact(Math.min(folder.updatedAt, now), now, locale)}
              </span>
            )}
          </span>
          {location || !parseTeamFolderId(folder.id) ? (
            <span className="block truncate text-[11px] text-muted-foreground">
              {location ?? t("folders.itemCount", { count: itemCount })}
            </span>
          ) : null}
        </span>
        <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="size-11 shrink-0"
            aria-label={t("folders.menu", { name: folder.name })}
            data-testid={`files-folder-item-menu-${folder.id}`}
          >
            <MoreHorizontalIcon className="size-4" aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60">
          <FilesMenuNodes nodes={nodes} kind="dropdown" testIdPrefix="files-folder-action" />
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  )
}
