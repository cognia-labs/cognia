"use client"

/**
 * What an empty Files view says (ADR-0223). A search or filter that hid
 * everything offers to clear it; the Trash, a lens and each kind of place
 * explain what would appear there. The Workspace files group says what lands
 * in it, or, where this device lists none, that the desktop app does. A team
 * files folder (ADR-0262) has its own copy: the folder, each server view,
 * and the workspace's Trash.
 */

import { useTranslations } from "next-intl"
import {
  AlertCircleIcon,
  BookmarkIcon,
  BotIcon,
  ClockIcon,
  CloudIcon,
  FolderOpenIcon,
  HardDriveIcon,
  SearchXIcon,
  StarIcon,
  Trash2Icon,
  UserIcon,
  Users2Icon,
  type LucideIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import { useFilesOps } from "@/hooks/files-library/files-backend"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import type { FilesLens, FilesSection } from "@/types/files-library/places"

export type FilesEmptyCopy =
  | "search"
  | "searchFailed"
  | "teamSearchFailed"
  | "trash"
  | "favorites"
  | "mine"
  | "ai"
  | "shared"
  | "recent"
  | "folder"
  | "collection"
  | "group"
  | "workspace"
  | "workspaceHeldBack"
  | "all"
  | "team"
  | "teamTrash"
  | "teamMine"
  | "teamAi"
  | "teamShared"

const ICONS: Record<FilesEmptyCopy, LucideIcon> = {
  search: SearchXIcon,
  searchFailed: AlertCircleIcon,
  teamSearchFailed: AlertCircleIcon,
  trash: Trash2Icon,
  favorites: StarIcon,
  mine: UserIcon,
  ai: BotIcon,
  shared: Users2Icon,
  recent: ClockIcon,
  folder: FolderOpenIcon,
  collection: BookmarkIcon,
  group: FolderOpenIcon,
  workspace: HardDriveIcon,
  workspaceHeldBack: HardDriveIcon,
  all: FolderOpenIcon,
  team: CloudIcon,
  teamTrash: Trash2Icon,
  teamMine: UserIcon,
  teamAi: BotIcon,
  teamShared: Users2Icon,
}

const TEAM_LENS_COPY = {
  mine: "teamMine",
  ai: "teamAi",
  shared: "teamShared",
} as const satisfies Partial<Record<FilesLens, FilesEmptyCopy>>

/**
 * Which copy an empty view gets: failed search first, filters next, then the
 * Trash, a Workspace files group this device lists none for, a lens, the place.
 */
export function filesEmptyCopy(
  section: FilesSection,
  lens: FilesLens,
  filtered: boolean,
  workspaceHeldBack = false,
  searchFailed = false
): FilesEmptyCopy {
  if (filtered && searchFailed) return section.kind === "team" ? "teamSearchFailed" : "searchFailed"
  if (filtered) return "search"
  if (section.kind === "trash") return "trash"
  if (section.kind === "team") {
    if (section.trash === true) return "teamTrash"
    return lens in TEAM_LENS_COPY ? TEAM_LENS_COPY[lens as keyof typeof TEAM_LENS_COPY] : "team"
  }
  const workspace = section.kind === "group" && section.group === "workspace"
  if (workspace && workspaceHeldBack) return "workspaceHeldBack"
  if (lens !== "suggested") return lens
  return workspace ? "workspace" : section.kind
}

export function FilesEmpty({
  section,
  lens,
  filtered,
  onClear,
  searchError,
  onRetrySearch,
  touch = false,
}: {
  section: FilesSection
  lens: FilesLens
  filtered: boolean
  onClear: () => void
  /** Set when a remote body search failed, so an empty state never claims "No matches". */
  searchError?: string
  onRetrySearch?: () => void
  /** The phone layout: nothing drags there, so an empty folder says how to fill it by tap. */
  touch?: boolean
}) {
  const t = useTranslations("files.empty")
  const heldBack = useFilesOps().capabilities.workspaceFiles !== true
  const copy = filesEmptyCopy(section, lens, filtered, heldBack, Boolean(searchError))
  const Icon = ICONS[copy]
  return (
    <Empty className="border-0 py-16" data-testid={`files-empty-${copy}`}>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Icon aria-hidden />
        </EmptyMedia>
        <EmptyTitle>{t(`${copy}.title`)}</EmptyTitle>
        <EmptyDescription>
          {touch && copy === "folder" ? t("folder.descriptionTouch") : t(`${copy}.description`)}
        </EmptyDescription>
      </EmptyHeader>
      {filtered ? (
        <EmptyContent className="flex flex-wrap justify-center gap-2">
          {searchError && onRetrySearch ? (
            <Button
              variant="default"
              size="sm"
              onClick={onRetrySearch}
              data-testid="files-empty-retry-search"
            >
              {t("retrySearch")}
            </Button>
          ) : null}
          <Button variant="outline" size="sm" onClick={onClear} data-testid="files-empty-clear">
            {t("clear")}
          </Button>
        </EmptyContent>
      ) : null}
    </Empty>
  )
}
