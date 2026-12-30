"use client"

/**
 * `/scheduler` (ADR-0179).
 *
 * The route owns the data and the dialogs; the panes render what they are
 * handed. Selection is the address (`?item=`, `?run=`), so every link that
 * means "open this task" lands on it; filters are the scheduler store, so
 * the phone and the desktop show the same rows. `useSearchParams` needs a
 * Suspense boundary under the static export, which is the only reason the
 * default export is a wrapper.
 *
 * A compact viewport is sent to `/me/scheduler`, which renders the same
 * components in a phone shell; the two routes are a mutually exclusive pair.
 */

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { AnimatePresence, motion, useReducedMotion } from "motion/react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import {
  detectSystemSchedulerPlatform,
  promotedAppTaskId,
  promotionRoundingMs,
} from "@/lib/scheduler/promote-to-system"
import { sameTaskRevision, taskActionTarget } from "@/lib/scheduler/task-revision"
import { systemActionTarget } from "@/lib/scheduler/sources/system-source"
import { localDataSource } from "@/lib/scheduler/scheduler-data-source"
import { useScheduler, useSystemScheduler } from "@/hooks/scheduler"
import { useLocalisedItems } from "@/hooks/scheduler/use-localised-items"
import { useSchedulerListFilter } from "@/hooks/scheduler/use-scheduler-list-filter"
import {
  useSchedulerSelection,
  useSchedulerHistory,
  useSchedulerDraft,
} from "@/hooks/scheduler/use-scheduler-selection"
import { useSshScheduleRefusal } from "@/hooks/scheduler/use-ssh-schedule-refusal"
import {
  isAppTableKind,
  reviewedAppTask,
  taskAnnouncesOutcome,
  useSchedulerItemActions,
  useCurrentActionHost,
  useSchedulerRunActions,
  useSchedulerTaskActions,
} from "@/hooks/scheduler/use-scheduler-item-actions"
import { useUnifiedScheduledItems } from "@/hooks/scheduler/use-unified-items"
import { useUnifiedRecentRuns } from "@/hooks/scheduler/use-unified-recent-runs"
import { useNowTicker } from "@/hooks/fleet/use-now-ticker"
import { useCompactLayout } from "@/hooks/ui/use-compact-layout"
import { isMachineMaintenanceTask } from "@/lib/placement/machine-bound"
import { usePlaceNewItem } from "@/hooks/remote-host/use-place-new-item"
import { AGENDA_DAYS, buildAgenda } from "@/lib/scheduler/agenda"
import { deriveAttention, signalsForItem, type AttentionSignal } from "@/lib/scheduler/attention"
import { emptyBackfillSummary } from "@/lib/scheduler/backfill"
import { orderListItems } from "@/lib/scheduler/list-order"
import {
  buildOutcomeCells,
  OUTCOME_STRIP_DAYS,
  outcomeWindowStart,
} from "@/lib/scheduler/outcome-strip"
import { bootstrapSchedulerSources } from "@/lib/scheduler/sources/bootstrap"
import { getSchedulerSourceRegistry } from "@/lib/scheduler/sources/registry"
import { workspaceScopeForSchedulerHost } from "@/lib/scheduler/task-workspace-binding"
import { deriveUnifiedStatistics, filterUnifiedItems } from "@/lib/scheduler/unified-filter"
import { useProjectStore } from "@/stores/project/project-store"
import { useSchedulerStore } from "@/stores/scheduler/scheduler-store"
import type { CreateScheduledTaskInput, CreateSystemTaskInput, SystemTask } from "@/types/scheduler"
import {
  makeUnifiedId,
  unifiedKindForTaskType,
  type UnifiedScheduledItem,
} from "@/types/scheduler/unified"
import type { UnifiedExecutionRun } from "@/types/scheduler/unified-runs"

import {
  BackfillDialog,
  SchedulerDialogs,
  SchedulerErrorBoundary,
  SchedulerShell,
  SchedulerSkeleton,
  TaskTemplateGallery,
  ExportTasksDialog,
  ImportTasksDialog,
} from "@/components/scheduler"
import { PlaceNewItemDialog, RunsOnField } from "@/components/remote-host/new-item-placement"
import { BackupScheduleDialog } from "@/components/scheduler/backup-schedule-dialog"
import { DeleteItemDialog } from "@/components/scheduler/delete-item-dialog"
import { ItemDetail } from "@/components/scheduler/detail/item-detail"
import type { ItemActions } from "@/components/scheduler/detail/item-hero"
import { QuickWorkflowTriggerDialog } from "@/components/scheduler/dialogs/quick-workflow-trigger-dialog"
import { SshWorkspaceHostGuidance } from "@/components/terminal/ssh-workspace/ssh-workspace-host-guidance"
import { RescheduleNextDialog } from "@/components/scheduler/dialogs/reschedule-next-dialog"
import { SchedulerOverview } from "@/components/scheduler/overview/scheduler-overview"
import { RunDetailSheet } from "@/components/scheduler/run-detail-sheet"
import { CleanupRunsDialog } from "@/components/scheduler/cleanup-runs-dialog"
import {
  JUST_CREATED_HIGHLIGHT_MS,
  staticIf,
  viewSwitchVariants,
} from "@/components/scheduler/scheduler-motion"
import {
  bulkSelectionKey,
  SchedulerBulkToolbar,
} from "@/components/scheduler/scheduler-bulk-toolbar"
import { useSchedulerHostSummary } from "@/components/scheduler/scheduler-host-popover"
import { SchedulerListPane, SchedulerListSidebar } from "@/components/scheduler/scheduler-list-pane"
import { SchedulerPageHeader } from "@/components/scheduler/scheduler-page-header"
import { TaskDependencyDialog } from "@/components/scheduler/task-dependency-dialog"

