// View state of the Files page (ADR-0223). Layout, column sort, workspace
// scope, the sidebar's width and open folders, and whether the template strip
// is collapsed persist per device; the place, lens, search, filters, preview
// selection and dialog targets are session state. The items themselves live
// in Dexie and the artifact store — this store holds only UI intent.

import { create } from "zustand"
import { persist } from "zustand/middleware"
import { DEFAULT_FILES_LENS, DEFAULT_FILES_SECTION } from "@/lib/files-library/deep-link"
import type { LibrarySmartCollection } from "@/lib/db/files-library-types"
import { FILES_FORMATS, type FilesFormat } from "@/lib/files-library/format"
import type { FilesFolderRef } from "@/lib/files-library/ops"
import { folderSection } from "@/lib/files-library/team-section"
import {
  FILES_LENSES,
  FILES_MODIFIED_WITHIN,
  FILES_SIZE_BANDS,
  FILES_SORT_KEYS,
  type FilesModifiedWithin,
  type FilesProjectScope,
  type FilesSizeBand,
  type FilesSort,
} from "@/lib/files-library/types"
import { type FilesLens, type FilesSection } from "@/types/files-library/places"
import { keepSavedState, oneOf, persistLocalStorage, restoreFields } from "@/stores/persist-storage"
import type { TeamShareAccessTarget } from "@/types/modules/ports/team-files"

export type FilesViewMode = "grid" | "list"

/** A folder dialog: create under `parentId`, or rename `folder`. */
export type FilesFolderDialog =
  { mode: "create"; parentId: string } | { mode: "rename"; folder: FilesFolderRef } | null

/** A Smart Collection dialog: save current query as new, or rename/update an existing one. */
export type FilesCollectionDialog =
  { mode: "create" } | { mode: "edit"; collectionId: string; name: string } | null

/** The popover filters, without the workspace scope (a persisted preference). */
export interface FilesViewFilters {
  formats: FilesFormat[]
  modified: FilesModifiedWithin
  size: FilesSizeBand
  tags?: string[]
}

export const DEFAULT_FILES_VIEW_FILTERS: FilesViewFilters = {
  formats: [],
  modified: "any",
  size: "any",
  tags: [],
}

/** Sidebar width bounds, in pixels. */
export const FILES_SIDEBAR_MIN_PX = 200
export const FILES_SIDEBAR_MAX_PX = 400
export const FILES_SIDEBAR_DEFAULT_PX = 248

function clampSidebar(px: number): number {
  if (!Number.isFinite(px)) return FILES_SIDEBAR_DEFAULT_PX
  return Math.min(FILES_SIDEBAR_MAX_PX, Math.max(FILES_SIDEBAR_MIN_PX, Math.round(px)))
}

interface FilesLibraryState {
  // Persisted preferences
  viewMode: FilesViewMode
  /** A clicked column header; null = the view's own default order. */
  sort: FilesSort | null
  projectScope: FilesProjectScope
  sidebarWidthPx: number
  /** Folders open in the sidebar tree. */
  expandedFolderIds: string[]
  /** The Suggested template strip is folded away. */
  templatesCollapsed: boolean

  // Session state
  section: FilesSection
  lens: FilesLens
  search: string
  /** Scope when searching inside a Team Files workspace. */
  teamSearchScope: "workspace" | "org"
  filters: FilesViewFilters
  /** Entry key shown in the preview pane. */
  selectedKey: string | null
  /** Entry keys the move-to-folder dialog acts on. */
  moveTarget: string[] | null
  /** Entry key the rename dialog acts on. */
  renameTarget: string | null
  /** Entry keys the delete-forever confirmation acts on. */
  deleteForeverTarget: string[] | null
  emptyTrashOpen: boolean
  folderDialog: FilesFolderDialog
  /** The folder the move-folder dialog acts on, as it was when that opened. */
  moveFolderTarget: FilesFolderRef | null
  /** The folder the delete-folder confirmation acts on, as it was when that opened. */
  deleteFolderTarget: FilesFolderRef | null
  /** Entry key the "Save as template" dialog saves. */
  saveTemplateTarget: string | null
  /** Entry keys the share dialog shares as one link. */
  shareTarget: string[] | null
  /** Entry key "Save to team files" uploads (ADR-0262). */
  saveToTeamTarget: string | null
  /** Team file or folder whose direct grants / restricted ACL dialog is open. */
  teamAccessTarget: TeamShareAccessTarget | null
  /** Entry keys the tag editor dialog acts on. */
  tagTarget: string[] | null
  /** Smart Collection create / edit dialog target. */
  collectionDialog: FilesCollectionDialog

