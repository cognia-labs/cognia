"use client"

/**
 * `/files` — every artifact, canvas document, image and file across
 * conversations, as a space you manage (ADR-0223, superseding the layout of
 * ADR-0200).
 *
 *   ┌ sidebar ──────┬ header: place · lenses · search/filter/view · New ┐
 *   │ All, types    │ bulk bar (while selecting)                        │
 *   │ Recents       │ subfolders, then items (grid or sortable list)    │
 *   │ Folder tree   │                                     │ preview     │
 *   │ Trash         │                                     │             │
 *
 * The sidebar picks a place, the tabs a lens; the two combine (the Trash
 * ignores lenses). Items drag onto folders and the Trash; files dragged in
 * from the system upload. The URL carries the place (`?section=`), the lens
 * (`?tab=`) and the previewed item (`?item=`, what ⌘K links to); ADR-0200's
 * `?tab=` values still resolve and are rewritten.
 *
 * A phone-width page draws the same model (`useFilesPage`) as a two-line list
 * instead (`mobile/files-mobile-library.tsx`, ADR-0223 §9).
 *
 * Which library it manages is the backend mounted here: this device's own,
 * or — on a device paired to a desktop — the host's, read and changed over
 * `files_library_*` (`useRemoteFilesBackend`). A team files place (ADR-0262
 * S5) mounts the collaboration server's folder over it (`FilesLocation`),
 * while the sidebar keeps drawing the page's own library. The layouts do not
 * branch on which backend they draw.
 */

import { useCallback, useMemo, useState } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { FolderIcon, FolderOpenIcon, RotateCcwIcon, SettingsIcon, Trash2Icon } from "lucide-react"

import { FeaturePageHeader } from "@/components/feature-shell/feature-page-header"
import { FeaturePageShell } from "@/components/feature-shell/feature-page-shell"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import {
  FilesHomeBackendProvider,
  useLocalFilesBackend,
  type FilesBackend,
} from "@/hooks/files-library/files-backend"
import { useFilesKeyboard } from "@/hooks/files-library/use-files-keyboard"
import { useFilesDeepLink } from "@/hooks/files-library/use-files-deep-link"
import { useFilesPage } from "@/hooks/files-library/use-files-page"
import { useRemoteFilesBackend } from "@/hooks/files-library/use-remote-files-backend"
import { usePort } from "@/hooks/modules/use-port"
import { useCompactLayout } from "@/hooks/ui/use-compact-layout"
import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import { normalizeLibraryTags } from "@/lib/db/files-library-types"
import { isFilesLens } from "@/lib/files-library/deep-link"
import {
  capabilitiesFor,
  heldBackOf,
  type FilesHeldBack,
  type FilesTrashedFolder,
} from "@/lib/files-library/ops"
import type { FilesEntry } from "@/lib/files-library/types"
import { settingsHref } from "@/lib/settings/deep-link"
import {
  FILES_SIDEBAR_MAX_PX,
  FILES_SIDEBAR_MIN_PX,
  useFilesLibraryStore,
} from "@/stores/files-library"

import { FilesBreadcrumb, useFilesPlaceTitle } from "./files-breadcrumb"
import { FilesBulkBar } from "./files-bulk-bar"
import { FilesCard } from "./files-card"
import { FilesDialogs } from "./files-dialogs"
import { FilesTransferTray } from "./files-transfer-tray"
import { useFilesZipConfirm } from "./files-zip-confirm"
import { FilesDndProvider } from "./files-dnd"
import { FilesDropZone } from "./files-drop-zone"
import { FilesEmpty } from "./files-empty"
import { FilesFolderTile } from "./files-folder-item"
import { useFilesHeldBackHint } from "./files-held-back"
import { useFilesLensOptions } from "./files-lens-tabs"
import { FilesListTable } from "./files-list-table"
import { FilesLocation } from "./files-location"
import { FilesNewMenu } from "./files-new-menu"
import { FilesPreviewPane } from "./files-preview-pane"
import { FilesRemoteNotice } from "./files-remote-notice"
import { FilesSidebar } from "./files-sidebar"
import { FilesTemplateStrip } from "./files-template-strip"
import { FilesToolbar } from "./files-toolbar"
import { FilesFolderDeleteDialog } from "./files-trash-dialogs"
import { FilesMobileLibrary } from "./mobile/files-mobile-library"

export { FILES_PAGE_SIZE } from "@/hooks/files-library/use-files-page"

const NO_ENTRIES: readonly FilesEntry[] = []

/**
 * The library this device manages: the paired host's when the runtime
 * targets a companion host (the surface contract already kept the route
 * closed unless that host serves `files_library_*`), else its own.
 */
