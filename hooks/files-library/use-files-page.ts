"use client"

/**
 * Everything the Files page draws from, whatever its layout (ADR-0223): the
 * entries and folders, the actions, the view (place × lens × filters ×
 * search), the selection and the URL, plus the paging and the facts both the
 * desktop layout and the phone layout read off them.
 *
 * One model, two bodies: `components/files-library/files-library.tsx` lays it
 * out as a sidebar, a grid or sortable table and a preview pane; on a phone
 * width `components/files-library/mobile/files-mobile-library.tsx` lays the
 * same model out as a two-line list with a place sheet, a preview drawer and a
 * bottom bulk dock. Neither recomputes what the other already knows.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import type { LibraryFolder, LibrarySmartCollection } from "@/lib/db/files-library-types"
import { extractMatchSnippet } from "@/lib/files-library/text-index"
import {
  folderMatchesSearch,
  matchesLens,
  matchesProject,
  matchesSection,
} from "@/lib/files-library/filter"
import {
  heldBackOf,
  type FilesFolderMeta,
  type FilesOps,
  type FilesTrashedFolder,
} from "@/lib/files-library/ops"
import { isTrashSection, type FilesEntry } from "@/lib/files-library/types"
import { type FilesLens, type FilesSection } from "@/types/files-library/places"
import { hasLocalWorkspaceFiles } from "@/lib/files-library/workspace-files-io"
import { useFilesLibraryStore } from "@/stores/files-library"
import { useProjectStore } from "@/stores/project/project-store"

import {
  useFilesBackendContext,
  useFilesHomeBackend,
  useLocalFilesBackend,
  type FilesBackend,
} from "./files-backend"
import { useFilesActions, type FilesActions } from "./use-files-actions"
import { useFilesSelection, type FilesSelection } from "./use-files-selection"
import { filesSidebarFacts, useFilesView, type FilesView } from "./use-files-view"

/** Items rendered per "Show more" step; keeps a large library's first paint cheap. */
export const FILES_PAGE_SIZE = 60

const NO_COLLECTIONS: LibrarySmartCollection[] = []
const NO_SNIPPETS: ReadonlyMap<string, string> = new Map()

/**
 * What the sidebar draws: the page's own library (its folders, collections,
 * newest few and Trash) and actions over it, even while a team place has
 * its own backend mounted (ADR-0262).
 */
export interface FilesSidebarModel {
  folders: LibraryFolder[]
  collections: LibrarySmartCollection[]
  recents: FilesEntry[]
  trashCount: number
  actions: FilesActions
  /** The page is in a place with its own backend (a team folder), not the home library. */
  away: boolean
}

export interface FilesPage {
  /** Every aggregated entry (undefined while the first load runs). */
  entries: FilesEntry[] | undefined
  /** The sidebar's library: the home one, wherever the page is. */
  sidebar: FilesSidebarModel
  folders: LibraryFolder[]
  collections: LibrarySmartCollection[]
  actions: FilesActions
  view: FilesView
  selection: FilesSelection
  section: FilesSection
  lens: FilesLens
  trash: boolean
  /** The rendered slice of `view.visible`. */
  page: FilesEntry[]
  /** More of the view is waiting behind "Show more". */
  hasMore: boolean
  showMore: () => void
  /** Expand the rendered slice if needed so `key` is mounted in the DOM. */
  ensureRendered: (key: string) => void
  /** Older images exist beyond the loaded page and this place lists images. */
  showImagesMore: boolean
  loadMoreImages: () => void
  /** Nothing to show: no items and no subfolders. */
  empty: boolean
  /**
   * The template strip belongs on this view (Suggested, All, nothing narrowing
   * it) and documents can be made here (not on a paired device, ADR-0223 §9).
   */
  showTemplates: boolean
  /** Items filed directly in each folder, as the folder view would show them. */
  folderItemCounts: ReadonlyMap<string, number>
  /** The entry the preview shows, if it is still in the library. */
  previewed: FilesEntry | undefined
  /** The library's operations and what it can do here. */
  ops: FilesOps
  /** Read the library again; absent where it is live (this device's own). */
  refresh?: () => Promise<void>
  /** The last read of a remote library failed (a `files.errors.*` code). */
  error?: string
  /** The last remote body search failed (`files.errors.*` code). */
  searchError?: string
  /** Re-run a failed remote body search. */
  retrySearch?: () => void
  /** True when the remote body search hit its result cap. */
  searchTruncated?: boolean
  /** What each match of the active search is shown with, by entry key or folder id. */
  searchSnippets: ReadonlyMap<string, string>
  /**
   * True while searching a place that contains unextracted binary uploads or
   * workspace files whose disk contents cannot be searched from this device.
   */
  searchBounded: boolean
  /** Persistent folder metadata keyed by `LibraryFolder.id`. */
  folderMeta: ReadonlyMap<string, FilesFolderMeta>
  /** Trashed persistent folders for whole-folder restore/purge. */
  trashedFolders: readonly FilesTrashedFolder[]
  /** The Trash in view holds something, and this person may end it. */
  canEmptyTrash: boolean
  /** Present when the current folder returned 403 restricted_folder. */
  restrictedFolder?: { workspaceId: string; folderId: string; path: string }
}