  setViewMode: (mode: FilesViewMode) => void
  setSort: (sort: FilesSort | null) => void
  setProjectScope: (scope: FilesProjectScope) => void
  setSidebarWidth: (px: number) => void
  setFolderExpanded: (folderId: string, expanded: boolean) => void
  setTemplatesCollapsed: (collapsed: boolean) => void
  /** Changing place closes the preview. */
  setSection: (section: FilesSection) => void
  /** Go into a folder from the list, and out of the search that found it. */
  openFolder: (folderId: string) => void
  setLens: (lens: FilesLens) => void
  setSearch: (search: string) => void
  setTeamSearchScope: (scope: "workspace" | "org") => void
  setFilters: (patch: Partial<FilesViewFilters>) => void
  resetFilters: () => void
  select: (key: string | null) => void
  openMove: (keys: string[]) => void
  closeMove: () => void
  openRename: (key: string) => void
  closeRename: () => void
  openDeleteForever: (keys: string[]) => void
  closeDeleteForever: () => void
  setEmptyTrashOpen: (open: boolean) => void
  openFolderDialog: (dialog: Exclude<FilesFolderDialog, null>) => void
  closeFolderDialog: () => void
  openMoveFolder: (folder: FilesFolderRef) => void
  closeMoveFolder: () => void
  openDeleteFolder: (folder: FilesFolderRef) => void
  closeDeleteFolder: () => void
  openSaveTemplate: (key: string) => void
  closeSaveTemplate: () => void
  openShare: (keys: string[]) => void
  closeShare: () => void
  openSaveToTeam: (key: string) => void
  closeSaveToTeam: () => void
  openTeamAccess: (target: TeamShareAccessTarget) => void
  closeTeamAccess: () => void
  openTags: (keys: string[]) => void
  closeTags: () => void
  openCollectionDialog: (dialog: Exclude<FilesCollectionDialog, null>) => void
  closeCollectionDialog: () => void
  applyCollection: (collection: LibrarySmartCollection) => void
}

type Persisted = Pick<
  FilesLibraryState,
  | "viewMode"
  | "sort"
  | "projectScope"
  | "sidebarWidthPx"
  | "expandedFolderIds"
  | "templatesCollapsed"
>

const PERSISTED_DEFAULTS: Persisted = {
  viewMode: "grid",
  sort: null,
  projectScope: "current",
  sidebarWidthPx: FILES_SIDEBAR_DEFAULT_PX,
  expandedFolderIds: [],
  templatesCollapsed: false,
}