/**
 * Delete / Backspace asks to delete the selected task only while nothing else
 * has focus, or focus is on the list or the detail itself. A header button or
 * the host popover keeps its own keys.
 */
function focusIsOnSchedule(target: EventTarget | null): boolean {
  if (typeof document !== "undefined" && target === document.body) return true
  if (!(target instanceof HTMLElement)) return false
  return Boolean(
    target.closest(
      '[data-testid="scheduler-list"], [data-testid="scheduler-list-pane"], [data-testid="item-detail"]'
    )
  )
}

/** An agent-created task this recent is "just added" when it appears. */
const AGENT_CREATE_RECENCY_MS = 2 * 60_000

/** Old runs the header's clean-up removes: anything older than this. */
const CLEANUP_MAX_AGE_DAYS = 30

/**
 * Whether a key press belongs to something else on screen: a field being
 * typed in, or a dialog, sheet or menu that owns the keyboard while open.
 */
function keyboardIsBusy(target: EventTarget | null): boolean {
  if (typeof document !== "undefined") {
    const overlay = document.querySelector(
      '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [role="menu"][data-state="open"], [role="listbox"]'
    )
    if (overlay) return true
  }
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true
  const role = target.getAttribute("role")
  return role === "textbox" || role === "combobox" || role === "searchbox"
}

export default function SchedulerPage() {
  const hostRevision = useSchedulerStore((s) => s.hostRevision)
  return (
    <Suspense fallback={<SchedulerSkeleton />}>
      <SchedulerPageBody key={hostRevision} />
    </Suspense>
  )
}

