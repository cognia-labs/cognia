"use client"

/**
 * Where the Files view is (ADR-0223): the place's name, and inside a folder
 * the path back up to "All folders" with the current folder's menu beside it.
 * The header uses `useFilesPlaceTitle` for its title; the breadcrumb renders
 * only inside a folder.
 *
 * A team files place (ADR-0262) reads as its workspace and the path below
 * it; the team backend lists the workspace root as a folder named after the
 * workspace, and every folder on the way down.
 */

import { useTranslations } from "next-intl"
import { ChevronRightIcon, CloudIcon, LayoutGridIcon, MoreHorizontalIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useFilesBackendContext } from "@/hooks/files-library/files-backend"
import type { FilesActions } from "@/hooks/files-library/use-files-actions"
import {
  ROOT_LIBRARY_FOLDER_ID,
  type LibraryFolder,
  type LibrarySmartCollection,
} from "@/lib/db/files-library-types"
import { libraryFolderPath } from "@/lib/files-library/folder-tree"
import { teamFolderId } from "@/lib/files-library/team-section"
import type { FilesSection, FilesTeamSection } from "@/types/files-library/places"
import { cn } from "@/lib/utils"
import { useFilesLibraryStore } from "@/stores/files-library"

import { FilesFolderGlyph } from "./files-folder-glyph"
import { useFilesFolderMenu } from "./files-folder-menu"
import { FilesMenuNodes } from "./files-menu"

/** The header title for a place. */
export function useFilesPlaceTitle(
  folders: readonly LibraryFolder[],
  collections: readonly LibrarySmartCollection[] = []
): string {
  const t = useTranslations("files")
  const section = useFilesLibraryStore((s) => s.section)
  return placeTitle(section, folders, t, collections)
}

/** A team workspace's name: its root folder's, as the team backend lists it. */
function teamWorkspaceName(
  section: FilesTeamSection,
  folders: readonly LibraryFolder[],
  t: (key: string) => string
): string {
  return (
    folders.find((folder) => folder.id === teamFolderId(section.workspaceId, ""))?.name ??
    t("team.groupLabel")
  )
}

export function placeTitle(
  section: FilesSection,
  folders: readonly LibraryFolder[],
  t: (key: string, values?: Record<string, string>) => string,
  collections: readonly LibrarySmartCollection[] = []
): string {
  switch (section.kind) {
    case "all":
      return t("places.all")
    case "group":
      return t(`places.groups.${section.group}`)
    case "recent":
      return t("places.recents")
    case "trash":
      return t("places.trash")
    case "folder":
      if (section.folderId === ROOT_LIBRARY_FOLDER_ID) return t("folders.root")
      return folders.find((folder) => folder.id === section.folderId)?.name ?? t("folders.root")
    case "collection":
      return (
        collections.find((collection) => collection.id === section.collectionId)?.name ??
        t("places.collections")
      )
    case "team": {
      if (section.sharedWithMe === true) return t("team.sharedWithMeTitle")
      const workspace = teamWorkspaceName(section, folders, t)
      if (section.trash === true) return t("team.trashTitle", { workspace })
      return section.path ? (section.path.split("/").at(-1) ?? workspace) : workspace
    }
  }
}

