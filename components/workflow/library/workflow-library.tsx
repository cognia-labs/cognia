"use client"

import { readFileText } from "@/lib/utils/common-helpers"
import { useEffect, useMemo, useRef, useState } from "react"
import dynamic from "next/dynamic"
import Link from "next/link"
import { useLiveQuery } from "dexie-react-hooks"
import { toast } from "sonner"
import { useTranslations } from "next-intl"
import { FolderPlusIcon, PlusIcon, ShieldCheckIcon, UploadIcon, WorkflowIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  pointerWithin,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core"
import { Skeleton } from "@/components/ui/skeleton"
import { FeaturePageHeader } from "@/components/feature-shell/feature-page-header"
import { BootReplayPausedNotice } from "@/components/feature-shell/boot-replay-paused-notice"
import { getDb } from "@/lib/db/schema"
import { listChildFolders, getFolderPath } from "@/lib/db/workflow-folders"
import {
  getLastRunStatuses,
  getRecentlyFailedWorkflowIds,
  getRunCounts,
  listWorkflowsInFolder,
  newWorkflowId,
} from "@/lib/db/workflows"
import {
  parseWorkflowsImport,
  prepareImportedWorkflowsForCreation,
} from "@/lib/workflow/editor/workflow-json"
import {
  createAuthoredWorkflows,
  organizeAuthoredWorkflows,
} from "@/lib/workflow/remote/host-writes"
import { ROOT_FOLDER_ID } from "@/types/workflow/folder"
import {
  countActiveFacetFilters,
  filterWorkflows,
  isFilterActive,
  resolveDragMoveIds,
  sortWorkflows,
} from "@/lib/workflow/library-filter"
import { useUIStore } from "@/stores/ui/ui-store"
import { useWorkflowLibraryStore } from "@/stores/workflow"
import { WorkflowCreateDialog } from "./workflow-create-dialog"
import { WorkflowCreateFolderDialog } from "./workflow-create-folder-dialog"
import { WorkflowMoveToFolderDialog } from "./workflow-move-to-folder-dialog"
import { WorkflowDeleteDialog } from "./workflow-delete-dialog"
import { WorkflowBulkTagDialog } from "./workflow-bulk-tag-dialog"
import { WorkflowBulkActionBar } from "./workflow-bulk-action-bar"
import {
  WorkflowImportInput,
  WorkflowLibraryControls,
  useWorkflowLibrarySearch,
} from "./workflow-library-toolbar"
import { WorkflowFolderBreadcrumb } from "./workflow-folder-breadcrumb"
import { WorkflowPinnedSection } from "./workflow-pinned-section"
import { WorkflowLibraryGrid } from "./workflow-library-grid"
import { WorkflowLibraryList } from "./workflow-library-list"
import { WorkflowLibraryEmpty } from "./workflow-library-empty"
import { LibraryStatBar } from "./library-stat-bar"

// Loaded with the first Dify file: it brings the importer and the model picker.
const DifyImportDialog = dynamic(
  () => import("./dify-import-dialog").then((module) => module.DifyImportDialog),
  { ssr: false }
)

/** Dify exports its apps as YAML; Cognia's own workflow files are JSON. */
const isDifyFile = (file: File): boolean => /\.ya?ml$/i.test(file.name)

const RECENTLY_FAILED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
// Stable empty fallbacks so the `visible` memo isn't busted by a fresh
// Set/Map identity on every render while a live query is still pending.
const EMPTY_FAILED_IDS: ReadonlySet<string> = new Set<string>()
const EMPTY_RUN_COUNTS: ReadonlyMap<string, number> = new Map<string, number>()
const EMPTY_STATUSES: ReadonlyMap<
  string,
  import("@cognia/plugin-contract/types/workflow/visual").RunStatus
> = new Map()

export function WorkflowLibrary() {
  const t = useTranslations("workflows.library")
  const pendingApprovalCount = useLiveQuery(
    async () => {
      const db = getDb()
      const [approvals, riskGates] = await Promise.all([
        db.workflowWaitpoints.where("[kind+status]").equals(["approval", "pending"]).count(),
        db.workflowWaitpoints.where("[kind+status]").equals(["risk_gate", "pending"]).count(),
      ])
      return approvals + riskGates
    },
    [],
    0
  )
  const currentFolderId = useWorkflowLibraryStore((s) => s.currentFolderId)
  const viewMode = useWorkflowLibraryStore((s) => s.viewMode)
  const sort = useWorkflowLibraryStore((s) => s.sort)
  const filters = useWorkflowLibraryStore((s) => s.filters)
  const query = useWorkflowLibraryStore((s) => s.query)
  const goToRoot = useWorkflowLibraryStore((s) => s.goToRoot)
  const clearSearchAndFilters = useWorkflowLibraryStore((s) => s.clearSearchAndFilters)
  const openCreateFolder = useWorkflowLibraryStore((s) => s.openCreateFolder)
  const search = useWorkflowLibrarySearch()
  const importInputRef = useRef<HTMLInputElement>(null)

  const childFolders = useLiveQuery(() => listChildFolders(currentFolderId), [currentFolderId])
  const folderPath = useLiveQuery(() => getFolderPath(currentFolderId), [currentFolderId])
  const folderWorkflows = useLiveQuery(
    () => listWorkflowsInFolder(currentFolderId),
    [currentFolderId]
  )

  const recentlyFailedIds = useLiveQuery(
    () =>
      filters.recentlyFailed
        ? getRecentlyFailedWorkflowIds(Date.now() - RECENTLY_FAILED_WINDOW_MS)
        : Promise.resolve(EMPTY_FAILED_IDS as Set<string>),
    [filters.recentlyFailed]
  )

  // Run counts + last-run status power both the runCount sort and the per-card
  // badges, so compute them whenever the folder's workflows change.
  const runCounts = useLiveQuery(
    () =>
      folderWorkflows
        ? getRunCounts(folderWorkflows.map((w) => w.id))
        : Promise.resolve(EMPTY_RUN_COUNTS as Map<string, number>),
    [folderWorkflows]
  )
  const lastStatuses = useLiveQuery(
    () =>
      folderWorkflows
        ? getLastRunStatuses(folderWorkflows.map((w) => w.id))
        : Promise.resolve(
            EMPTY_STATUSES as Map<
              string,
              import("@cognia/plugin-contract/types/workflow/visual").RunStatus
            >
          ),
    [folderWorkflows]
  )

  const visible = useMemo(() => {
    if (!folderWorkflows) return undefined
    const failed = recentlyFailedIds ?? EMPTY_FAILED_IDS
    const counts = runCounts ?? EMPTY_RUN_COUNTS
    const filtered = filterWorkflows(folderWorkflows, {
      query,
      filters,
      recentlyFailedIds: failed as Set<string>,
    })
    return sortWorkflows(filtered, sort, counts as Map<string, number>)
  }, [folderWorkflows, query, filters, recentlyFailedIds, sort, runCounts])

  // Folder removed elsewhere (live query) — never strand the user inside it.
  // `goToRoot` is a store action, not a local setState, so this is safe in an
  // effect.
  useEffect(() => {
    if (currentFolderId !== ROOT_FOLDER_ID && folderPath !== undefined && folderPath.length === 0) {
      goToRoot()
      toast.message(t("folders.removedToast"))
    }
  }, [currentFolderId, folderPath, goToRoot, t])

  // Create-workflow dialog. The File → New Workflow menu sets a ui-store flag;
  // deriving `open` from it (rather than mirroring into state via an effect)
  // keeps the open logic declarative.
  const [localCreateOpen, setLocalCreateOpen] = useState(false)
  const pendingCreate = useUIStore((s) => s.pendingCreateRequest)
  const clearPendingCreate = useUIStore((s) => s.clearPendingCreate)
  const pendingWorkflowCreate = pendingCreate?.kind === "workflow"
  const createOpen = localCreateOpen || pendingWorkflowCreate
  const handleCreateOpenChange = (open: boolean) => {
    setLocalCreateOpen(open)
    if (!open && pendingWorkflowCreate) clearPendingCreate()
  }

  // Drag-and-drop: move workflows into folders / breadcrumb destinations.
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor)
  )
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const draggingWorkflow = useMemo(
    () => (draggingId ? (visible?.find((w) => w.id === draggingId) ?? null) : null),
    [visible, draggingId]
  )

  // Import one or more workflow JSON files (single workflow or a `{ workflows }`
  // bundle) into the current folder. In-bundle parent→child workflow references
  // are remapped to the freshly allocated ids so imported workflows never point
  // at stale or source-account workflow ids (ADV-09).
  // Dify files are queued for a dialog each, which reports before it writes.
  const [difyFiles, setDifyFiles] = useState<{ id: string; file: File; folderId: string }[]>([])
  const handleImportFiles = async (picked: FileList) => {
    const dify = Array.from(picked).filter(isDifyFile)
    const files = Array.from(picked).filter((file) => !isDifyFile(file))
    if (dify.length > 0) {
      const queued = dify.map((file) => ({
        id: newWorkflowId(),
        file,
        folderId: currentFolderId,
      }))
      setDifyFiles((waiting) => [...waiting, ...queued])
      if (files.length === 0) return
    }
    const created = new Set<string>()
    const failed: string[] = []
    const allParsed: ReturnType<typeof parseWorkflowsImport> = []
    for (const file of files) {
      try {
        const text = await readFileText(file)
        allParsed.push(...parseWorkflowsImport(text))
      } catch {
        failed.push(file.name)
      }
    }
    const plan = prepareImportedWorkflowsForCreation(allParsed, newWorkflowId)
    for (const group of plan.groups) {
      const workflows = group.map(({ id, draft }) => ({
        id,
        draft: {
          ...draft,
          name: draft.name ?? "Imported workflow",
          folderId: currentFolderId,
          // A publication belongs to the exported workflow id/tool name.
          // Import the callable interface, then require an explicit publish
          // for the fresh row to avoid two definitions claiming one tool.
        },
      }))
      try {
        await createAuthoredWorkflows(workflows)
        for (const { id } of workflows) created.add(id)
      } catch {
        failed.push(...workflows.map((workflow) => workflow.draft.name))
      }
    }
    if (created.size > 0) toast.success(t("import.success", { count: created.size }))
    if (plan.externalReferences.length > 0 && created.size > 0) {
      const existing = await getDb().workflows.bulkGet(plan.externalReferences)
      const missingCount = existing.filter((row) => !row).length
      if (missingCount > 0) {
        toast.warning(t("import.unresolvedReferences", { count: missingCount }))
      }
    }
    const unpinned = plan.unresolvedVersions.filter(({ workflowId }) => created.has(workflowId))
    if (unpinned.length > 0) {
      toast.warning(
        t("import.unresolvedVersions", {
          count: unpinned.length,
          steps: unpinned.map(({ step }) => step).join(", "),
        })
      )
    }
    if (failed.length > 0) {
      toast.error(t("import.failed", { count: failed.length }), { description: failed.join(", ") })
    }
    if (created.size === 0 && failed.length === 0) toast.message(t("import.empty"))
  }

  const handleDragStart = (event: DragStartEvent) => {
    const wfId = event.active.data.current?.workflowId
    if (typeof wfId === "string") setDraggingId(wfId)
  }

  const handleDragEnd = async (event: DragEndEvent) => {
    setDraggingId(null)
    const overFolderId = event.over?.data.current?.folderId
    const wfId = event.active.data.current?.workflowId
    if (typeof overFolderId !== "string" || typeof wfId !== "string") return
    const ids = resolveDragMoveIds(wfId, useWorkflowLibraryStore.getState().selection)
    try {
      await organizeAuthoredWorkflows(ids, { folderId: overFolderId })
      toast.success(t("move.moved", { count: ids.length }))
      useWorkflowLibraryStore.getState().clearSelection()
    } catch {
      toast.error(t("move.moveFailed"))
    }
  }

  const isLoading =
    childFolders === undefined || folderWorkflows === undefined || visible === undefined
  const isEmpty = !isLoading && visible.length === 0 && childFolders.length === 0
  const emptyVariant = isFilterActive(query, filters)
    ? "filtered"
    : currentFolderId === ROOT_FOLDER_ID
      ? "root"
      : "folder"

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={pointerWithin}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
    >
      <div className="flex h-full flex-col">
        <FeaturePageHeader
          icon={<WorkflowIcon />}
          title={t("title")}
          description={t("subtitle")}
          context={
            currentFolderId !== ROOT_FOLDER_ID ? (
              <WorkflowFolderBreadcrumb path={folderPath ?? []} />
            ) : undefined
          }
          primaryAction={{
            id: "new-workflow",
            label: t("new"),
            icon: PlusIcon,
            onSelect: () => setLocalCreateOpen(true),
            testId: "workflow-new",
          }}
          secondaryActions={[
            {
              id: "import",
              label: t("import.button"),
              icon: UploadIcon,
              onSelect: () => importInputRef.current?.click(),
              testId: "workflow-import",
            },
            {
              id: "new-folder",
              label: t("newFolder"),
              icon: FolderPlusIcon,
              onSelect: () => openCreateFolder(currentFolderId),
              testId: "workflow-new-folder",
            },
          ]}
          search={{
            value: search.value,
            onChange: search.onChange,
            placeholder: t("searchPlaceholder"),
            testId: "workflow-library-search",
          }}
          controls={
            <div className="flex items-center gap-2">
              <Button
                asChild
                variant="outline"
                size="sm"
                className="h-8"
                data-testid="workflow-approvals-link"
              >
                <Link href="/workflows/approvals">
                  <ShieldCheckIcon className="mr-1.5 size-3.5" aria-hidden="true" />
                  {pendingApprovalCount > 0
                    ? t("approvalsWithCount", { count: pendingApprovalCount })
                    : t("approvals")}
                </Link>
              </Button>
              <WorkflowLibraryControls />
            </div>
          }
        />
        <WorkflowImportInput inputRef={importInputRef} onImportFiles={handleImportFiles} />
        <BootReplayPausedNotice entries={["workflow-resume"]} className="mx-4 mt-2 w-auto" />
        <LibraryStatBar />
        <WorkflowBulkActionBar />
        {currentFolderId === ROOT_FOLDER_ID ? (
          <div className="max-h-[40%] shrink-0 overflow-y-auto">
            <WorkflowPinnedSection />
          </div>
        ) : null}
        <div className="min-h-0 flex-1">
          {isLoading ? (
            <LibrarySkeleton />
          ) : isEmpty ? (
            <WorkflowLibraryEmpty
              variant={emptyVariant}
              onCreate={() => setLocalCreateOpen(true)}
              // Search text and facets together: clearing only the facets
              // left a stale query hiding every row.
              onClearFilters={clearSearchAndFilters}
              query={query}
              activeFilterCount={countActiveFacetFilters(filters)}
            />
          ) : viewMode === "grid" ? (
            <WorkflowLibraryGrid
              folders={childFolders}
              workflows={visible}
              runCounts={runCounts ?? EMPTY_RUN_COUNTS}
              lastStatuses={lastStatuses ?? EMPTY_STATUSES}
            />
          ) : (
            <WorkflowLibraryList
              folders={childFolders}
              workflows={visible}
              runCounts={runCounts ?? EMPTY_RUN_COUNTS}
              lastStatuses={lastStatuses ?? EMPTY_STATUSES}
            />
          )}
        </div>
      </div>

      <DragOverlay>
        {draggingWorkflow ? (
          <div className="flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm shadow-md">
            <WorkflowIcon className="size-4 text-primary" aria-hidden="true" />
            <span className="font-medium">{draggingWorkflow.name}</span>
          </div>
        ) : null}
      </DragOverlay>

      <WorkflowCreateDialog
        open={createOpen}
        onOpenChange={handleCreateOpenChange}
        parentFolderId={currentFolderId}
      />
      <WorkflowCreateFolderDialog />
      {difyFiles[0] ? (
        <DifyImportDialog
          key={difyFiles[0].id}
          file={difyFiles[0].file}
          remaining={difyFiles.length - 1}
          folderId={difyFiles[0].folderId}
          onClose={() => setDifyFiles((waiting) => waiting.slice(1))}
        />
      ) : null}
      <WorkflowMoveToFolderDialog />
      <WorkflowDeleteDialog />
      <WorkflowBulkTagDialog />
    </DndContext>
  )
}

/**
 * Read a File as UTF-8 text via FileReader — reliable across browsers, the
 * Tauri webview, and jsdom (whose Blob.text() doesn't settle under tests).
 */

function LibrarySkeleton() {
  return (
    <div className="grid grid-cols-1 gap-3 px-6 py-4 sm:grid-cols-2 lg:grid-cols-3">
      {Array.from({ length: 6 }).map((_, i) => (
        <Skeleton key={i} className="h-32 rounded-lg" />
      ))}
    </div>
  )
}
