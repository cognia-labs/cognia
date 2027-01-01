"use client"

/**
 * What the Files page shows right now (ADR-0223): the aggregated entries run
 * through the place, the lens, the filters and the search, in the view's
 * order, plus what the sidebar and the folder view need alongside.
 *
 * "Now" moves once a minute — enough for "modified in the last day" and the
 * Suggested score, without re-sorting a large library every second.
 */

import { useDeferredValue, useEffect, useMemo, useState } from "react"

import type { LibraryFolder } from "@/lib/db/files-library-types"
import { entryRecency } from "@/lib/files-library/aggregate"
import {
  filterFilesEntries,
  folderMatchesSearch,
  hasActiveFilters,
  matchesSection,
  sortFilesEntries,
} from "@/lib/files-library/filter"
import { childLibraryFolders } from "@/lib/files-library/folder-tree"
import { teamSectionFolderId } from "@/lib/files-library/team-section"
import type { FilesEntry } from "@/lib/files-library/types"
import type { FilesSection } from "@/types/files-library/places"
import { useFilesLibraryStore } from "@/stores/files-library"
import { useProjectStore } from "@/stores/project/project-store"

/** How many recent items the sidebar lists before "Show more". */
export const FILES_SIDEBAR_RECENTS = 5

const RECENT_SECTION = { kind: "recent" } as const

const CLOCK_MS = 60_000

function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_MS)
    return () => clearInterval(timer)
  }, [])
  return now
}

/** What the sidebar shows of a library: its newest few and how full its Trash is. */
export interface FilesSidebarFacts {
  recents: FilesEntry[]
  trashCount: number
}

/** The sidebar's facts over a library's entries (nothing trashed or removed in Recents). */
export function filesSidebarFacts(entries: readonly FilesEntry[] | undefined): FilesSidebarFacts {
  if (!entries) return { recents: [], trashCount: 0 }
  let trashed = 0
  const live: FilesEntry[] = []
  for (const entry of entries) {
    if (entry.trashedAt !== undefined) trashed += 1
    // The Recents place's own rule: an unkept, unopened workspace file waits in its group.
    else if (matchesSection(entry, RECENT_SECTION)) live.push(entry)
  }
  live.sort((a, b) => entryRecency(b) - entryRecency(a) || a.key.localeCompare(b.key))
  return { recents: live.slice(0, FILES_SIDEBAR_RECENTS), trashCount: trashed }
}

/** The subfolders a place shows: a local folder's children, or a team folder's. */
export function placeChildFolders(
  folders: readonly LibraryFolder[],
  section: FilesSection
): LibraryFolder[] {
  if (section.kind === "folder") return childLibraryFolders(folders, section.folderId)
  if (section.kind === "team" && section.trash !== true) {
    return childLibraryFolders(folders, teamSectionFolderId(section))
  }
  return []
}

export interface FilesView {
  /** Every entry the view holds, in order (undefined while loading). */
  visible: FilesEntry[] | undefined
  /**
   * Subfolders of the folder in view, or during a search the ones it matched;
   * empty outside a folder place.
   */
  childFolders: readonly LibraryFolder[]
  /** Newest few by activity, for the sidebar (nothing trashed or removed). */
  recents: FilesEntry[]
  /** A search or filter is narrowing the view. */
  filtered: boolean
  /** How many items are in the Trash. */
  trashCount: number
  now: number
}

export function useFilesView(
  entries: readonly FilesEntry[] | undefined,
  folders: readonly LibraryFolder[],
  /** Content matches for the search the entries cannot answer themselves. */
  contentMatches?: ReadonlySet<string>,
  /** The folders a search of the whole library matched, wherever they are. */
  foundFolders?: readonly LibraryFolder[]
): FilesView {
  const now = useMinuteClock()
  const activeProjectId = useProjectStore((s) => s.activeProjectId)
  const section = useFilesLibraryStore((s) => s.section)
  const lens = useFilesLibraryStore((s) => s.lens)
  const sort = useFilesLibraryStore((s) => s.sort)
  const filters = useFilesLibraryStore((s) => s.filters)
  const projectScope = useFilesLibraryStore((s) => s.projectScope)
  const search = useFilesLibraryStore((s) => s.search)
  const deferredSearch = useDeferredValue(search)

  const visible = useMemo(() => {
    if (!entries) return undefined
    const query = {
      section,
      lens,
      filters: { ...filters, projectScope },
      search: deferredSearch,
      activeProjectId,
      now,
      ...(contentMatches ? { contentMatches } : {}),
    }
    return sortFilesEntries(filterFilesEntries(entries, query), sort, query)
  }, [
    entries,
    section,
    lens,
    filters,
    projectScope,
    deferredSearch,
    activeProjectId,
    now,
    sort,
    contentMatches,
  ])

  const childFolders = useMemo(() => {
    const searching = deferredSearch.trim().length > 0
    if (searching && foundFolders) return foundFolders
    const children = placeChildFolders(folders, section)
    return searching
      ? children.filter((folder) => folderMatchesSearch(folder, deferredSearch))
      : children
  }, [folders, section, foundFolders, deferredSearch])

  const { recents, trashCount } = useMemo(() => filesSidebarFacts(entries), [entries])

  return {
    visible,
    childFolders,
    recents,
    filtered: hasActiveFilters({ ...filters, projectScope }, deferredSearch),
    trashCount,
    now,
  }
}