const NO_FOLDER_META: ReadonlyMap<string, FilesFolderMeta> = new Map()
const NO_TRASHED_FOLDERS: readonly FilesTrashedFolder[] = []

/**
 * The page model over the backend `FilesLibrary` mounted. Without one it reads
 * this device's own library, which is what a page rendered on its own (and
 * every test that does so) has always meant.
 */
export function useFilesPage(): FilesPage {
  const mounted = useFilesBackendContext()
  const home = useFilesHomeBackend()
  // Mounted either way (hooks keep their order); it reads only when needed.
  const local = useLocalFilesBackend({ enabled: mounted === null })
  const backend = mounted ?? local
  return useFilesPageOver(backend, home ?? backend)
}

function useFilesPageOver(backend: FilesBackend, home: FilesBackend): FilesPage {
  const { source, ops } = backend
  const { entries, imagesTruncated, loadMoreImages, folders } = source
  const collections = source.collections ?? NO_COLLECTIONS
  const actions = useFilesActions(ops)
  const away = home !== backend
  // Always called (hook order); over the home ops it is the sidebar's.
  const homeActions = useFilesActions(home.ops)
  const homeEntries = home.source.entries
  const homeFolders = home.source.folders
  const homeCollections = home.source.collections ?? NO_COLLECTIONS
  const sidebarFacts = useMemo(() => filesSidebarFacts(homeEntries), [homeEntries])
  const sidebar = useMemo<FilesSidebarModel>(
    () => ({
      folders: homeFolders,
      collections: homeCollections,
      recents: sidebarFacts.recents,
      trashCount: sidebarFacts.trashCount,
      actions: away ? homeActions : actions,
      away,
    }),
    [homeFolders, homeCollections, sidebarFacts, away, homeActions, actions]
  )
  const view = useFilesView(entries, folders, source.contentMatches, source.foundFolders)
  const selection = useFilesSelection(view.visible)

  const section = useFilesLibraryStore((s) => s.section)
  const lens = useFilesLibraryStore((s) => s.lens)
  const sort = useFilesLibraryStore((s) => s.sort)
  const filters = useFilesLibraryStore((s) => s.filters)
  const projectScope = useFilesLibraryStore((s) => s.projectScope)
  const search = useFilesLibraryStore((s) => s.search)
  const selectedKey = useFilesLibraryStore((s) => s.selectedKey)
  const select = useFilesLibraryStore((s) => s.select)
  const setEmptyTrashOpen = useFilesLibraryStore((s) => s.setEmptyTrashOpen)
  const applyCollection = useFilesLibraryStore((s) => s.applyCollection)
  const activeProjectId = useProjectStore((s) => s.activeProjectId)
  const appliedCollectionRef = useRef<string | null>(null)

  // Clear preview, selection, and trash dialogs if the listing is cleared on an
  // authoritative error (403/401/404/signed-out) so stale item state cannot linger.
  const clearSelection = selection.clear
  useEffect(() => {
    if (entries === undefined && source.error) {
      select(null)
      clearSelection()
      setEmptyTrashOpen(false)
    }
  }, [entries, source.error, select, clearSelection, setEmptyTrashOpen])

  useEffect(() => {
    if (section.kind !== "collection") {
      appliedCollectionRef.current = null
      return
    }
    if (appliedCollectionRef.current === section.collectionId) return
    const found = collections.find((c) => c.id === section.collectionId)
    if (found) {
      appliedCollectionRef.current = found.id
      applyCollection(found)
    }
  }, [section, collections, applyCollection])

  const visible = view.visible
  // "Show more" lasts until the view changes, not until an item is trashed.
  const viewKey = JSON.stringify([section, lens, sort, filters, search])
  const [limit, setLimit] = useState({ for: "", count: FILES_PAGE_SIZE })
  const shown = limit.for === viewKey ? limit.count : FILES_PAGE_SIZE
  const page = useMemo(() => (visible ?? []).slice(0, shown), [visible, shown])
  const hasMoreServer = source.hasMoreEntries === true
  const loadMoreServer = source.loadMoreEntries
  const showMore = useCallback(() => {
    const nextShown = shown + FILES_PAGE_SIZE
    setLimit({ for: viewKey, count: nextShown })
    if (hasMoreServer && loadMoreServer && (!visible || visible.length <= nextShown)) {
      void loadMoreServer()
    }
  }, [viewKey, shown, hasMoreServer, loadMoreServer, visible])
  const ensureRendered = useCallback(
    (key: string) => {
      if (!visible) return
      const index = visible.findIndex((entry) => entry.key === key)
      if (index < 0) return
      setLimit((current) => {
        const activeShown = current.for === viewKey ? current.count : FILES_PAGE_SIZE
        if (index < activeShown) return current
        const nextCount = Math.ceil((index + 1) / FILES_PAGE_SIZE) * FILES_PAGE_SIZE
        return { for: viewKey, count: nextCount }
      })
    },
    [visible, viewKey]
  )

  const canSearchWorkspaceContent = ops.mode === "remote" || hasLocalWorkspaceFiles()
  const searchBounded = useMemo(() => {
    if (!entries || !search.trim()) return false
    return entries.some(
      (entry) =>
        matchesSection(entry, section, lens) &&
        (isTrashSection(section) || matchesLens(entry, lens)) &&
        matchesProject(entry, projectScope, activeProjectId) &&
        ((entry.kind === "workspace-file" && !canSearchWorkspaceContent) ||
          ((entry.kind === "upload" || entry.kind === "session-upload") && !entry.excerpt))
    )
  }, [entries, search, section, lens, projectScope, activeProjectId, canSearchWorkspaceContent])

  const searchSnippets = useMemo(() => {
    const query = search.trim()
    if (!query || !visible) return NO_SNIPPETS
    const merged = new Map<string, string>(source.searchSnippets)
    for (const entry of visible) {
      if (merged.has(entry.key)) continue
      const fallback = entry.excerpt ? extractMatchSnippet(entry.excerpt, query) : undefined
      if (fallback) merged.set(entry.key, fallback)
    }
    return merged
  }, [search, visible, source.searchSnippets])

  const folderItemCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const entry of entries ?? []) {
      if (!entry.folderId || entry.trashedAt !== undefined || entry.hidden) continue
      counts.set(entry.folderId, (counts.get(entry.folderId) ?? 0) + 1)
    }
    return counts
  }, [entries])

  const listsImages =
    section.kind === "all" ||
    section.kind === "recent" ||
    (section.kind === "group" && section.group === "images")
  const trashedFolders = useMemo(
    () =>
      (source.trashedFolders ?? NO_TRASHED_FOLDERS).filter((folder) =>
        folderMatchesSearch(folder, search)
      ),
    [source.trashedFolders, search]
  )
  const hasMore = (visible !== undefined && visible.length > shown) || hasMoreServer

  return {
    entries,
    sidebar,
    folders,
    collections,
    actions,
    view,
    selection,
    section,
    lens,
    trash: isTrashSection(section),
    page,
    hasMore,
    showMore,
    ensureRendered,
    // Offered once the loaded items are all on screen, so the two never stack.
    showImagesMore: imagesTruncated && listsImages && !hasMore,
    loadMoreImages,
    empty:
      visible !== undefined &&
      visible.length === 0 &&
      view.childFolders.length === 0 &&
      (!isTrashSection(section) || trashedFolders.length === 0),
    // Templates open Suggested, where a new document is most likely to start.
    showTemplates:
      ops.capabilities.createDocuments === true &&
      lens === "suggested" &&
      section.kind === "all" &&
      !view.filtered,
    folderItemCounts,
    previewed: entries?.find((entry) => entry.key === selectedKey),
    ops,
    searchBounded,
    searchSnippets,
    folderMeta: source.folderMeta ?? NO_FOLDER_META,
    trashedFolders,
    canEmptyTrash:
      (view.trashCount > 0 || (source.trashedFolders ?? NO_TRASHED_FOLDERS).length > 0) &&
      heldBackOf(ops.capabilities.deleteForever) === null,
    ...(source.restrictedFolder ? { restrictedFolder: source.restrictedFolder } : {}),
    ...(source.refresh ? { refresh: source.refresh } : {}),
    ...(source.error ? { error: source.error } : {}),
    ...(source.searchError ? { searchError: source.searchError } : {}),
    ...(source.retrySearch ? { retrySearch: source.retrySearch } : {}),
    ...(source.searchTruncated ? { searchTruncated: source.searchTruncated } : {}),
  }
}