export function FilesLibrary() {
  const companion = useRuntimeSnapshot().target?.kind === "companion"
  return companion ? <RemoteFilesLibrary /> : <LocalFilesLibrary />
}

function LocalFilesLibrary() {
  return <FilesLibraryOver home={useLocalFilesBackend()} />
}

function RemoteFilesLibrary() {
  return <FilesLibraryOver home={useRemoteFilesBackend()} />
}

/** The page over its home library, with the place in view's backend mounted inside. */
function FilesLibraryOver({ home }: { home: FilesBackend }) {
  // The URL follows the place from here, above the body: entering or leaving a
  // team place remounts the body, which would read the old URL back as a
  // fresh deep link and undo the move (ADR-0262).
  useFilesDeepLink()
  return (
    <FilesHomeBackendProvider backend={home}>
      <FilesLocation>
        <FilesLayout />
      </FilesLocation>
    </FilesHomeBackendProvider>
  )
}

/**
 * A phone-width page (the phone shell, or a narrow window) gets the compact
 * layout; the model under both is `useFilesPage`.
 */
function FilesLayout() {
  const compact = useCompactLayout()
  return compact ? <FilesMobileLibrary /> : <FilesLibraryBody />
}

function FilesLibraryBody() {
  const t = useTranslations("files")
  const router = useRouter()
  const teamFiles = usePort("team-files")
  const files = useFilesPage()
  // Mounted with the page, not the bar: a selection cleared while a zip is
  // being read must not answer its question with a no.
  const zipConfirm = useFilesZipConfirm()
  const [folderToDelete, setFolderToDelete] = useState<FilesTrashedFolder | null>(null)
  const {
    entries,
    folders,
    collections,
    actions,
    view,
    selection,
    section,
    lens,
    trash,
    page,
    searchSnippets,
  } = files

  const viewMode = useFilesLibraryStore((s) => s.viewMode)
  const sort = useFilesLibraryStore((s) => s.sort)
  const setSort = useFilesLibraryStore((s) => s.setSort)
  const selectedKey = useFilesLibraryStore((s) => s.selectedKey)
  const select = useFilesLibraryStore((s) => s.select)
  const resetFilters = useFilesLibraryStore((s) => s.resetFilters)
  const sidebarWidthPx = useFilesLibraryStore((s) => s.sidebarWidthPx)
  const setSidebarWidth = useFilesLibraryStore((s) => s.setSidebarWidth)
  const setEmptyTrashOpen = useFilesLibraryStore((s) => s.setEmptyTrashOpen)
  const search = useFilesLibraryStore((s) => s.search)
  const setSearch = useFilesLibraryStore((s) => s.setSearch)
  const setLens = useFilesLibraryStore((s) => s.setLens)
  const placeTitle = useFilesPlaceTitle(folders, collections)
  const lensOptions = useFilesLensOptions()
  const heldBackHint = useFilesHeldBackHint()
  const onHeldBack = useCallback(
    (heldBack: FilesHeldBack) => void toast.info(heldBackHint(heldBack)),
    [heldBackHint]
  )
  const availableTags = useMemo(
    () => normalizeLibraryTags((entries ?? []).flatMap((entry) => entry.tags ?? [])),
    [entries]
  )

  const onKeyDown = useFilesKeyboard({
    entries,
    selection,
    trash,
    actions,
    ops: files.ops,
    onHeldBack,
    ensureRendered: files.ensureRendered,
  })

  const visible = view.visible
  const previewed = files.previewed
  const folderItemCounts = files.folderItemCounts
  const childFolders = view.childFolders
  const empty = files.empty
  const showTemplates = files.showTemplates

  const header = (
    <FeaturePageHeader
      icon={
        trash ? (
          <Trash2Icon className="size-5" aria-hidden />
        ) : (
          <FolderOpenIcon className="size-5" aria-hidden />
        )
      }
      title={placeTitle}
      description={section.kind === "team" ? t("team.description") : t("description")}
      breadcrumb={<FilesBreadcrumb folders={folders} actions={actions} />}
      summary={visible ? t("itemCount", { count: visible.length }) : undefined}
      // The Trash has no lenses, so it draws no tab row.
      tabs={
        trash
          ? undefined
          : {
              items: lensOptions.map((option) => ({
                value: option.id,
                label: option.label,
                testId: `files-lens-${option.id}`,
                ...(option.heldBack ? { disabled: true, badge: option.heldBack } : {}),
              })),
              value: lens,
              onValueChange: (value) => {
                if (isFilesLens(value)) setLens(value)
              },
              ariaLabel: t("lenses.aria"),
            }
      }
      search={{
        value: search,
        onChange: setSearch,
        placeholder: t("search.placeholder"),
        ariaLabel: t("search.aria"),
        testId: "files-search",
      }}
      controls={<FilesToolbar availableTags={availableTags} />}
      secondaryActions={
        trash
          ? [
              {
                id: "empty-trash",
                label: t("trash.empty"),
                icon: Trash2Icon,
                destructive: true,
                disabled:
                  (view.trashCount === 0 && files.trashedFolders.length === 0) ||
                  heldBackOf(files.ops.capabilities.deleteForever) !== null,
                onSelect: () => setEmptyTrashOpen(true),
                testId: "files-empty-trash",
              },
            ]
          : section.kind === "team" && section.sharedWithMe !== true && section.workspaceId
            ? [
                {
                  id: "team-settings",
                  label: t("team.manageSettings"),
                  icon: SettingsIcon,
                  onSelect: () =>
                    router.push(
                      settingsHref("team-files", { params: { workspace: section.workspaceId } })
                    ),
                  testId: "files-team-settings",
                },
              ]
            : undefined
      }
      // "New" is a menu with a hidden upload input and a template submenu,
      // which the typed `primaryAction.menu` cannot carry, so it stays a
      // custom control.
      actions={trash ? undefined : <FilesNewMenu actions={actions} folders={folders} />}
      testId="files-header"
    />
  )

  const onSelect = selection.handleClick
  const selecting = selection.selected.size > 0

  return (
    <FilesDndProvider
      entries={entries ?? NO_ENTRIES}
      folders={folders}
      selected={selection.selected}
      actions={actions}
    >
      <FeaturePageShell
        storageId="files"
        header={header}
        headerPlacement="center"
        centerClassName="min-h-0"
        leftPane={{
          label: t("sidebar.aria"),
          content: (
            <FilesSidebar
              folders={files.sidebar.folders}
              collections={files.sidebar.collections}
              recents={files.sidebar.recents}
              trashCount={files.sidebar.trashCount}
              actions={files.sidebar.actions}
              away={files.sidebar.away}
            />
          ),
          defaultSize: `${sidebarWidthPx}px`,
          minSize: `${FILES_SIDEBAR_MIN_PX}px`,
          maxSize: `${FILES_SIDEBAR_MAX_PX}px`,
          onSizeChange: setSidebarWidth,
        }}
        rightPane={
          previewed
            ? {
                label: t("preview.label"),
                content: (
                  <FilesPreviewPane
                    key={previewed.key}
                    entry={previewed}
                    actions={actions}
                    onClose={() => select(null)}
                  />
                ),
                defaultSize: 32,
                minSize: 24,
                maxSize: 50,
                open: true,
                onOpenChange: (open) => {
                  if (!open) select(null)
                },
              }
            : undefined
        }
      >
        <FilesBulkBar
          selected={selection.entries}
          folders={folders}
          trash={trash}
          actions={actions}
          confirmPartialExport={zipConfirm.confirmPartial}
          onClear={selection.clear}
        />
        <FilesDropZone
          actions={actions}
          folders={folders}
          disabled={trash || heldBackOf(files.ops.capabilities.write) !== null}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div
            className="flex h-full min-h-0 flex-col overflow-y-auto"
            onKeyDown={onKeyDown}
            data-testid="files-body"
          >
            <FilesRemoteNotice
              error={files.restrictedFolder ? undefined : files.error}
              refresh={files.refresh}
              searchError={files.searchError}
              retrySearch={files.retrySearch}
              searchTruncated={files.searchTruncated}
              searchBounded={files.searchBounded}
              team={section.kind === "team"}
              className="mx-4 mt-4 w-auto"
            />
            {files.restrictedFolder && teamFiles?.RestrictedFolderBanner ? (
              <teamFiles.RestrictedFolderBanner
                workspaceId={files.restrictedFolder.workspaceId}
                folderId={files.restrictedFolder.folderId}
                path={files.restrictedFolder.path}
              />
            ) : null}
            {showTemplates ? (
              <div className="px-4 pt-4">
                <FilesTemplateStrip actions={actions} />
              </div>
            ) : null}
            {trash && files.trashedFolders.length > 0 ? (
              <section className="px-4 pt-4" data-testid="files-trashed-folders">
                <h2 className="mb-2 text-xs font-medium text-muted-foreground">
                  {t("trash.trashedFolders")}
                </h2>
                <ul className="grid grid-cols-[repeat(auto-fill,minmax(16rem,1fr))] gap-2">
                  {files.trashedFolders.map((folder) => {
                    const allowed = capabilitiesFor(files.ops, { trashedFolder: folder })
                    const deleteHeldBack = heldBackOf(allowed.deleteForever)
                    const writeHeldBack = heldBackOf(allowed.write)
                    return (
                      <li
                        key={folder.id}
                        className="flex items-center justify-between gap-2 rounded-lg border bg-card px-3 py-2 text-sm"
                        data-testid={`files-trashed-folder-${folder.id}`}
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <FolderIcon
                            className="size-4 shrink-0 text-muted-foreground"
                            aria-hidden
                          />
                          <div className="min-w-0">
                            <p className="truncate font-medium">{folder.name}</p>
                            <p className="truncate text-xs text-muted-foreground">{folder.path}</p>
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 px-2 text-xs"
                            disabled={writeHeldBack !== null}
                            title={writeHeldBack ? heldBackHint(writeHeldBack) : undefined}
                            onClick={() => void actions.restoreFolder(folder)}
                            data-testid={`files-restore-folder-${folder.id}`}
                          >
                            <RotateCcwIcon className="mr-1 size-3" aria-hidden />
                            {t("trash.restoreFolder")}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-7 px-2 text-xs text-destructive hover:text-destructive"
                            disabled={deleteHeldBack !== null}
                            title={deleteHeldBack ? heldBackHint(deleteHeldBack) : undefined}
                            onClick={() => setFolderToDelete(folder)}
                            aria-label={t("trash.deleteFolderForever")}
                            data-testid={`files-purge-folder-${folder.id}`}
                          >
                            <Trash2Icon className="size-3.5" aria-hidden />
                          </Button>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              </section>
            ) : null}
            {visible === undefined ? (
              files.error ? null : (
                <div
                  className="grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-4 p-4"
                  aria-busy="true"
                  aria-label={t("loading")}
                >
                  {Array.from({ length: 12 }, (_, index) => (
                    <Skeleton key={index} className="aspect-square rounded-xl" />
                  ))}
                </div>
              )
            ) : empty ? (
              <FilesEmpty
                section={section}
                lens={lens}
                filtered={view.filtered}
                onClear={resetFilters}
                searchError={files.searchError}
                onRetrySearch={files.retrySearch}
              />
            ) : viewMode === "grid" ? (
              <div className="flex flex-col gap-4 p-4">
                {childFolders.length > 0 ? (
                  <ul
                    aria-label={t("folders.subfolders")}
                    className="grid grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] gap-2"
                    data-testid="files-folder-tiles"
                  >
                    {childFolders.map((folder) => (
                      <li key={folder.id}>
                        <FilesFolderTile
                          folder={folder}
                          itemCount={folderItemCounts.get(folder.id) ?? 0}
                          actions={actions}
                          now={view.now}
                          pending={files.pendingFolderIds.has(folder.id)}
                          restricted={files.folderMeta.get(folder.id)?.restricted}
                        />
                      </li>
                    ))}
                  </ul>
                ) : null}
                <div
                  className="grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-4"
                  data-testid="files-grid"
                >
                  {page.map((entry: FilesEntry) => (
                    <FilesCard
                      key={entry.key}
                      entry={entry}
                      actions={actions}
                      previewed={entry.key === selectedKey}
                      selected={selection.selected.has(entry.key)}
                      selecting={selecting}
                      onSelect={onSelect}
                      snippet={searchSnippets.get(entry.key)}
                    />
                  ))}
                </div>
              </div>
            ) : (
              <FilesListTable
                entries={page}
                folders={childFolders}
                folderItemCounts={folderItemCounts}
                pendingFolderIds={files.pendingFolderIds}
                totalInView={visible.length}
                selectedCount={selection.selected.size}
                isSelected={selection.isSelected}
                onSelect={onSelect}
                onSelectAll={selection.selectAll}
                onClearSelection={selection.clear}
                previewedKey={selectedKey}
                sort={sort}
                onSort={setSort}
                trash={trash}
                actions={actions}
                now={view.now}
                searchSnippets={searchSnippets}
              />
            )}
            {visible && (files.hasMore || files.showImagesMore) ? (
              <div className="flex justify-center gap-2 py-6">
                {files.hasMore ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={files.showMore}
                    data-testid="files-show-more"
                  >
                    {t("loadMore")}
                  </Button>
                ) : null}
                {files.showImagesMore ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={files.loadMoreImages}
                    data-testid="files-load-images"
                  >
                    {t("loadOlderImages")}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
          <FilesTransferTray />
        </FilesDropZone>
      </FeaturePageShell>
      <FilesDialogs
        entries={entries ?? NO_ENTRIES}
        folders={folders}
        actions={actions}
        onDeleted={selection.clear}
      />
      <FilesFolderDeleteDialog
        folder={folderToDelete}
        actions={actions}
        onClose={() => setFolderToDelete(null)}
      />
      {zipConfirm.dialog}
    </FilesDndProvider>
  )
}