function SchedulerPageBody() {
  const router = useRouter()
  const t = useTranslations("scheduler")
  const prefersReducedMotion = useReducedMotion()

  // One scheduler with two entrances beats two that disagree about filters.
  const compact = useCompactLayout()
  const searchParams = useSearchParams()
  const [mounted, setMounted] = useState(false)
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMounted(true)
  }, [])
  useEffect(() => {
    if (!mounted || !compact) return
    // Keep `?item=` / `?run=`: a link that meant "open this task" must still
    // mean it on a phone-sized window.
    const query = searchParams.toString()
    router.replace(query ? `/me/scheduler?${query}` : "/me/scheduler")
  }, [compact, mounted, router, searchParams])

  const {
    tasks,
    executions,
    schedulerStatus,
    isLoading,
    isInitialized,
    createTask,
    updateTask,
    deleteTask,
    pauseTask,
    resumeTask,
    promoteTask,
    recordPromotion,
    unpromoteTask,
    runTaskNow,
    previewBackfill,
    backfillTask,
    skipNextOccurrence,
    rescheduleNextOccurrence,
    selectTask,
    refresh,
    cleanupOldExecutions,
    cloneTask,
    cancelExecution,
    resendExecutionNotification,
    hasMoreExecutions,
    loadMoreExecutions,
  } = useScheduler()

  const {
    capabilities,
    tasks: systemTasks,
    pendingConfirmation,
    pendingConfirmations,
    refresh: refreshSystem,
    createTask: createSystemTask,
    updateTask: updateSystemTask,
    deleteTask: deleteSystemTask,
    confirmPending,
    queuePromotion,
    cancelPending,
    validateTask,
    requestElevation,
    clearError: clearSystemError,
  } = useSystemScheduler()

  const multiSelection = useSchedulerStore((s) => s.multiSelection)
  const selectedIds = useMemo(() => new Set(multiSelection), [multiSelection])
  const toggleMultiSelection = useSchedulerStore((s) => s.toggleMultiSelection)
  const clearMultiSelection = useSchedulerStore((s) => s.clearMultiSelection)
  const setMultiSelection = useSchedulerStore((s) => s.setMultiSelection)
  const maxTasksPerSource = useSchedulerStore((s) => s.permissionPolicy.maxTasksPerSource)

  const host = useSchedulerHostSummary()
  // New tasks default to the always-on host (ADR-0224) when this page writes
  // to this device's own schedule; a page already driving a host writes there.
  const placement = usePlaceNewItem()
  const placesNewTasks = host.target === "local" && !host.suspended
  const promotionAvailable = host.target === "local" && capabilities?.available === true
  const promotionUnavailableReason =
    host.target !== "local"
      ? t("promote.unavailableRemote")
      : capabilities?.available
        ? undefined
        : t("promote.unavailableHost")

  useEffect(() => {
    bootstrapSchedulerSources()
  }, [])
  const {
    items: rawItems,
    errors: itemErrors,
    isLoading: loadingItems,
    updatedAt,
    refresh: refreshItems,
  } = useUnifiedScheduledItems({
    registry: getSchedulerSourceRegistry(),
  })
  const items = useLocalisedItems(rawItems)
  const now = useNowTicker("minute")
  const outcomeSince = useMemo(() => outcomeWindowStart(now, OUTCOME_STRIP_DAYS), [now])
  const sourceHistory = useUnifiedRecentRuns({ limit: 200, coverSince: outcomeSince })
  const {
    runs: recentRuns,
    errors: historyErrors,
    isLoading: loadingHistory,
    refresh: refreshHistory,
  } = sourceHistory
  const sourceErrors = useMemo(
    () => ({ ...itemErrors, ...historyErrors }),
    [itemErrors, historyErrors]
  )
  const incomplete = loadingItems || loadingHistory || Object.keys(sourceErrors).length > 0

  // --- Scope, filter, order ---
  const localProjectId = useProjectStore((s) => s.activeProjectId)
  const workspaceScope = workspaceScopeForSchedulerHost(host.target, localProjectId)
  const scopedItems = useMemo(
    () => filterUnifiedItems(items, { projectId: workspaceScope }),
    [items, workspaceScope]
  )
  const scopedItemIds = useMemo(
    () => new Set(scopedItems.map((item) => item.unifiedId)),
    [scopedItems]
  )
  const scopedRuns = useMemo(
    () => recentRuns.filter((run) => scopedItemIds.has(run.itemUnifiedId)),
    [recentRuns, scopedItemIds]
  )
  const filter = useSchedulerListFilter(items, workspaceScope)
  const statistics = useMemo(() => deriveUnifiedStatistics(scopedItems), [scopedItems])

  const tasksById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks])
  const signals = useMemo(
    () =>
      deriveAttention({
        items: scopedItems,
        tasksById,
        runs: scopedRuns,
        pendingConfirmations: pendingConfirmations.length,
        hostSuspended: host.suspended,
        sourceErrors,
        maxTasksPerSource,
      }),
    [
      scopedItems,
      tasksById,
      scopedRuns,
      pendingConfirmations.length,
      host.suspended,
      sourceErrors,
      maxTasksPerSource,
    ]
  )
  const signalByItem = useMemo(() => {
    const map = new Map<string, AttentionSignal | null>()
    for (const signal of signals) {
      if (signal.itemUnifiedId && !map.has(signal.itemUnifiedId))
        map.set(signal.itemUnifiedId, signal)
    }
    return map
  }, [signals])
  const orderedItems = useMemo(
    () => orderListItems(filter.facets.visibleItems, { signalByItem, now }),
    [filter.facets.visibleItems, signalByItem, now]
  )

  const outcomeCells = useMemo(
    () => buildOutcomeCells(scopedRuns, { now, incomplete }),
    [scopedRuns, now, incomplete]
  )
  const agenda = useMemo(
    () => buildAgenda(scopedItems, { now, days: AGENDA_DAYS }),
    [scopedItems, now]
  )
  const runningCount = useMemo(
    () => scopedRuns.filter((run) => run.status === "running").length,
    [scopedRuns]
  )

  // --- Selection (the address) ---
  const selection = useSchedulerSelection(scopedItems, isInitialized && updatedAt)
  const selectedItem = useMemo(
    () => scopedItems.find((item) => item.unifiedId === selection.itemId) ?? null,
    [scopedItems, selection.itemId]
  )
  const {
    itemRuns,
    selectedRun,
    selectedIsAppTable,
    refreshSelectedRun,
    runsLoading,
    runsError,
    retryHistory,
  } = useSchedulerHistory({
    selectedItem,
    sourceHistory,
    runId: mounted && !compact ? selection.runId : null,
    scopedItemIds,
    scopedRuns,
    executions,
    selectTask,
  })
  const selectedAppTask = reviewedAppTask(selectedItem, tasksById)
  const selectedSystemTask = useMemo(
    () =>
      selectedItem?.kind === "system"
        ? systemTasks.find((task) => task.id === selectedItem.sourceId)
        : undefined,
    [selectedItem, systemTasks]
  )

  const itemOutcomeCells = useMemo(
    () =>
      buildOutcomeCells(
        scopedRuns.filter((run) => run.itemUnifiedId === selectedItem?.unifiedId),
        { now, incomplete }
      ),
    [scopedRuns, selectedItem?.unifiedId, now, incomplete]
  )
  const itemSignals = useMemo(
    () => (selectedItem ? signalsForItem(signals, selectedItem.unifiedId) : []),
    [signals, selectedItem]
  )

  const sheetRuns = selectedItem ? itemRuns : scopedRuns

  // --- Dialog state ---
  const { showCreateSheet, setShowCreateSheet, createDraft, openDraft } = useSchedulerDraft(
    mounted && !compact
  )
  const {
    refusal: sshRefusal,
    note: noteSshRefusal,
    clear: clearSshRefusal,
  } = useSshScheduleRefusal()
  const [pendingDelete, setPendingDelete] = useState<UnifiedScheduledItem | null>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [showSystemCreateSheet, setShowSystemCreateSheet] = useState(false)
  const [editingSystemTask, setEditingSystemTask] = useState<SystemTask | null>(null)
  const [systemDeleteTaskId, setSystemDeleteTaskId] = useState<string | null>(null)
  const [systemSubmitting, setSystemSubmitting] = useState(false)
  const [showAdminDialog, setShowAdminDialog] = useState(false)
  const [showTemplateGallery, setShowTemplateGallery] = useState(false)
  const [showExportDialog, setShowExportDialog] = useState(false)
  const [showImportDialog, setShowImportDialog] = useState(false)
  const [showQuickWorkflowDialog, setShowQuickWorkflowDialog] = useState(false)
  const [showBackupDialog, setShowBackupDialog] = useState(false)
  const [showDependencyDialog, setShowDependencyDialog] = useState(false)
  const [showBackfillDialog, setShowBackfillDialog] = useState(false)
  const [cursor, setCursor] = useState<string | null>(null)
  const highlightedIndex = cursor ? orderedItems.findIndex((item) => item.unifiedId === cursor) : -1
  const [showCleanupDialog, setShowCleanupDialog] = useState(false)

  // The row a create just added: ringed and scrolled into view, then let go.
  const [justCreatedId, setJustCreatedId] = useState<string | null>(null)
  useEffect(() => {
    if (!justCreatedId) return
    const timer = window.setTimeout(() => setJustCreatedId(null), JUST_CREATED_HIGHLIGHT_MS)
    return () => window.clearTimeout(timer)
  }, [justCreatedId])
  // An assistant can add a task from a conversation while this page is open;
  // that row deserves the same "here it is" as one added from the header.
  const seenTaskIds = useRef<Set<string> | null>(null)
  useEffect(() => {
    if (!isInitialized) return
    const seen = seenTaskIds.current
    seenTaskIds.current = new Set(tasks.map((task) => task.id))
    if (!seen) return
    const fresh = tasks.find(
      (task) =>
        !seen.has(task.id) &&
        task.createdBy?.kind === "agent" &&
        Date.now() - new Date(task.createdAt).getTime() < AGENT_CREATE_RECENCY_MS
    )
    if (!fresh) return
    // Deferred so the effect body itself sets no state.
    queueMicrotask(() =>
      setJustCreatedId(makeUnifiedId(unifiedKindForTaskType(fresh.type), fresh.id))
    )
  }, [tasks, isInitialized])

  const itemActionsState = useSchedulerItemActions({
    runTaskNow,
    pauseTask,
    resumeTask,
    deleteTask,
    runs: scopedRuns,
    onOpenRun: (runUnifiedId) => selection.openRun(runUnifiedId, null),
    announcesOutcome: (item, outcome) =>
      item.kind !== "connector" &&
      isAppTableKind(item.kind) &&
      taskAnnouncesOutcome(tasksById.get(item.sourceId), outcome),
  })

  const visibleIds = useMemo(
    () => new Set(orderedItems.map((row) => row.unifiedId)),
    [orderedItems]
  )
  const checkedItems = useMemo(
    () =>
      selectedIds.size
        ? items.filter((item) => selectedIds.has(bulkSelectionKey(item, host.target)))
        : [],
    [selectedIds, items, host.target]
  )
  const checkedIds = useMemo(() => checkedItems.map((item) => item.unifiedId), [checkedItems])

  // --- Handlers ---
  const handleSelectItem = useCallback(
    (item: UnifiedScheduledItem) => selection.selectItem(item.unifiedId),
    [selection]
  )
  const handleSelectUnifiedId = useCallback(
    (unifiedId: string) => {
      if (items.some((item) => item.unifiedId === unifiedId)) selection.selectItem(unifiedId)
    },
    [items, selection]
  )
  const handleOpenRun = useCallback(
    (run: UnifiedExecutionRun) =>
      selection.openRun(run.unifiedId, selectedItem ? run.itemUnifiedId : null),
    [selection, selectedItem]
  )

  const isCurrentHost = useCurrentActionHost()
  const handleCreateTask = useCallback(
    async (input: CreateScheduledTaskInput) => {
      if (!isCurrentHost()) return
      setIsSubmitting(true)
      try {
        const created = await createTask(input)
        if (!isCurrentHost()) return
        if (!created) {
          // A refusal by the permission policy keeps the sheet open and says why.
          const error = useSchedulerStore.getState().error
          toast.error(error ?? t("createTaskFailed"))
          // A task aimed at a lightweight SSH workspace: the sheet offers the
          // Host install it needs.
          void noteSshRefusal("create", input.payload, error)
          return
        }
        clearSshRefusal()
        setShowCreateSheet(false)
        const createdId = makeUnifiedId(unifiedKindForTaskType(created.type), created.id)
        selection.selectItem(createdId)
        setJustCreatedId(createdId)
        toast.success(t("itemActions.created", { name: created.name }))
        if (placesNewTasks && !isMachineMaintenanceTask(created.type)) {
          placement.place({ ref: { kind: "scheduled-task", id: created.id }, label: created.name })
        }
      } finally {
        setIsSubmitting(false)
      }
    },
    [
      clearSshRefusal,
      isCurrentHost,
      createTask,
      noteSshRefusal,
      placement,
      placesNewTasks,
      selection,
      setShowCreateSheet,
      t,
    ]
  )

  const submitSystemTask = useCallback(
    async (
      input: CreateSystemTaskInput,
      send: (input: CreateSystemTaskInput) => ReturnType<typeof createSystemTask>,
      onSuccess: () => void
    ) => {
      setSystemSubmitting(true)
      clearSystemError()
      try {
        const response = await send(input)
        if (response.status === "success") {
          onSuccess()
        } else if (response.status === "error") {
          if (response.message.toLowerCase().includes("administrator")) setShowAdminDialog(true)
          else toast.error(response.message)
        }
      } finally {
        setSystemSubmitting(false)
      }
    },
    [clearSystemError]
  )

  const handleCreateSystemTask = useCallback(
    (input: CreateSystemTaskInput) =>
      submitSystemTask(input, createSystemTask, () => setShowSystemCreateSheet(false)),
    [submitSystemTask, createSystemTask]
  )

  const canEditSystemTask =
    selectedItem?.kind === "system" &&
    selectedItem.capabilities.edit &&
    !!selectedSystemTask &&
    (!selectedItem.systemTarget ||
      selectedItem.systemTarget === systemActionTarget(selectedSystemTask)) &&
    !promotedAppTaskId(selectedSystemTask)

  const handleEditSystemTask = useCallback(
    (input: CreateSystemTaskInput) => {
      if (!editingSystemTask || !isCurrentHost()) return Promise.resolve()
      return submitSystemTask(
        input,
        (next) =>
          updateSystemTask(
            editingSystemTask.id,
            next,
            false,
            systemActionTarget(editingSystemTask)
          ),
        () => setEditingSystemTask((current) => (current === editingSystemTask ? null : current))
      )
    },
    [editingSystemTask, isCurrentHost, submitSystemTask, updateSystemTask]
  )

  const handleSystemDeleteConfirm = useCallback(async () => {
    if (!systemDeleteTaskId) return
    const task = systemTasks.find((row) => row.id === systemDeleteTaskId)
    if (!task || promotedAppTaskId(task)) return
    const name = task.name
    const ok = await deleteSystemTask(systemDeleteTaskId).catch(() => false)
    setSystemDeleteTaskId(null)
    if (ok) toast.success(t("itemActions.deleted", { name }))
    else toast.error(t("actionFailed", { name }))
  }, [systemDeleteTaskId, deleteSystemTask, systemTasks, t])

  const removeItem = itemActionsState.remove
  const handleDeleteConfirm = useCallback(async () => {
    const item = pendingDelete
    if (!item) return
    setPendingDelete(null)
    const removed = await removeItem(item)
    if (removed) selection.clearIfSelected(item.unifiedId)
  }, [pendingDelete, removeItem, selection])

  const { handleCancelRun, handleCancelRunId, handleResendNotification } = useSchedulerRunActions({
    scopedRuns,
    scopedItemIds,
    cancelExecution,
    resendExecutionNotification,
  })

  const {
    editingTask,
    reschedulingTask,
    openEditSheet,
    openRescheduleDialog,
    closeTaskDialog,
    handleEditTask,
    isSavingEdit,
    handleCloneTask,
    handleSkipNextOccurrence,
    handleRescheduleNextOccurrence,
    handleLoadMoreRuns,
  } = useSchedulerTaskActions({
    selectedAppTask,
    updateTask,
    onEditClosed: clearSshRefusal,
    onEditRefused: (payload, error) => void noteSshRefusal("edit", payload, error),
    openDraft,
    cloneTask,
    skipNextOccurrence,
    rescheduleNextOccurrence,
    loadMoreExecutions,
  })

  const handlePromote = useCallback(async () => {
    if (!selectedAppTask || !isCurrentHost()) return
    const result = await promoteTask(selectedAppTask.id, { expectedTask: selectedAppTask })
    if (!isCurrentHost()) return
    switch (result.status) {
      case "promoted":
        toast.success(t("promote.success"))
        break
      case "confirmation_required":
        await queuePromotion({
          taskId: selectedAppTask.id,
          confirmationId: result.confirmationId,
          action: result.input.action,
          isCurrentHost,
          isCurrent: async () => {
            const task = await localDataSource.getTask(selectedAppTask.id)
            return !!task && !task.promotion && sameTaskRevision(task, selectedAppTask)
          },
          record: (systemTaskId, registrationRevision, registrationIdentity) =>
            recordPromotion(
              selectedAppTask.id,
              {
                systemTaskId,
                token: result.token,
                backend: capabilities?.backend,
                registrationRevision,
                registrationIdentity,
              },
              selectedAppTask,
              isCurrentHost
            ),
        })
        break
      case "not_promotable":
        toast.error(t("promote.notPromotable"), { description: result.reason })
        break
      case "unavailable":
        toast.error(t("promote.unavailableHost"), { description: result.reason })
        break
      default:
        toast.error(t("promote.failed"), { description: result.reason })
    }
  }, [
    selectedAppTask,
    isCurrentHost,
    promoteTask,
    queuePromotion,
    recordPromotion,
    capabilities?.backend,
    t,
  ])

  const handleUnpromote = useCallback(async () => {
    if (!selectedAppTask || !isCurrentHost()) return
    const ok = await unpromoteTask(selectedAppTask.id, taskActionTarget(selectedAppTask))
    if (!isCurrentHost()) return
    if (ok) toast.success(t("promote.removed"))
    else toast.error(t("promote.removeFailed"))
  }, [isCurrentHost, selectedAppTask, unpromoteTask, t])

  const handleConfirmPending = useCallback(async () => {
    if (!isCurrentHost()) return
    setSystemSubmitting(true)
    try {
      const result = await confirmPending()
      if (!isCurrentHost()) return
      if (result === "promoted") toast.success(t("promote.success"))
      else if (result === "failed") toast.error(t("systemConfirmationFailed"))
      else if (pendingConfirmation?.operation === "create") setShowSystemCreateSheet(false)
      else if (
        pendingConfirmation?.operation === "update" &&
        pendingConfirmation.target_task_id === editingSystemTask?.id
      )
        setEditingSystemTask((current) => (current === editingSystemTask ? null : current))
    } catch {
      if (isCurrentHost()) toast.error(t("systemConfirmationFailed"))
    } finally {
      setSystemSubmitting(false)
    }
  }, [confirmPending, pendingConfirmation, editingSystemTask, isCurrentHost, t])

  const handleTemplateSelect = useCallback(
    (input: CreateScheduledTaskInput) => {
      setShowTemplateGallery(false)
      openDraft(input)
    },
    [openDraft]
  )

  const handleRequestElevation = useCallback(async () => {
    setSystemSubmitting(true)
    await requestElevation()
    setSystemSubmitting(false)
    setShowAdminDialog(false)
    refreshSystem()
  }, [requestElevation, refreshSystem])

  const handleRefresh = useCallback(() => {
    refreshItems()
    refreshHistory()
    refreshSelectedRun()
    refresh()
    refreshSystem()
  }, [refresh, refreshSystem, refreshItems, refreshHistory, refreshSelectedRun])

  /**
   * Run / pause / resume / delete for any kind, through the shared hook: the
   * store for app-table rows, the source otherwise, and an answer either way.
   */
  const { runNow: runItemNow, pause: pauseItem, resume: resumeItem } = itemActionsState
  const itemActions = useMemo<ItemActions>(() => {
    return {
      onRunNow: runItemNow,
      onPause: pauseItem,
      onResume: resumeItem,
      onDelete: (item) => setPendingDelete(item),
      onEdit:
        selectedItem?.kind === "app"
          ? openEditSheet
          : canEditSystemTask
            ? () => setEditingSystemTask(selectedSystemTask)
            : undefined,
      onDuplicate: selectedItem?.kind === "app" && selectedAppTask ? handleCloneTask : undefined,
      onSkipNextOccurrence:
        selectedAppTask &&
        selectedItem?.kind === "app" &&
        selectedAppTask.status === "active" &&
        Boolean(selectedAppTask.nextRunAt) &&
        (selectedAppTask.trigger.type === "cron" || selectedAppTask.trigger.type === "interval")
          ? () => void handleSkipNextOccurrence()
          : undefined,
      onRescheduleNextOccurrence:
        selectedAppTask &&
        selectedItem?.kind === "app" &&
        selectedAppTask.status === "active" &&
        selectedAppTask.trigger.type !== "event"
          ? openRescheduleDialog
          : undefined,
      onBackfill:
        selectedAppTask &&
        selectedItem?.kind === "app" &&
        (selectedAppTask.trigger.type === "cron" || selectedAppTask.trigger.type === "interval")
          ? () => setShowBackfillDialog(true)
          : undefined,
      onOpenDependencyGraph:
        selectedItem?.kind === "app" ? () => setShowDependencyDialog(true) : undefined,
      onPromote: selectedItem?.kind === "app" && selectedAppTask ? handlePromote : undefined,
      onUnpromote: selectedItem?.kind === "app" && selectedAppTask ? handleUnpromote : undefined,
      promoted: Boolean(selectedAppTask?.promotion),
      promotionAvailable,
      promotionRoundingMs:
        promotionAvailable && selectedAppTask
          ? promotionRoundingMs(
              selectedAppTask,
              detectSystemSchedulerPlatform(capabilities?.backend)
            )
          : 0,
      promotionUnavailableReason,
    }
  }, [
    runItemNow,
    pauseItem,
    resumeItem,
    selectedItem?.kind,
    selectedAppTask,
    openEditSheet,
    openRescheduleDialog,
    handleCloneTask,
    canEditSystemTask,
    selectedSystemTask,
    handleSkipNextOccurrence,
    handlePromote,
    handleUnpromote,
    capabilities?.backend,
    promotionAvailable,
    promotionUnavailableReason,
  ])

  const handleCheckAll = useCallback(
    () => setMultiSelection(orderedItems.map((item) => bulkSelectionKey(item, host.target))),
    [setMultiSelection, orderedItems, host.target]
  )
  const handleToggleCheck = useCallback(
    (item: UnifiedScheduledItem) => toggleMultiSelection(bulkSelectionKey(item, host.target)),
    [toggleMultiSelection, host.target]
  )

  // Keyboard: arrows walk the rendered list, Enter opens, Delete asks, n / r.
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      // Escape is left to an open dialog or sheet, which closes itself.
      if (keyboardIsBusy(event.target)) return
      if (event.key === "ArrowDown") {
        event.preventDefault()
        setCursor(
          orderedItems[Math.min(highlightedIndex + 1, orderedItems.length - 1)]?.unifiedId ?? null
        )
      } else if (event.key === "ArrowUp") {
        event.preventDefault()
        setCursor(orderedItems[Math.max(highlightedIndex - 1, 0)]?.unifiedId ?? null)
      } else if (
        event.key === "Enter" &&
        highlightedIndex >= 0 &&
        highlightedIndex < orderedItems.length
      ) {
        event.preventDefault()
        handleSelectItem(orderedItems[highlightedIndex])
      } else if (
        (event.key === "Delete" || event.key === "Backspace") &&
        selectedItem?.capabilities.delete &&
        focusIsOnSchedule(event.target)
      ) {
        event.preventDefault()
        setPendingDelete(selectedItem)
      } else if (event.key === "n" && !event.ctrlKey && !event.metaKey) {
        event.preventDefault()
        setShowCreateSheet(true)
      } else if (event.key === "r" && !event.ctrlKey && !event.metaKey) {
        event.preventDefault()
        handleRefresh()
      } else if (event.key === "Escape") {
        setShowCreateSheet(false)
        closeTaskDialog()
        setShowSystemCreateSheet(false)
        setEditingSystemTask(null)
        if (selection.runId) selection.openRun(null)
        else if (selection.itemId) selection.clear()
      }
    }
    document.addEventListener("keydown", handler)
    return () => document.removeEventListener("keydown", handler)
  }, [
    closeTaskDialog,
    orderedItems,
    highlightedIndex,
    selectedItem,
    handleSelectItem,
    handleRefresh,
    selection,
    setShowCreateSheet,
  ])

  if (compact || !isInitialized) {
    return <SchedulerSkeleton />
  }

  const highlightedId =
    highlightedIndex >= 0 && highlightedIndex < orderedItems.length
      ? orderedItems[highlightedIndex].unifiedId
      : null

  const bulkToolbar = (
    <SchedulerBulkToolbar
      host={host.target}
      selectedItems={checkedItems.filter((item) => visibleIds.has(item.unifiedId))}
      hiddenItems={checkedItems.filter((item) => !visibleIds.has(item.unifiedId))}
      onClearSelection={clearMultiSelection}
    />
  )

  const renderList = (variant: "chrome" | "content") => {
    const Pane = variant === "chrome" ? SchedulerListSidebar : SchedulerListPane
    return (
      <Pane
        items={orderedItems}
        totalCount={scopedItems.length}
        filter={filter}
        signalByItem={signalByItem}
        sourceErrors={sourceErrors}
        selectedId={selection.itemId}
        highlightedId={highlightedId}
        checkedIds={checkedIds}
        onSelect={handleSelectItem}
        onToggleCheck={handleToggleCheck}
        onCheckAll={handleCheckAll}
        onClearChecks={clearMultiSelection}
        onCreate={() => setShowCreateSheet(true)}
        bulkToolbar={bulkToolbar}
        justCreatedId={justCreatedId}
      />
    )
  }

  return (
    <>
      <SchedulerShell
        sidebar={renderList}
        header={
          <SchedulerPageHeader
            schedulerStatus={schedulerStatus}
            isRefreshing={isLoading}
            onCreate={() => setShowCreateSheet(true)}
            onCreateSystemTask={() => setShowSystemCreateSheet(true)}
            onCreateWorkflowTrigger={() => setShowQuickWorkflowDialog(true)}
            onOpenBackupSettings={() => setShowBackupDialog(true)}
            onOpenPluginSettings={() => router.push("/settings?section=plugins")}
            onRefresh={handleRefresh}
            onExport={() => setShowExportDialog(true)}
            onImport={() => setShowImportDialog(true)}
            onOpenTemplates={() => setShowTemplateGallery(true)}
            onCleanup={() => setShowCleanupDialog(true)}
          />
        }
        detail={
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={selectedItem ? `item:${selectedItem.unifiedId}` : "overview"}
              className="h-full"
              // Overview ↔ item and item ↔ item: a short rise-and-fade, the
              // same step the dashboard views use.
              variants={staticIf(prefersReducedMotion, viewSwitchVariants)}
              initial="hidden"
              animate="show"
              exit="exit"
            >
              {selectedItem ? (
                <SchedulerErrorBoundary panelName="detail">
                  <ItemDetail
                    item={selectedItem}
                    task={selectedIsAppTable ? selectedAppTask : undefined}
                    systemTask={selectedSystemTask}
                    signals={itemSignals}
                    runs={itemRuns}
                    runsLoading={runsLoading}
                    runsError={runsError}
                    onRetryRuns={retryHistory}
                    hasMoreRuns={selectedIsAppTable ? hasMoreExecutions : false}
                    onLoadMoreRuns={selectedIsAppTable ? handleLoadMoreRuns : undefined}
                    selectedRunId={selection.runId}
                    outcomeCells={itemOutcomeCells}
                    allTasks={tasks}
                    actions={itemActions}
                    pendingAction={itemActionsState.pending[selectedItem.unifiedId]}
                    onBack={selection.clear}
                    onOpenRun={handleOpenRun}
                    onCancelRun={handleCancelRun}
                    onSelectItem={handleSelectUnifiedId}
                    onBackupScheduled={refresh}
                  />
                </SchedulerErrorBoundary>
              ) : (
                <SchedulerErrorBoundary panelName="dashboard">
                  <SchedulerOverview
                    signals={signals}
                    statistics={statistics}
                    outcomeCells={outcomeCells}
                    agenda={agenda}
                    agendaDays={AGENDA_DAYS}
                    now={now}
                    recentRuns={scopedRuns}
                    runningCount={runningCount}
                    selectedKinds={filter.kinds}
                    onToggleKind={filter.toggleKind}
                    onSelectItem={handleSelectUnifiedId}
                    onOpenRun={handleOpenRun}
                    onCancelRun={handleCancelRun}
                    attentionActions={{
                      onCancelRun: handleCancelRunId,
                      onRetrySources: handleRefresh,
                      onSwitchToPaired: host.pairedAvailable
                        ? () => host.setTarget("paired")
                        : undefined,
                      onOpenPolicy: () => router.push("/settings?section=scheduled-tasks"),
                    }}
                  />
                </SchedulerErrorBoundary>
              )}
            </motion.div>
          </AnimatePresence>
        }
      />

      <SchedulerDialogs
        showCreateSheet={showCreateSheet}
        createInitialValues={createDraft?.input}
        createDraftSummary={createDraft?.summary}
        createPlacement={
          placesNewTasks ? <RunsOnField placement={placement} idPrefix="task-create" /> : undefined
        }
        createNotice={
          sshRefusal?.sheet === "create" ? (
            <SshWorkspaceHostGuidance binding={sshRefusal.binding} capability="scheduledTasks" />
          ) : undefined
        }
        onShowCreateSheetChange={(open) => {
          setShowCreateSheet(open)
          if (!open) clearSshRefusal()
        }}
        onCreateTask={handleCreateTask}
        isSubmitting={isSubmitting || isSavingEdit}
        showEditSheet={Boolean(editingTask)}
        onShowEditSheetChange={closeTaskDialog}
        onEditTask={handleEditTask}
        selectedTask={editingTask}
        editNotice={
          sshRefusal?.sheet === "edit" ? (
            <SshWorkspaceHostGuidance binding={sshRefusal.binding} capability="scheduledTasks" />
          ) : undefined
        }
        showSystemCreateSheet={showSystemCreateSheet}
        onShowSystemCreateSheetChange={setShowSystemCreateSheet}
        onCreateSystemTask={handleCreateSystemTask}
        systemSubmitting={systemSubmitting}
        systemCapabilities={capabilities}
        onValidateSystemTask={validateTask}
        showSystemEditSheet={!!editingSystemTask}
        onShowSystemEditSheetChange={(open) => {
          if (!open) setEditingSystemTask(null)
        }}
        onEditSystemTask={handleEditSystemTask}
        selectedSystemTask={editingSystemTask}
        systemDeleteTaskId={systemDeleteTaskId}
        onSystemDeleteTaskIdChange={setSystemDeleteTaskId}
        onSystemDeleteConfirm={handleSystemDeleteConfirm}
        pendingConfirmation={pendingConfirmation}
        onConfirmPending={() => {
          void handleConfirmPending()
        }}
        onCancelPending={() => {
          void cancelPending()
        }}
        showAdminDialog={showAdminDialog}
        onShowAdminDialogChange={setShowAdminDialog}
        onRequestElevation={handleRequestElevation}
        // The unfiltered list: the dependency pickers used to shrink with the search box.
        existingTasks={tasks}
      />

      <TaskTemplateGallery
        open={showTemplateGallery}
        onOpenChange={setShowTemplateGallery}
        onSelect={handleTemplateSelect}
      />
      <ExportTasksDialog open={showExportDialog} onOpenChange={setShowExportDialog} />
      <ImportTasksDialog open={showImportDialog} onOpenChange={setShowImportDialog} />
      <QuickWorkflowTriggerDialog
        open={showQuickWorkflowDialog}
        onOpenChange={setShowQuickWorkflowDialog}
      />
      <BackupScheduleDialog
        open={showBackupDialog}
        onOpenChange={setShowBackupDialog}
        onScheduled={(taskId) => {
          setShowBackupDialog(false)
          refresh()
          const createdId = makeUnifiedId("app", taskId)
          selection.selectItem(createdId)
          setJustCreatedId(createdId)
        }}
      />

      <CleanupRunsDialog
        open={showCleanupDialog}
        onOpenChange={setShowCleanupDialog}
        maxAgeDays={CLEANUP_MAX_AGE_DAYS}
        onConfirm={() => cleanupOldExecutions(CLEANUP_MAX_AGE_DAYS)}
      />

      <RunDetailSheet
        open={selectedRun !== null}
        onOpenChange={(open) => {
          if (!open) selection.openRun(null)
        }}
        run={selectedRun}
        runs={sheetRuns}
        onNavigate={handleOpenRun}
        onOpenItem={handleSelectUnifiedId}
        onCancelRun={handleCancelRun}
        onResendNotification={async (run) => {
          await handleResendNotification(run)
          refreshSelectedRun()
        }}
      />

      <TaskDependencyDialog
        open={showDependencyDialog}
        onOpenChange={setShowDependencyDialog}
        tasks={tasks}
        focusTaskId={selectedAppTask?.id}
        onSelectTask={(taskId) => handleSelectUnifiedId(`app:${taskId}`)}
      />

      <BackfillDialog
        key={selectedAppTask?.id}
        previewBackfill={previewBackfill}
        open={showBackfillDialog}
        onOpenChange={setShowBackfillDialog}
        task={selectedAppTask ?? null}
        onBackfill={(range) => {
          if (!selectedAppTask) return Promise.resolve(emptyBackfillSummary())
          return backfillTask(selectedAppTask.id, range)
        }}
        onOpenRun={
          selectedAppTask
            ? (executionId) =>
                selection.openRun(
                  makeUnifiedId(unifiedKindForTaskType(selectedAppTask.type), executionId)
                )
            : undefined
        }
      />

      <RescheduleNextDialog
        open={Boolean(reschedulingTask)}
        onOpenChange={closeTaskDialog}
        task={reschedulingTask ?? null}
        onReschedule={handleRescheduleNextOccurrence}
      />

      <PlaceNewItemDialog placement={placement} onChanged={refresh} />

      <DeleteItemDialog
        item={pendingDelete}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null)
        }}
        onConfirm={() => {
          void handleDeleteConfirm()
        }}
      />
    </>
  )
}