function CurrentFolderMenu({
  folder,
  actions,
}: {
  folder: LibraryFolder
  actions: Pick<FilesActions, "setFolderStyle">
}) {
  const t = useTranslations("files")
  const nodes = useFilesFolderMenu(folder, actions)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="size-7"
          aria-label={t("folders.menu", { name: folder.name })}
          data-testid="files-breadcrumb-menu"
        >
          <MoreHorizontalIcon className="size-4" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <FilesMenuNodes nodes={nodes} kind="dropdown" testIdPrefix="files-folder-action" />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function FilesBreadcrumb({
  folders,
  actions,
}: {
  folders: readonly LibraryFolder[]
  actions: Pick<FilesActions, "setFolderStyle">
}) {
  const t = useTranslations("files")
  const section = useFilesLibraryStore((s) => s.section)
  const setSection = useFilesLibraryStore((s) => s.setSection)
  if (section.kind === "team") {
    return <TeamBreadcrumb section={section} folders={folders} actions={actions} />
  }
  if (section.kind !== "folder") return null
  const path = libraryFolderPath(folders, section.folderId)
  const current = path.at(-1)

  return (
    <nav
      aria-label={t("folders.breadcrumbAria")}
      className="flex min-w-0 items-center gap-1 overflow-x-auto text-sm text-muted-foreground"
      data-testid="files-breadcrumb"
    >
      <button
        type="button"
        onClick={() => setSection({ kind: "folder", folderId: ROOT_LIBRARY_FOLDER_ID })}
        aria-current={path.length === 0 ? "page" : undefined}
        className={cn(
          "inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5 whitespace-nowrap hover:text-foreground",
          path.length === 0 && "font-medium text-foreground"
        )}
        data-testid="files-breadcrumb-root"
      >
        <LayoutGridIcon className="size-3.5" aria-hidden />
        {t("folders.root")}
      </button>
      {path.map((folder, index) => {
        const last = index === path.length - 1
        return (
          <span key={folder.id} className="flex min-w-0 shrink-0 items-center gap-1">
            <ChevronRightIcon className="size-3.5 shrink-0" aria-hidden />
            <button
              type="button"
              onClick={() => setSection({ kind: "folder", folderId: folder.id })}
              aria-current={last ? "page" : undefined}
              className={cn(
                "inline-flex max-w-[12rem] items-center gap-1 rounded px-1 py-0.5 hover:text-foreground",
                last && "font-medium text-foreground"
              )}
              data-testid={`files-breadcrumb-${folder.id}`}
            >
              <FilesFolderGlyph folder={folder} className="size-3.5" />
              <span className="truncate">{folder.name}</span>
            </button>
          </span>
        )
      })}
      {current ? <CurrentFolderMenu folder={current} actions={actions} /> : null}
    </nav>
  )
}

/** A team place's path: its workspace, then each folder down to the one in view. */
function TeamBreadcrumb({
  section,
  folders,
  actions,
}: {
  section: FilesTeamSection
  folders: readonly LibraryFolder[]
  actions: Pick<FilesActions, "setFolderStyle">
}) {
  const t = useTranslations("files")
  const setSection = useFilesLibraryStore((s) => s.setSection)
  const folderMeta = useFilesBackendContext()?.source.folderMeta
  const segments = section.trash === true || !section.path ? [] : section.path.split("/")
  const currentId = teamFolderId(section.workspaceId, section.path)
  // A path alone names no folder to act on: the menu waits for the server to.
  const current = folderMeta?.has(currentId)
    ? folders.find((folder) => folder.id === currentId)
    : undefined
  const open = (path: string) =>
    setSection({ kind: "team", workspaceId: section.workspaceId, path })

  return (
    <nav
      aria-label={t("folders.breadcrumbAria")}
      className="flex min-w-0 items-center gap-1 overflow-x-auto text-sm text-muted-foreground"
      data-testid="files-breadcrumb"
    >
      <button
        type="button"
        onClick={() => open("")}
        aria-current={segments.length === 0 && section.trash !== true ? "page" : undefined}
        className={cn(
          "inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5 whitespace-nowrap hover:text-foreground",
          segments.length === 0 && "font-medium text-foreground"
        )}
        data-testid="files-breadcrumb-team-root"
      >
        <CloudIcon className="size-3.5" aria-hidden />
        {teamWorkspaceName(section, folders, t)}
      </button>
      {section.trash === true ? (
        <span className="flex shrink-0 items-center gap-1">
          <ChevronRightIcon className="size-3.5 shrink-0" aria-hidden />
          <span className="px-1 py-0.5 font-medium text-foreground">{t("places.trash")}</span>
        </span>
      ) : null}
      {segments.map((segment, index) => {
        const last = index === segments.length - 1
        const path = segments.slice(0, index + 1).join("/")
        return (
          <span key={path} className="flex min-w-0 shrink-0 items-center gap-1">
            <ChevronRightIcon className="size-3.5 shrink-0" aria-hidden />
            <button
              type="button"
              onClick={() => open(path)}
              aria-current={last ? "page" : undefined}
              className={cn(
                "inline-flex max-w-[12rem] items-center gap-1 rounded px-1 py-0.5 hover:text-foreground",
                last && "font-medium text-foreground"
              )}
              data-testid={`files-breadcrumb-team-${path}`}
            >
              <span className="truncate">{segment}</span>
            </button>
          </span>
        )
      })}
      {current ? <CurrentFolderMenu folder={current} actions={actions} /> : null}
    </nav>
  )
}