export const useFilesLibraryStore = create<FilesLibraryState>()(
  persist(
    (set, get) => ({
      ...PERSISTED_DEFAULTS,

      section: DEFAULT_FILES_SECTION,
      lens: DEFAULT_FILES_LENS,
      search: "",
      teamSearchScope: "workspace",
      filters: DEFAULT_FILES_VIEW_FILTERS,
      selectedKey: null,
      moveTarget: null,
      renameTarget: null,
      deleteForeverTarget: null,
      emptyTrashOpen: false,
      folderDialog: null,
      moveFolderTarget: null,
      deleteFolderTarget: null,
      saveTemplateTarget: null,
      shareTarget: null,
      saveToTeamTarget: null,
      teamAccessTarget: null,
      tagTarget: null,
      collectionDialog: null,

      setViewMode: (viewMode) => set({ viewMode }),
      setSort: (sort) => set({ sort }),
      setProjectScope: (projectScope) => set({ projectScope }),
      setSidebarWidth: (px) =>
        set((state) => {
          const clamped = clampSidebar(px)
          return state.sidebarWidthPx === clamped ? state : { sidebarWidthPx: clamped }
        }),
      setFolderExpanded: (folderId, expanded) =>
        set((state) => {
          const open = state.expandedFolderIds.includes(folderId)
          if (open === expanded) return state
          return {
            expandedFolderIds: expanded
              ? [...state.expandedFolderIds, folderId]
              : state.expandedFolderIds.filter((id) => id !== folderId),
          }
        }),
      setTemplatesCollapsed: (templatesCollapsed) => set({ templatesCollapsed }),
      setSection: (section) =>
        set((state) => ({
          section,
          selectedKey: null,
          // A team place holds Favorites back (ADR-0262): open it on All instead.
          ...(section.kind === "team" && state.lens === "favorites"
            ? { lens: DEFAULT_FILES_LENS }
            : {}),
        })),
      openFolder: (folderId) => {
        get().setFolderExpanded(folderId, true)
        get().setSection(folderSection(folderId))
        set({ search: "" })
      },
      setLens: (lens) =>
        set((state) =>
          (state.section.kind === "team" && lens === "favorites") || state.lens === lens
            ? state
            : { lens }
        ),
      setSearch: (search) => set({ search }),
      setTeamSearchScope: (teamSearchScope) => set({ teamSearchScope }),
      setFilters: (patch) => set((state) => ({ filters: { ...state.filters, ...patch } })),
      resetFilters: () => set({ filters: DEFAULT_FILES_VIEW_FILTERS, search: "" }),
      select: (selectedKey) => set({ selectedKey }),
      openMove: (keys) => set({ moveTarget: keys }),
      closeMove: () => set({ moveTarget: null }),
      openRename: (renameTarget) => set({ renameTarget }),
      closeRename: () => set({ renameTarget: null }),
      openDeleteForever: (keys) => set({ deleteForeverTarget: keys }),
      closeDeleteForever: () => set({ deleteForeverTarget: null }),
      setEmptyTrashOpen: (emptyTrashOpen) => set({ emptyTrashOpen }),
      openFolderDialog: (folderDialog) => set({ folderDialog }),
      closeFolderDialog: () => set({ folderDialog: null }),
      openMoveFolder: (moveFolderTarget) => set({ moveFolderTarget }),
      closeMoveFolder: () => set({ moveFolderTarget: null }),
      openDeleteFolder: (deleteFolderTarget) => set({ deleteFolderTarget }),
      closeDeleteFolder: () => set({ deleteFolderTarget: null }),
      openSaveTemplate: (saveTemplateTarget) => set({ saveTemplateTarget }),
      closeSaveTemplate: () => set({ saveTemplateTarget: null }),
      openShare: (keys) => set({ shareTarget: keys }),
      closeShare: () => set({ shareTarget: null }),
      openSaveToTeam: (saveToTeamTarget) => set({ saveToTeamTarget }),
      closeSaveToTeam: () => set({ saveToTeamTarget: null }),
      openTeamAccess: (teamAccessTarget) => set({ teamAccessTarget }),
      closeTeamAccess: () => set({ teamAccessTarget: null }),
      openTags: (keys) => set({ tagTarget: keys }),
      closeTags: () => set({ tagTarget: null }),
      openCollectionDialog: (collectionDialog) => set({ collectionDialog }),
      closeCollectionDialog: () => set({ collectionDialog: null }),
      applyCollection: (collection) => {
        const q = collection.query
        const lens =
          q.lens && (FILES_LENSES as readonly string[]).includes(q.lens)
            ? (q.lens as FilesLens)
            : DEFAULT_FILES_LENS
        const formats = (q.formats ?? []).filter((f): f is FilesFormat =>
          (FILES_FORMATS as readonly string[]).includes(f)
        )
        const modified =
          q.modified && (FILES_MODIFIED_WITHIN as readonly string[]).includes(q.modified)
            ? (q.modified as FilesModifiedWithin)
            : "any"
        const size =
          q.size && (FILES_SIZE_BANDS as readonly string[]).includes(q.size)
            ? (q.size as FilesSizeBand)
            : "any"
        set((state) => ({
          section: { kind: "collection", collectionId: collection.id },
          selectedKey: null,
          lens,
          search: q.search ?? "",
          filters: {
            formats,
            modified,
            size,
            tags: q.tags ? [...q.tags] : [],
          },
          ...(q.projectScope
            ? { projectScope: q.projectScope }
            : { projectScope: state.projectScope }),
        }))
      },
    }),
    {
      name: "files-library-prefs",
      version: 2,
      migrate: keepSavedState(),
      merge: restoreFields(PERSISTED_DEFAULTS, {
        viewMode: oneOf(["grid", "list"], PERSISTED_DEFAULTS.viewMode),
        sort: (saved) =>
          saved && FILES_SORT_KEYS.includes(saved.key) && ["asc", "desc"].includes(saved.dir)
            ? saved
            : null,
        projectScope: oneOf(["current", "all"], PERSISTED_DEFAULTS.projectScope),
        sidebarWidthPx: clampSidebar,
      }),
      storage: persistLocalStorage({ skipShallowEqual: true }),
      partialize: (s): Persisted => ({
        viewMode: s.viewMode,
        sort: s.sort,
        projectScope: s.projectScope,
        sidebarWidthPx: s.sidebarWidthPx,
        expandedFolderIds: s.expandedFolderIds,
        templatesCollapsed: s.templatesCollapsed,
      }),
    }
  )
)
